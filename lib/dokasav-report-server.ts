/**
 * RAPPORTS DE L'ESPACE DOKASAV (serveur, clé service).
 * ═════════════════════════════════════════════════════
 * Argent reçu des clients Dokasav (par jour sur 30 jours, par mois sur 12 mois),
 * colis remis, et journal des actions faites depuis l'espace Dokasav.
 * Les jours et les mois suivent l'heure d'Haïti. L'appelant
 * (app/api/dokasav-portal) a déjà vérifié le rôle et fournit la liste des codes.
 * « Période en cours » : totaux depuis la dernière remise à zéro Dokasav
 * (lib/report-reset-server.ts) ; les jours et les mois restent complets.
 */
import { DOKASAV_START_ISO, DOKASAV_START_LABEL, scopedParcels } from "@/lib/dokasav-scope-server";
import { hasSignificantInvoiceBalance, invoiceRemainingAmounts } from "@/lib/invoice-payable";
import { listResets } from "@/lib/report-reset-server";

type Row = Record<string, any>;
type Bucket = { usd: number; htg: number; total_usd: number; count: number; delivered: number };

const TZ = "America/Port-au-Prince";
const code = (value: unknown) => String(value ?? "").trim();
const money = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100;
const dayKey = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d); // AAAA-MM-JJ
const empty = (): Bucket => ({ usd: 0, htg: 0, total_usd: 0, count: 0, delivered: 0 });
const round = (b: Bucket): Bucket => ({ ...b, usd: money(b.usd), htg: money(b.htg), total_usd: money(b.total_usd) });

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

