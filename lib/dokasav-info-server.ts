import { specialPackageInfo, specialPriceOf } from "@/lib/special-package";

/**
 * LECTURES « INFORMATION » DE L'ESPACE DOKASAV (serveur uniquement, clé service).
 * ════════════════════════════════════════════════════════════════════════════
 *  - Fiche complète d'un colis Dokasav (suivi, conduce, statuts datés, réception,
 *    facture, prix, colis spécial, remise, archive).
 *  - Manifestes (conduces) qui contiennent des colis Dokasav : seuls les colis
 *    Dokasav y sont montrés, jamais ceux des clients STANDA.
 * L'appelant (app/api/dokasav-portal) a déjà vérifié le rôle « dokasav » et
 * fournit la liste des codes autorisés.
 */
type Row = Record<string, any>;
type Fail = { ok: false; reason: string; status: number };

const code = (value: unknown) => String(value ?? "").trim();
const money = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100;
const num = (value: unknown) => { const n = Number(value); return Number.isFinite(n) ? n : null; };
const fail = (reason: string, status = 400): Fail => ({ ok: false, reason, status });

/** Ordre des étapes d'un colis, du dépôt à Miami à la remise. */
const STATUS_ORDER = ["Reçu à Miami", "En préparation", "En transit", "Arrivé en Haïti", "En route vers agence", "Disponible", "Facturé", "Livré"];

const DETAIL_COLUMNS = [
  "id, tracking_number, tracking_manual, customer_code, customer_name, content, quantity, weight, mcpack_billed_lbs, fob",
  "status, status_mcpack, status_dates, status_changed_at, created_date, created_at",
  "received_at, received_method, verified, verified_at, verified_by, proof_photo_url, proof_photo_at, proof_photo_by",
  "conduce_id, conduce_linked_at, invoice_id, invoiced_at, price_usd, tax_usd, total_usd, price_htg, tax_htg, total_htg",
  "bon_remise_id, delivered_at, delivered_by, archived, archived_at, archived_by, mcpack_data",
].join(", ");

async function fetchAll<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>, max = 20_000): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; from < max; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

/** Étapes datées, dans l'ordre du parcours (les étapes inconnues à la fin, par date). */
function timeline(dates: unknown): Array<{ status: string; at: string }> {
  if (!dates || typeof dates !== "object") return [];
  const entries = Object.entries(dates as Record<string, unknown>)
    .map(([status, at]) => ({ status: code(status), at: code(at) }))
    .filter((e) => e.status && e.at && !Number.isNaN(new Date(e.at).getTime()));
  const rank = (s: string) => { const i = STATUS_ORDER.indexOf(s); return i < 0 ? STATUS_ORDER.length : i; };
  return entries.sort((a, b) => rank(a.status) - rank(b.status) || a.at.localeCompare(b.at));
}

