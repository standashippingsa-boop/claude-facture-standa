/**
 * REMISE À ZÉRO DES RAPPORTS (serveur, clé service).
 * ═══════════════════════════════════════════════════
 * Une remise à zéro ferme la « période en cours » d'un rapport : elle enregistre
 * dans `report_resets` la date, l'auteur et les totaux de la période, puis le
 * rapport repart de zéro à partir de ce moment.
 *
 * Rien n'est supprimé ni modifié : paiements, reçus, factures, soldes des
 * clients et clôtures de caisse restent intacts. Les anciennes périodes restent
 * consultables (historique) et l'action est écrite dans le journal.
 *
 * Trois rapports indépendants :
 *   - « standa »  : budget STANDA (Encaissements + tableau de bord) ;
 *   - « ergens »  : budget Ergens vu par STANDA (Encaissements, onglet Ergens) ;
 *   - « dokasav » : rapport de l'espace Dokasav (n'agit pas sur ceux de STANDA).
 */
import { ergensMatcher } from "@/lib/invoice-brand";

type Row = Record<string, any>;
export type ResetScope = "standa" | "ergens" | "dokasav";
export const RESET_SCOPES: ResetScope[] = ["standa", "ergens", "dokasav"];
/** Deux remises à zéro du même rapport à moins d'une minute = double clic, refusé. */
const MIN_GAP_MS = 60_000;

const code = (value: unknown) => String(value ?? "").trim();
const money = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100;

/** Lecture par pages (PostgREST plafonne à 1 000 lignes). */
async function readAll(build: (from: number, to: number) => any, cap = 50_000): Promise<Row[]> {
  const out: Row[] = [];
  for (let offset = 0; offset < cap; offset += 1000) {
    const { data, error } = await build(offset, offset + 999);
    if (error) throw error;
    out.push(...((data ?? []) as Row[]));
    if (!data || data.length < 1000) break;
  }
  return out;
}

/** Dernières remises à zéro d'un rapport, la plus récente en premier. */
export async function listResets(db: any, scope: ResetScope, limit = 24): Promise<Row[]> {
  const { data, error } = await db.from("report_resets").select("id, scope, period_start, reset_at, reset_by, totals")
    .eq("scope", scope).order("reset_at", { ascending: false }).limit(limit);
  if (error) throw error;
  return (data ?? []) as Row[];
}

/** Début de la période en cours (date de la dernière remise à zéro) ou null. */
export async function periodStart(db: any, scope: ResetScope): Promise<string | null> {
  const [last] = await listResets(db, scope, 1);
  return last?.reset_at ? String(last.reset_at) : null;
}

/**
 * Totaux STANDA ou Ergens de `start` (inclus) à `until` (exclu) : paiements reçus
 * et factures émises. Même calcul pour l'affichage et pour l'enregistrement.
 */
export async function standaTotals(db: any, scope: "standa" | "ergens", start: string | null, until?: string) {
  const setting = await db.from("app_settings").select("value").eq("key", "mcpack_ergens_codes").maybeSingle();
  if (setting.error) throw setting.error;
  const isErgens = ergensMatcher(setting.data?.value ?? "");
  const wanted = (row: Row) => isErgens(row.customer_code, row.customer_name) === (scope === "ergens");

  const payments = await readAll((a, b) => {
    let q = db.from("invoice_payments").select("id, invoice_id, amount, currency, amount_usd");
    if (start) q = q.gte("created_at", start);
    if (until) q = q.lt("created_at", until);
    return q.order("created_at").order("id").range(a, b);
  });
  const invoiceIds = Array.from(new Set(payments.map((p) => code(p.invoice_id)).filter(Boolean)));
  const owner = new Map<string, Row>();
  for (let i = 0; i < invoiceIds.length; i += 200) {
    const { data, error } = await db.from("invoices").select("id, customer_code, customer_name").in("id", invoiceIds.slice(i, i + 200));
    if (error) throw error;
    for (const inv of (data ?? []) as Row[]) owner.set(code(inv.id), inv);
  }
  const totals = { payments: 0, cash_usd: 0, cash_htg: 0, received_usd: 0, invoices: 0, invoiced_usd: 0 };
  for (const p of payments) {
    const inv = owner.get(code(p.invoice_id));
    if (!inv || !wanted(inv)) continue;
    totals.payments++;
    if (code(p.currency).toUpperCase() === "USD") totals.cash_usd += money(p.amount);
    else totals.cash_htg += money(p.amount);
    totals.received_usd += money(p.amount_usd);
  }
  const invoices = await readAll((a, b) => {
    let q = db.from("invoices").select("id, customer_code, customer_name, grand_total");
    if (start) q = q.gte("created_at", start);
    if (until) q = q.lt("created_at", until);
    return q.order("created_at").order("id").range(a, b);
  });
  for (const inv of invoices) {
    if (!wanted(inv)) continue;
    totals.invoices++;
    totals.invoiced_usd += money(inv.grand_total);
  }
  return { ...totals, cash_usd: money(totals.cash_usd), cash_htg: money(totals.cash_htg), received_usd: money(totals.received_usd), invoiced_usd: money(totals.invoiced_usd) };
}

type Fail = { ok: false; reason: string; status: number };

const ALREADY = "Ce rapport vient déjà d'être remis à zéro.";

/**
 * Enregistre la remise à zéro. Une seule heure de coupure (`cutoff`) sert au
 * calcul ET devient le début de la période suivante : un paiement reçu pendant
 * l'opération tombe dans l'une ou l'autre période, jamais dans aucune.
 * `totals` est calculé par l'appelant (rapport Dokasav, avec le même `cutoff`) ;
 * pour STANDA/Ergens il est calculé ici. L'index unique (scope, period_start)
 * refuse une deuxième remise à zéro de la même période (double clic).
 */
export async function resetReport(db: any, input: { scope: ResetScope; by: string; cutoff: string; start: string | null; totals?: Row }): Promise<{ ok: true; reset: Row } | Fail> {
  const { start, cutoff } = input;
  if (start && Date.parse(cutoff) - Date.parse(start) < MIN_GAP_MS) return { ok: false, reason: ALREADY, status: 409 };
  const totals = input.totals ?? (input.scope === "dokasav" ? {} : await standaTotals(db, input.scope, start, cutoff));
  const { data, error } = await db.from("report_resets")
    .insert({ scope: input.scope, period_start: start, reset_at: cutoff, reset_by: input.by.slice(0, 120), totals })
    .select("id, scope, period_start, reset_at, reset_by, totals").single();
  if (error) {
    if (error.code === "23505") return { ok: false, reason: ALREADY, status: 409 };
    throw error;
  }
  return { ok: true, reset: data as Row };
}
