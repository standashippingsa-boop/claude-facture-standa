/**
 * COMPTABILITÉ — calcul PUR (aucun accès réseau), partagé par la route
 * serveur /api/accounting et l'écran /comptabilite.
 *
 * Deux entités tenues À PART : STANDA et DOKASAV (clients Ergens, reconnus
 * comme ailleurs dans l'app par lib/invoice-brand.ts). Chaque entité a son
 * propre compte de résultat :
 *
 *   L1 Ventes          factures émises sur la période (USD). Pour une
 *                      commande de service, l'achat refacturé au client
 *                      (order_purchase) est retiré : ce n'est pas une marge.
 *   L2 Achats MCPACK   livres reçues (Conduces de la période) × tarif MCPACK
 *   L3 Marge brute     = L1 − L2
 *   L4 Dép. conduces   dépenses saisies sur un dossier de Conduce, réparties
 *                      sur les colis au poids, donc entre entités aux livres
 *   L5 Frais généraux  dépenses sans Conduce (partagées aux livres si « auto »)
 *   L6 Résultat net    = L3 − L4 − L5
 *   L7 Résultat / lb   = L6 ÷ livres
 *
 * Trésorerie (vue caisse) : Encaissé − Payé MCPACK − Dépenses.
 */
import { ergensMatcher } from "@/lib/invoice-brand";
import { invoiceRemainingAmounts, hasSignificantInvoiceBalance } from "@/lib/invoice-payable";

export type Entity = "standa" | "dokasav";
export const ENTITIES: Entity[] = ["standa", "dokasav"];
export const ENTITY_LABEL: Record<Entity, string> = { standa: "Standa", dokasav: "Dokasav" };

export const EXPENSE_CATEGORIES = [
  "Transport / camion", "Dédouanement / DGA", "Manutention", "Carburant", "Salaires",
  "Loyer", "Électricité / internet", "Communication", "Fournitures", "Autre"
] as const;

export type ConduceRow = { id: string; conduce_number: string; conduce_date: string | null; created_at: string | null; payment_status: string | null; payment_paid_at: string | null };
export type PackageRow = { id: string; customer_code: string | null; customer_name: string | null; weight: number | null; mcpack_billed_lbs: number | null; conduce_id: string | null; invoice_id: string | null };
export type InvoiceRow = {
  id: string; invoice_number: string; customer_code: string | null; customer_name: string | null;
  invoice_kind: string | null; total_usd: number | null; total_htg: number | null; grand_total: number | null;
  exchange_rate_used: number | null; order_purchase: number | null; order_deposit: number | null; balance_due: number | null;
  payment_paid_usd: number | null; payment_paid_htg: number | null; payment_status: string | null; created_at: string | null;
};
export type PaymentRow = { id: string; invoice_id: string; amount: number | null; currency: string | null; amount_usd: number | null; payment_method: string | null; received_by_name: string | null; created_at: string | null };
export type ExpenseRow = {
  id: string; conduce_id: string | null; entity: "auto" | Entity; category: string; label: string;
  amount: number; currency: "USD" | "HTG"; amount_usd: number; spent_on: string;
  created_by_name: string; created_by_role: string; created_at: string;
};

export type Ledger = {
  ventes: number; achatsMcpack: number; margeBrute: number; depConduces: number; fraisGeneraux: number;
  resultat: number; parLivre: number; livres: number; colis: number;
  encaisse: number; payeMcpack: number; tresorerie: number; facturesCount: number; paiementsCount: number;
};
export type ClientBalance = { code: string; name: string; invoices: number; balanceUsd: number; oldest: string };
export type ClientProfit = { code: string; name: string; colis: number; livres: number; ventes: number; coutMcpack: number; depenses: number; marge: number; nonFactures: number };
export type Movement = { at: string; kind: "paiement" | "depense" | "mcpack"; entity: Entity; label: string; detail: string; amountUsd: number };
export type SeriesPoint = { key: string; label: string; standa: number; dokasav: number };
export type ConduceSummary = { id: string; number: string; date: string; colis: number; livres: number; depensesUsd: number; paidMcpack: boolean };