/** Fiche complète d'un colis d'un client Dokasav. */
export async function dokasavParcelInfo(db: any, input: { id: string; codes: Set<string>; normalize: (c: string) => string }): Promise<({ ok: true } & Row) | Fail> {
  const { data: p, error } = await db.from("packages").select(DETAIL_COLUMNS).eq("id", input.id).maybeSingle();
  if (error) throw error;
  if (!p) return fail("Colis introuvable. Actualisez l'écran.", 404);
  if (!input.codes.has(input.normalize(code(p.customer_code)))) return fail("Ce colis n'est pas à un client Dokasav.", 403);

  const [conduce, invoice, bon] = await Promise.all([
    code(p.conduce_id) ? db.from("conduces").select("id, conduce_number, conduce_date, office, status").eq("id", p.conduce_id).maybeSingle() : { data: null, error: null },
    code(p.invoice_id) ? db.from("invoices").select("id, invoice_number, created_at, payment_status, total_usd, has_pdf").eq("id", p.invoice_id).maybeSingle() : { data: null, error: null },
    code(p.bon_remise_id) ? db.from("bons_remise").select("id, bon_number, destination, created_at, received_at").eq("id", p.bon_remise_id).maybeSingle() : { data: null, error: null },
  ]);
  for (const r of [conduce, invoice, bon]) if (r.error) throw r.error;
  const special = specialPackageInfo(p);
  const data = (p.mcpack_data ?? {}) as Record<string, string>;
  const photo = code(p.proof_photo_url);
  return {
    ok: true,
    parcel: {
      id: code(p.id),
      tracking: code(p.tracking_manual || p.tracking_number),
      tracking_mcpack: code(p.tracking_number),
      tracking_manual: code(p.tracking_manual),
      guia: code(data.Guia),
      customer_code: code(p.customer_code), customer_name: code(p.customer_name),
      content: code(p.content), quantity: Number(p.quantity) || 1,
      weight: num(p.weight), mcpack_billed_lbs: num(p.mcpack_billed_lbs), fob: num(p.fob),
      status: code(p.status), status_mcpack: code(p.status_mcpack), status_changed_at: p.status_changed_at ?? null,
      timeline: timeline(p.status_dates),
      created_date: code(p.created_date), created_at: p.created_at ?? null,
      received_at: p.received_at ?? null, received_method: code(p.received_method),
      verified: Boolean(p.verified), verified_at: p.verified_at ?? null, verified_by: code(p.verified_by),
      photo_url: /^https:\/\//i.test(photo) ? photo : "", photo_at: p.proof_photo_at ?? null, photo_by: code(p.proof_photo_by),
      conduce: conduce.data ? {
        id: code(conduce.data.id), number: code(conduce.data.conduce_number), date: conduce.data.conduce_date ?? null,
        office: code(conduce.data.office), status: code(conduce.data.status), linked_at: p.conduce_linked_at ?? null,
      } : null,
      invoice: invoice.data ? {
        id: code(invoice.data.id), number: code(invoice.data.invoice_number), created_at: invoice.data.created_at ?? null,
        invoiced_at: p.invoiced_at ?? null, payment_status: code(invoice.data.payment_status), has_pdf: Boolean(invoice.data.has_pdf),
      } : null,
      price_usd: money(p.price_usd), tax_usd: money(p.tax_usd), total_usd: money(p.total_usd),
      price_htg: money(p.price_htg), tax_htg: money(p.tax_htg), total_htg: money(p.total_htg),
      special: special.isSpecial ? {
        kind: special.kind, reason: special.reason, imported_reason: special.importedReason,
        price: specialPriceOf(p), source: special.source,
      } : null,
      bon_remise: bon.data ? {
        number: code(bon.data.bon_number), destination: code(bon.data.destination),
        created_at: bon.data.created_at ?? null, received_at: bon.data.received_at ?? null,
      } : null,
      delivered_at: p.delivered_at ?? null, delivered_by: code(p.delivered_by),
      archived: Boolean(p.archived), archived_at: p.archived_at ?? null, archived_by: code(p.archived_by),
    },
  };
}

const LIST_COLUMNS = "id, conduce_id, customer_code, weight, status, invoice_id, archived, content, mcpack_data";

type Totals = { count: number; weight: number; weight_all: number; special: number; transit: number; counter: number; invoiced: number; delivered: number };
function addTo(t: Totals, p: Row) {
  t.count++;
  const special = specialPackageInfo(p).isSpecial;
  const w = Number(p.weight) || 0;
  // weight : poids facturable (sans les colis spéciaux, comme côté client) ; weight_all : poids total, comme côté STANDA.
  t.weight_all = Math.round((t.weight_all + w) * 100) / 100;
  if (special) t.special++;
  else t.weight = Math.round((t.weight + w) * 100) / 100;
  const s = code(p.status);
  if (s === "Livré") t.delivered++;
  else if (s === "Facturé" || (s === "Disponible" && code(p.invoice_id))) t.invoiced++;
  else if (s === "Disponible") t.counter++;
  else t.transit++;
}
const emptyTotals = (): Totals => ({ count: 0, weight: 0, weight_all: 0, special: 0, transit: 0, counter: 0, invoiced: 0, delivered: 0 });