/** `until` (exclu) : heure de coupure d'une remise à zéro, pour les totaux de la période. */
export async function dokasavReport(db: any, codes: string[], until?: string) {
  const now = new Date();
  const today = dayKey(now);
  const [year, month] = today.split("-").map(Number);
  const firstMonth = new Date(Date.UTC(year, month - 12, 1)); // 1er jour, il y a 11 mois
  const monthKeys = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(year, month - 12 + i, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  });
  // Jours du calendrier (pas des pas de 24 h, faussés par le changement d'heure).
  const [, , dayOfMonth] = today.split("-").map(Number);
  const dayKeys = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(year, month - 1, dayOfMonth - 29 + i)).toISOString().slice(0, 10));
  // Marge d'un jour : le fuseau d'Haïti est derrière UTC. Jamais avant le début du suivi Dokasav.
  const since = new Date(Math.max(firstMonth.getTime() - 86_400_000, Date.parse(DOKASAV_START_ISO))).toISOString();
  // Période en cours : depuis la dernière remise à zéro, sinon depuis le début du suivi.
  const resets = await listResets(db, "dokasav");
  const periodStart: string | null = resets[0]?.reset_at ? String(resets[0].reset_at) : null;
  const periodMs = Date.parse(periodStart ?? DOKASAV_START_ISO);
  const loadSince = periodMs < Date.parse(since) ? new Date(periodMs).toISOString() : since;

  // Journal : seulement les lignes écrites par les comptes Dokasav (nom exact, jamais un simple suffixe
  // qu'un visiteur pourrait copier dans son nom).
  const partners = await db.from("staff").select("username, prenom, nom").eq("role", "dokasav");
  if (partners.error) throw partners.error;
  const authors = ((partners.data ?? []) as Row[]).map((p) => `${[p.prenom, p.nom].filter(Boolean).join(" ").trim() || p.username} · dokasav`);
  const journal = authors.length
    ? await db.from("journal").select("id, created_at, user_name, action, details, package_ref, customer_code")
      .in("user_name", authors).order("created_at", { ascending: false }).limit(150)
    : { data: [], error: null };
  if (journal.error) throw journal.error;

  // Seulement les colis suivis (conduces depuis le début du suivi) et les paiements de leurs factures.
  const scoped = await scopedParcels(db, codes, "id, status, delivered_at, invoice_id, conduce_id, conduce_linked_at, created_at");
  const sinceMs = Date.parse(since);
  const delivered = scoped.filter((p) => p.status === "Livré" && Date.parse(String(p.delivered_at ?? "")) >= sinceMs);
  const invoiceIds = Array.from(new Set(scoped.map((p) => code(p.invoice_id)).filter(Boolean)));
  const payments: Row[] = [];
  let balanceUsd = 0;
  for (let i = 0; i < invoiceIds.length; i += 200) {
    const chunk = invoiceIds.slice(i, i + 200);
    payments.push(...await readAll((a, b) => db.from("invoice_payments").select("id, amount, currency, amount_usd, created_at")
      .in("invoice_id", chunk).gte("created_at", loadSince).order("created_at").order("id").range(a, b)));
    // Reste à recevoir sur ces mêmes factures (PDF émis).
    const open = await db.from("invoices").select("grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, payment_paid_usd, payment_paid_htg")
      .in("id", chunk).eq("has_pdf", true);
    if (open.error) throw open.error;
    for (const inv of (open.data ?? []) as Row[]) {
      if (hasSignificantInvoiceBalance(inv as never)) balanceUsd += invoiceRemainingAmounts(inv as never).remainingUsd;
    }
  }

  const period = { payments: 0, cash_usd: 0, cash_htg: 0, received_usd: 0, delivered: 0 };
  const untilMs = until ? Date.parse(until) : Infinity;
  for (const p of payments) {
    const at = Date.parse(p.created_at);
    if (at < periodMs || at >= untilMs) continue;
    period.payments++;
    if (code(p.currency) === "USD") period.cash_usd += money(p.amount); else period.cash_htg += money(p.amount);
    period.received_usd += money(p.amount_usd);
  }
  period.delivered = scoped.filter((p) => {
    const at = Date.parse(String(p.delivered_at ?? ""));
    return p.status === "Livré" && at >= periodMs && at < untilMs;
  }).length;

  const days = new Map(dayKeys.map((k) => [k, empty()]));
  const months = new Map(monthKeys.map((k) => [k, empty()]));
  for (const p of payments) {
    const d = dayKey(new Date(p.created_at));
    const usd = code(p.currency) === "USD" ? money(p.amount) : 0;
    const htg = code(p.currency) === "HTG" ? money(p.amount) : 0;
    for (const bucket of [days.get(d), months.get(d.slice(0, 7))]) {
      if (!bucket) continue;
      bucket.usd += usd; bucket.htg += htg; bucket.total_usd += money(p.amount_usd); bucket.count++;
    }
  }
  for (const p of delivered) {
    if (!p.delivered_at) continue;
    const d = dayKey(new Date(p.delivered_at));
    const a = days.get(d); if (a) a.delivered++;
    const m = months.get(d.slice(0, 7)); if (m) m.delivered++;
  }

  return {
    today,
    start_label: DOKASAV_START_LABEL,
    balance_usd: money(balanceUsd),
    period: {
      start: periodStart, payments: period.payments, cash_usd: money(period.cash_usd), cash_htg: money(period.cash_htg),
      received_usd: money(period.received_usd), delivered: period.delivered, balance_usd: money(balanceUsd),
    },
    resets: resets.map((r) => ({ id: code(r.id), period_start: r.period_start ?? null, reset_at: r.reset_at, reset_by: code(r.reset_by), totals: r.totals ?? {} })),
    days: dayKeys.map((k) => ({ key: k, ...round(days.get(k) ?? empty()) })),
    months: monthKeys.map((k) => ({ key: k, ...round(months.get(k) ?? empty()) })).reverse(),
    history: ((journal.data ?? []) as Row[]).map((row) => ({
      id: code(row.id), created_at: row.created_at, action: code(row.action), details: code(row.details),
      ref: code(row.package_ref), customer_code: code(row.customer_code),
      by: code(row.user_name).replace(/\s*·\s*dokasav$/i, ""),
    })),
  };
}