export type AccountingReport = {
  from: string; to: string; rate: number; exchangeRate: number;
  ledgers: Record<Entity, Ledger>;
  mcpackDue: Record<Entity, number>;
  balances: Record<Entity, ClientBalance[]>;
  profits: Record<Entity, ClientProfit[]>;
  movements: Movement[];
  series: { day: SeriesPoint[]; week: SeriesPoint[]; month: SeriesPoint[] };
  expenses: Array<ExpenseRow & { conduce_number: string; split: Record<Entity, number> }>;
  conduces: ConduceSummary[];
};

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
export const lbsOf = (p: PackageRow) => p.mcpack_billed_lbs != null && num(p.mcpack_billed_lbs) > 0 ? num(p.mcpack_billed_lbs) : num(p.weight);

const TZ = "America/Port-au-Prince";
const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
/** Date locale Haïti AAAA-MM-JJ d'un horodatage (ou d'une date déjà au bon format). */
export function localDay(value: string | null | undefined): string {
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : dayFmt.format(d);
}
export function todayLocal() { return dayFmt.format(new Date()); }
function addDays(day: string, n: number) {
  const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
/** Lundi de la semaine d'un jour. */
export function weekStart(day: string) {
  const d = new Date(day + "T12:00:00Z"); const dow = (d.getUTCDay() + 6) % 7; return addDays(day, -dow);
}
export function monthStart(day: string) { return day.slice(0, 8) + "01"; }
export function monthEnd(day: string) {
  const d = new Date(monthStart(day) + "T12:00:00Z"); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10);
}
/** Bornes d'une période (jour, semaine lundi→dimanche, mois). */
export function periodRange(kind: "day" | "week" | "month", anchor = todayLocal()): { from: string; to: string } {
  if (kind === "day") return { from: anchor, to: anchor };
  if (kind === "week") { const from = weekStart(anchor); return { from, to: addDays(from, 6) }; }
  return { from: monthStart(anchor), to: monthEnd(anchor) };
}
export function shiftAnchor(kind: "day" | "week" | "month", anchor: string, dir: -1 | 1) {
  if (kind === "day") return addDays(anchor, dir);
  if (kind === "week") return addDays(anchor, 7 * dir);
  const d = new Date(monthStart(anchor) + "T12:00:00Z"); d.setUTCMonth(d.getUTCMonth() + dir); return d.toISOString().slice(0, 10);
}

const emptyLedger = (): Ledger => ({ ventes: 0, achatsMcpack: 0, margeBrute: 0, depConduces: 0, fraisGeneraux: 0, resultat: 0, parLivre: 0, livres: 0, colis: 0, encaisse: 0, payeMcpack: 0, tresorerie: 0, facturesCount: 0, paiementsCount: 0 });

/** Chiffre d'affaires propre d'une facture (USD), achat refacturé exclu. */
export function invoiceRevenue(inv: InvoiceRow) {
  const total = num(inv.total_usd) || num(inv.grand_total);
  if (inv.invoice_kind === "service_order") return Math.max(0, total - num(inv.order_purchase));
  return total;
}