/** Manifestes qui contiennent au moins un colis Dokasav, les plus récents d'abord. */
const LIST_CAP = 100_000;
export async function dokasavConduceList(db: any, list: string[]) {
  if (!list.length) return { conduces: [], truncated: false };
  const parcels = await fetchAll<Row>((a, b) => db.from("packages").select(LIST_COLUMNS)
    .in("customer_code", list).not("conduce_id", "is", null).eq("archived", false).order("id").range(a, b), LIST_CAP);
  const byConduce = new Map<string, { totals: Totals; clients: Set<string> }>();
  for (const p of parcels) {
    const id = code(p.conduce_id);
    let entry = byConduce.get(id);
    if (!entry) { entry = { totals: emptyTotals(), clients: new Set() }; byConduce.set(id, entry); }
    addTo(entry.totals, p);
    entry.clients.add(code(p.customer_code));
  }
  const ids = Array.from(byConduce.keys());
  const conduces: Row[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db.from("conduces").select("id, conduce_number, conduce_date, office, status, created_at").in("id", ids.slice(i, i + 200));
    if (error) throw error;
    conduces.push(...(data ?? []));
  }
  const rows = conduces.map((c) => {
    const entry = byConduce.get(code(c.id))!;
    return {
      id: code(c.id), number: code(c.conduce_number), date: c.conduce_date ?? null, office: code(c.office), status: code(c.status),
      created_at: c.created_at ?? null, clients: entry.clients.size, ...entry.totals,
    };
  }).sort((a, b) => code(b.date || b.created_at).localeCompare(code(a.date || a.created_at)) || b.number.localeCompare(a.number));
  return { conduces: rows, truncated: parcels.length >= LIST_CAP };
}

/** Un manifeste : en-tête + colis Dokasav qu'il contient (jamais ceux de STANDA). */
export async function dokasavConduceDetail(db: any, input: { id: string; list: string[] }): Promise<({ ok: true } & Row) | Fail> {
  const { data: c, error } = await db.from("conduces").select("id, conduce_number, conduce_date, office, status, created_at, updated_at").eq("id", input.id).maybeSingle();
  if (error) throw error;
  if (!c) return fail("Manifeste introuvable.", 404);
  const parcels = input.list.length ? await fetchAll<Row>((a, b) => db.from("packages")
    .select("id, tracking_number, tracking_manual, customer_code, customer_name, content, quantity, weight, status, invoice_id, archived, price_usd, tax_usd, conduce_linked_at, delivered_at, mcpack_data")
    .eq("conduce_id", input.id).in("customer_code", input.list).order("customer_code").order("id").range(a, b), 20_000) : [];
  if (!parcels.length) return fail("Ce manifeste ne contient aucun colis Dokasav.", 403);
  const live = parcels.filter((p) => !p.archived);
  const totals = emptyTotals();
  for (const p of live) addTo(totals, p);
  const invoiceIds = Array.from(new Set(parcels.map((p) => code(p.invoice_id)).filter(Boolean)));
  const numbers = new Map<string, string>();
  for (let i = 0; i < invoiceIds.length; i += 200) {
    const { data, error: invError } = await db.from("invoices").select("id, invoice_number").in("id", invoiceIds.slice(i, i + 200));
    if (invError) throw invError;
    for (const inv of (data ?? []) as Row[]) numbers.set(code(inv.id), code(inv.invoice_number));
  }
  return {
    ok: true,
    conduce: {
      id: code(c.id), number: code(c.conduce_number), date: c.conduce_date ?? null, office: code(c.office), status: code(c.status),
      created_at: c.created_at ?? null, updated_at: c.updated_at ?? null,
      clients: new Set(live.map((p) => code(p.customer_code))).size, ...totals,
    },
    parcels: parcels.map((p) => {
      const special = specialPackageInfo(p);
      return {
        id: code(p.id), tracking: code(p.tracking_manual || p.tracking_number), customer_code: code(p.customer_code), customer_name: code(p.customer_name),
        content: code(p.content), quantity: Number(p.quantity) || 1, weight: Number(p.weight) || 0, status: code(p.status), archived: Boolean(p.archived),
        price_usd: money(p.price_usd), tax_usd: money(p.tax_usd), invoice_number: numbers.get(code(p.invoice_id)) ?? "",
        special: special.isSpecial, special_kind: special.kind, special_pending: special.isSpecial && !code(p.invoice_id) && specialPriceOf(p) === null,
      };
    }),
  };
}