export function buildReport(input: {
  from: string; to: string; rate: number; exchangeRate: number; ergensCodes: unknown;
  conduces: ConduceRow[]; packages: PackageRow[]; invoices: InvoiceRow[]; payments: PaymentRow[]; expenses: ExpenseRow[];
}): AccountingReport {
  const { from, to, rate } = input;
  const inRange = (day: string) => !!day && day >= from && day <= to;
  const isErgens = ergensMatcher(input.ergensCodes);
  const entityOf = (code: unknown, name: unknown): Entity => (isErgens(code, name) ? "dokasav" : "standa");

  const conduceById = new Map(input.conduces.map((c) => [c.id, c]));
  const conduceDay = (c: ConduceRow | undefined) => (c ? localDay(c.conduce_date) || localDay(c.created_at) : "");
  const invoiceById = new Map(input.invoices.map((i) => [i.id, i]));

  // Livres par Conduce et par entité (pour répartir les dépenses).
  const conduceLbs = new Map<string, Record<Entity, number>>();
  const conduceCount = new Map<string, number>();
  const invoiceLbs = new Map<string, number>();
  for (const p of input.packages) {
    const e = entityOf(p.customer_code, p.customer_name);
    const lbs = lbsOf(p);
    if (p.conduce_id) {
      const row = conduceLbs.get(p.conduce_id) ?? { standa: 0, dokasav: 0 };
      row[e] += lbs; conduceLbs.set(p.conduce_id, row);
      conduceCount.set(p.conduce_id, (conduceCount.get(p.conduce_id) ?? 0) + 1);
    }
    if (p.invoice_id) invoiceLbs.set(p.invoice_id, (invoiceLbs.get(p.invoice_id) ?? 0) + lbs);
  }

  const ledgers: Record<Entity, Ledger> = { standa: emptyLedger(), dokasav: emptyLedger() };
  const movements: Movement[] = [];

  // Ventes
  for (const inv of input.invoices) {
    if (!inRange(localDay(inv.created_at))) continue;
    const e = entityOf(inv.customer_code, inv.customer_name);
    ledgers[e].ventes += invoiceRevenue(inv);
    ledgers[e].facturesCount += 1;
  }
  // Encaissements
  for (const pay of input.payments) {
    const inv = invoiceById.get(pay.invoice_id);
    const e = entityOf(inv?.customer_code, inv?.customer_name);
    const usd = num(pay.amount_usd);
    if (inRange(localDay(pay.created_at))) { ledgers[e].encaisse += usd; ledgers[e].paiementsCount += 1; }
    movements.push({
      at: pay.created_at ?? "", kind: "paiement", entity: e,
      label: [inv?.customer_code, inv?.customer_name].filter(Boolean).join(" · ") || "Paiement client",
      detail: [inv?.invoice_number, `${r2(num(pay.amount))} ${pay.currency ?? ""}`, pay.payment_method, pay.received_by_name].filter(Boolean).join(" · "),
      amountUsd: r2(usd)
    });
  }

  // Livres + achats MCPACK (accrual, date du Conduce) ; paiements MCPACK (date de paiement).
  const mcpackDue: Record<Entity, number> = { standa: 0, dokasav: 0 };
  const profitMap: Record<Entity, Map<string, ClientProfit>> = { standa: new Map(), dokasav: new Map() };
  const conduceExpenseUsd = new Map<string, number>();
  for (const x of input.expenses) if (x.conduce_id && x.entity === "auto") conduceExpenseUsd.set(x.conduce_id, (conduceExpenseUsd.get(x.conduce_id) ?? 0) + num(x.amount_usd));

  for (const p of input.packages) {
    if (!p.conduce_id) continue;
    const c = conduceById.get(p.conduce_id);
    if (!c) continue;
    const e = entityOf(p.customer_code, p.customer_name);
    const lbs = lbsOf(p);
    const paid = c.payment_status === "Payé";
    if (!paid) mcpackDue[e] += lbs * rate;
    if (paid && inRange(localDay(c.payment_paid_at))) ledgers[e].payeMcpack += lbs * rate;
    if (!inRange(conduceDay(c))) continue;
    ledgers[e].livres += lbs; ledgers[e].colis += 1;
    ledgers[e].achatsMcpack += lbs * rate;

    // Bénéfice par client : vente de la facture répartie au poids sur ses colis.
    const code = String(p.customer_code ?? "").trim().toUpperCase() || "—";
    const row = profitMap[e].get(code) ?? { code, name: String(p.customer_name ?? ""), colis: 0, livres: 0, ventes: 0, coutMcpack: 0, depenses: 0, marge: 0, nonFactures: 0 };
    row.colis += 1; row.livres += lbs; row.coutMcpack += lbs * rate;
    if (!row.name && p.customer_name) row.name = String(p.customer_name);
    const inv = p.invoice_id ? invoiceById.get(p.invoice_id) : undefined;
    if (inv) {
      const total = invoiceLbs.get(inv.id) ?? 0;
      row.ventes += total > 0 ? invoiceRevenue(inv) * (lbs / total) : 0;
    } else row.nonFactures += 1;
    const cl = conduceLbs.get(p.conduce_id);
    const allLbs = cl ? cl.standa + cl.dokasav : 0;
    if (allLbs > 0) row.depenses += (conduceExpenseUsd.get(p.conduce_id) ?? 0) * (lbs / allLbs);
    profitMap[e].set(code, row);
  }

  // Mouvements « paiement MCPACK » (un par Conduce payé).
  for (const c of input.conduces) {
    if (c.payment_status !== "Payé" || !c.payment_paid_at) continue;
    const cl = conduceLbs.get(c.id);
    if (!cl) continue;
    for (const e of ENTITIES) {
      if (cl[e] <= 0) continue;
      movements.push({ at: c.payment_paid_at, kind: "mcpack", entity: e, label: `MCPACK · Conduce ${c.conduce_number}`, detail: `${r2(cl[e])} lb × ${rate} $`, amountUsd: -r2(cl[e] * rate) });
    }
  }

  // Dépenses
  const periodLbs = { standa: ledgers.standa.livres, dokasav: ledgers.dokasav.livres };
  const expenses: AccountingReport["expenses"] = [];
  for (const x of input.expenses) {
    const usd = num(x.amount_usd);
    let split: Record<Entity, number>;
    if (x.entity !== "auto") split = { standa: x.entity === "standa" ? usd : 0, dokasav: x.entity === "dokasav" ? usd : 0 };
    else {
      const base = x.conduce_id ? conduceLbs.get(x.conduce_id) : periodLbs;
      const total = base ? base.standa + base.dokasav : 0;
      split = total > 0 ? { standa: usd * (base!.standa / total), dokasav: usd * (base!.dokasav / total) } : { standa: usd, dokasav: 0 };
    }
    const conduce = x.conduce_id ? conduceById.get(x.conduce_id) : undefined;
    if (inRange(x.spent_on)) {
      for (const e of ENTITIES) {
        if (x.conduce_id) ledgers[e].depConduces += split[e]; else ledgers[e].fraisGeneraux += split[e];
      }
      expenses.push({ ...x, conduce_number: conduce?.conduce_number ?? "", split: { standa: r2(split.standa), dokasav: r2(split.dokasav) } });
    }
    for (const e of ENTITIES) {
      if (split[e] <= 0) continue;
      movements.push({ at: x.created_at, kind: "depense", entity: e, label: `${x.category}${conduce ? ` · Conduce ${conduce.conduce_number}` : ""}`, detail: [x.label, `${r2(x.amount)} ${x.currency}`, x.created_by_name].filter(Boolean).join(" · "), amountUsd: -r2(split[e]) });
    }
  }

  for (const e of ENTITIES) {
    const l = ledgers[e];
    l.margeBrute = l.ventes - l.achatsMcpack;
    l.resultat = l.margeBrute - l.depConduces - l.fraisGeneraux;
    l.parLivre = l.livres > 0 ? l.resultat / l.livres : 0;
    l.tresorerie = l.encaisse - l.payeMcpack - l.depConduces - l.fraisGeneraux;
    for (const k of Object.keys(l) as (keyof Ledger)[]) if (k !== "colis" && k !== "facturesCount" && k !== "paiementsCount") l[k] = r2(l[k]);
    mcpackDue[e] = r2(mcpackDue[e]);
  }

  // Soldes clients (toutes dates : une dette ne s'efface pas avec la période).
  const balanceMap: Record<Entity, Map<string, ClientBalance>> = { standa: new Map(), dokasav: new Map() };
  for (const inv of input.invoices) {
    if (!hasSignificantInvoiceBalance(inv)) continue;
    const rem = invoiceRemainingAmounts(inv).remainingUsd;
    if (rem <= 0) continue;
    const e = entityOf(inv.customer_code, inv.customer_name);
    const code = String(inv.customer_code ?? "").trim().toUpperCase() || "—";
    const row = balanceMap[e].get(code) ?? { code, name: String(inv.customer_name ?? ""), invoices: 0, balanceUsd: 0, oldest: localDay(inv.created_at) };
    row.invoices += 1; row.balanceUsd += rem;
    const d = localDay(inv.created_at); if (d && (!row.oldest || d < row.oldest)) row.oldest = d;
    balanceMap[e].set(code, row);
  }

  const balances = { standa: [] as ClientBalance[], dokasav: [] as ClientBalance[] };
  const profits = { standa: [] as ClientProfit[], dokasav: [] as ClientProfit[] };
  for (const e of ENTITIES) {
    balances[e] = Array.from(balanceMap[e].values()).map((b) => ({ ...b, balanceUsd: r2(b.balanceUsd) })).sort((a, b) => b.balanceUsd - a.balanceUsd);
    profits[e] = Array.from(profitMap[e].values()).map((p) => ({
      ...p, livres: r2(p.livres), ventes: r2(p.ventes), coutMcpack: r2(p.coutMcpack), depenses: r2(p.depenses),
      marge: r2(p.ventes - p.coutMcpack - p.depenses)
    })).sort((a, b) => b.marge - a.marge);
  }

  // Séries de livres (indépendantes de la période choisie).
  const today = todayLocal();
  const dayKeys = Array.from({ length: 30 }, (_, i) => addDays(today, i - 29));
  const weekKeys = Array.from({ length: 12 }, (_, i) => addDays(weekStart(today), 7 * (i - 11)));
  const monthKeys: string[] = [];
  { let m = monthStart(today); for (let i = 0; i < 12; i++) { monthKeys.unshift(m); m = shiftAnchor("month", m, -1); } }
  const mk = (keys: string[], label: (k: string) => string) => new Map(keys.map((k) => [k, { key: k, label: label(k), standa: 0, dokasav: 0 } as SeriesPoint]));
  const MONTHS = ["janv", "févr", "mars", "avr", "mai", "juin", "juil", "août", "sept", "oct", "nov", "déc"];
  const sDay = mk(dayKeys, (k) => `${k.slice(8)}/${k.slice(5, 7)}`);
  const sWeek = mk(weekKeys, (k) => `${k.slice(8)}/${k.slice(5, 7)}`);
  const sMonth = mk(monthKeys, (k) => `${MONTHS[Number(k.slice(5, 7)) - 1]} ${k.slice(2, 4)}`);
  for (const p of input.packages) {
    if (!p.conduce_id) continue;
    const d = conduceDay(conduceById.get(p.conduce_id));
    if (!d) continue;
    const e = entityOf(p.customer_code, p.customer_name);
    const lbs = lbsOf(p);
    const a = sDay.get(d); if (a) a[e] += lbs;
    const b = sWeek.get(weekStart(d)); if (b) b[e] += lbs;
    const c = sMonth.get(monthStart(d)); if (c) c[e] += lbs;
  }
  const fin = (m: Map<string, SeriesPoint>) => Array.from(m.values()).map((p) => ({ ...p, standa: r2(p.standa), dokasav: r2(p.dokasav) }));

  // Résumé des Conduces (sélecteur pour saisir une dépense).
  const expByConduce = new Map<string, number>();
  for (const x of input.expenses) if (x.conduce_id) expByConduce.set(x.conduce_id, (expByConduce.get(x.conduce_id) ?? 0) + num(x.amount_usd));
  const conduces: ConduceSummary[] = input.conduces.map((c) => {
    const cl = conduceLbs.get(c.id);
    return { id: c.id, number: c.conduce_number, date: conduceDay(c), colis: conduceCount.get(c.id) ?? 0, livres: r2(cl ? cl.standa + cl.dokasav : 0), depensesUsd: r2(expByConduce.get(c.id) ?? 0), paidMcpack: c.payment_status === "Payé" };
  }).sort((a, b) => (b.date || "").localeCompare(a.date || "") || b.number.localeCompare(a.number, undefined, { numeric: true }));

  movements.sort((a, b) => (b.at || "").localeCompare(a.at || ""));

  return {
    from, to, rate, exchangeRate: input.exchangeRate,
    ledgers, mcpackDue, balances, profits,
    movements: movements.slice(0, 60),
    series: { day: fin(sDay), week: fin(sWeek), month: fin(sMonth) },
    expenses: expenses.sort((a, b) => b.spent_on.localeCompare(a.spent_on) || b.created_at.localeCompare(a.created_at)),
    conduces
  };
}
