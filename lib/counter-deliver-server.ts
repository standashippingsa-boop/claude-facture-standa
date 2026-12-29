/**
 * REMISE AU COMPTOIR SANS ATTENDRE LA FACTURE — logique partagée par le point
 * de retrait (app/api/pickup-agent) et l'administration (app/api/admin-counter-deliver).
 *
 * Le client voit déjà le vrai prix de chaque colis dans son compte : les colis
 * encore sans facture sont facturés ici (même moteur et même PDF que
 * l'administration), l'argent reçu est enregistré, les colis passent « Livré »
 * et ce qui reste dû devient le solde du client. Un colis spécial sans prix
 * reste bloqué. À n'importer que depuis app/api/* (client Supabase service).
 */
import { specialPackageInfo, specialPriceOf } from "./special-package";
import { DEFAULT_SMALL_PARCEL, type FixedPriceMap, type SmallParcelConfig } from "./pricing";
import type { Client, Invoice, InvoiceItem, Pkg } from "./types";
import { computeInvoice } from "./invoice-engine";
import { insertInvoiceRecord } from "./invoice-record";
import { issueInvoicePdfServer } from "./invoice-pdf-server";
import { hasSignificantInvoiceBalance, invoiceRemainingAmounts } from "./invoice-payable";
import { commitPaymentAllocations, describePaymentLines, PAYMENT_INVOICE_COLUMNS, planPaymentLines, type PaymentInvoice, type PaymentLine, type PaymentRecorder } from "./invoice-payment-server";
import { decryptPII } from "./pii-crypto";
import { getSupabaseAdminConfig } from "./supabase-server";
import { dokasavTariffVille, readDokasavRate } from "./dokasav-config-server";
import { sendPushToCustomer } from "./push-server";
import { sendFcmToCustomer } from "./push-fcm-server";
import { SITE_URL } from "./branding";

const code = (value: unknown) => String(value ?? "").trim();
const money = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;

type Row = Record<string, any>;

/** Origine sûre pour relire logo et polices publics (jamais un hôte arbitraire envoyé par la requête). */
export function assetOrigin(req: Request) {
  try {
    const url = new URL(req.url);
    if (/^(www\.)?standacommercialsa\.com$|\.vercel\.app$|^localhost$|^127\.0\.0\.1$/i.test(url.hostname)) return url.origin;
  } catch { /* adresse illisible : site officiel */ }
  return SITE_URL;
}


function missingSchemaColumn(error: unknown, column: string) {
  const message = error && typeof error === "object" && "message" in error ? String((error as { message?: unknown }).message ?? "") : "";
  return message.toLowerCase().includes(column.toLowerCase());
}

/**
 * Marque des colis « Livré » avec la date ET l'auteur de la remise (ticket de
 * remise). Les colonnes `delivered_by` puis `delivered_at` viennent de
 * migrations séparées : on retombe proprement sur ce qui existe déjà.
 */
export async function markDelivered(run: (patch: Record<string, string>) => Promise<any>, deliveredAt: string, deliveredBy: string) {
  const patches: Record<string, string>[] = [
    { status: "Livré", delivered_at: deliveredAt, delivered_by: deliveredBy },
    { status: "Livré", delivered_at: deliveredAt },
    { status: "Livré" }
  ];
  let result: any = null;
  for (const patch of patches) {
    result = await run(patch);
    if (!missingSchemaColumn(result.error, "delivered_by") && !missingSchemaColumn(result.error, "delivered_at")) return result;
  }
  return result;
}

/**
 * Une demande de retrait devient « Remis » seulement quand tous les colis
 * initialement demandés ont réellement le statut Livré. Les rapprochements se
 * font avec les deux numéros de suivi (Guía ou Tracking Number).
 */
export async function completePreparedRetraits(db: any, customerCode: string) {
  try {
    const requests = await db.from("retraits").select("id")
      .eq("customer_code", customerCode).eq("status", "Préparé");
    if (requests.error || !requests.data?.length) return 0;
    const requestIds: string[] = requests.data.map((row: { id: string }) => code(row.id)).filter(Boolean);
    const items = await db.from("retrait_items").select("retrait_id, tracking_number, tracking_manual")
      .in("retrait_id", requestIds);
    const parcels = await db.from("packages").select("tracking_number, tracking_manual, status")
      .eq("customer_code", customerCode).limit(5000);
    if (items.error || parcels.error) return 0;

    const normaliseTracking = (value: unknown) => code(value).toUpperCase();
    const deliveredTrackings = new Set((parcels.data ?? [])
      .filter((parcel: { status?: string }) => code(parcel.status) === "Livré")
      .flatMap((parcel: { tracking_number?: string | null; tracking_manual?: string | null }) => [parcel.tracking_number, parcel.tracking_manual]
        .map(normaliseTracking).filter(Boolean)));
    const byRequest = new Map<string, Array<{ tracking_number?: string | null; tracking_manual?: string | null }>>();
    for (const item of items.data ?? []) {
      const requestId = code(item.retrait_id);
      if (requestId) byRequest.set(requestId, [...(byRequest.get(requestId) ?? []), item]);
    }
    const completedIds = requestIds.filter((requestId) => {
      const requestItems = byRequest.get(requestId) ?? [];
      return requestItems.length > 0 && requestItems.every((item) =>
        [item.tracking_number, item.tracking_manual].map(normaliseTracking).filter(Boolean)
          .some((tracking) => deliveredTrackings.has(tracking)));
    });
    if (!completedIds.length) return 0;
    const update = await db.from("retraits").update({ status: "Remis" }).in("id", completedIds).eq("status", "Préparé");
    return update.error ? 0 : completedIds.length;
  } catch (error) {
    // La remise est déjà enregistrée : un souci d'affichage ne l'annule jamais.
    console.error("[counter-deliver:retraits]", error);
    return 0;
  }
}

/** Lit la sélection envoyée par l'écran : 1 à 100 identifiants uniques et valides. */
export function readPackageIds(body: any): string[] | null {
  const rawIds: unknown[] = Array.isArray(body?.package_ids) ? body.package_ids as unknown[] : [];
  const ids = Array.from(new Set(rawIds.map((id) => code(id)).filter((id) => UUID.test(id))));
  return !ids.length || ids.length !== rawIds.length || ids.length > 100 ? null : ids;
}

export type CounterDeliverInput = {
  packageIds: string[];
  mode: "livrer" | "facturer";
  lines: PaymentLine[];
  recorder: PaymentRecorder;
  /** Le caissier a confirmé qu'un paiement identique récent n'est pas un doublon. */
  allowDuplicate?: boolean;
  /** Auteur affiché sur le ticket de remise (« Prénom Nom · Point de retrait »). */
  deliveredBy: string;
  /** Lieu affiché dans le journal (zone de l'agent ou « Administration »). */
  place: string;
  assetOrigin: string;
  centralCode: string;
  /** Contrôle d'accès des colis (zone de l'agent). Retourne un motif de refus ou null. */
  checkPackages?: (customerCode: string, isCentral: boolean, packageIds: string[]) => Promise<string | null>;
  /** Contrôle d'accès d'une facture déjà émise. */
  checkInvoice?: (invoice: PaymentInvoice) => Promise<boolean>;
  audit: (action: string, details: string, packageRef: string, customerCode: string) => Promise<void>;
  /** Espace Dokasav : taux du dollar Dokasav et ville Dokasav (clients VIP sans ville STANDA). */
  dokasavPricing?: boolean;
};

export type CounterDeliverResult =
  | { ok: true; mode: "livrer" | "facturer"; delivered: number; delivered_at: string; package_ids: string[];
      invoice: { id: string; invoice_number: string } | null; payments: unknown[]; balance_usd: number; balance_htg: number }
  | { ok: false; status: number; reason: string; duplicate?: boolean };

export async function counterDeliver(db: any, input: CounterDeliverInput): Promise<CounterDeliverResult> {
  const { packageIds, mode, lines } = input;
  const fail = (status: number, reason: string): CounterDeliverResult => ({ ok: false, status, reason });

  const parcelsResult = await db.from("packages").select("*").in("id", packageIds);
  if (parcelsResult.error) throw parcelsResult.error;
  const selected = (parcelsResult.data ?? []) as Row[];
  if (selected.length !== packageIds.length) return fail(409, "Un ou plusieurs colis ne sont plus disponibles. Actualisez la liste.");
  const customerCode = code(selected[0]?.customer_code);
  if (!customerCode || selected.some((parcel) => code(parcel.customer_code) !== customerCode)) {
    return fail(400, "Une remise doit concerner un seul client.");
  }
  const isCentral = !!input.centralCode && customerCode.toUpperCase() === input.centralCode;
  if (input.checkPackages) {
    const refusal = await input.checkPackages(customerCode, isCentral, packageIds);
    if (refusal) return fail(403, refusal);
  }
  if (selected.some((parcel) => parcel.archived || !["Disponible", "Facturé"].includes(code(parcel.status)))) {
    return fail(409, "Tous les colis sélectionnés doivent être au comptoir (Disponible ou Facturé).");
  }
  const toInvoice = selected.filter((parcel) => !code(parcel.invoice_id));
  const pendingSpecial = toInvoice.filter((parcel) => specialPackageInfo(parcel).isSpecial && specialPriceOf(parcel) === null);
  if (pendingSpecial.length) {
    const refs = pendingSpecial.map((parcel) => code(parcel.tracking_manual || parcel.tracking_number)).slice(0, 3).join(", ");
    return fail(409, `Colis spécial sans prix (${refs}). Le prix doit être fixé dans la fiche client avant la remise.`);
  }
  if (toInvoice.length && isCentral) return fail(409, "Les colis du compte central se facturent depuis la facturation (choix de la ville).");

  // Factures déjà émises de ces colis.
  const existingIds = Array.from(new Set(selected.map((parcel) => code(parcel.invoice_id)).filter(Boolean)));
  if (existingIds.length) {
    const result = await db.from("invoices").select(PAYMENT_INVOICE_COLUMNS).in("id", existingIds);
    if (result.error) throw result.error;
    const existing = (result.data ?? []) as PaymentInvoice[];
    if (existing.length !== existingIds.length || existing.some((invoice) => !invoice.has_pdf)) {
      return fail(409, "Une facture de ces colis n'a pas encore son PDF. Générez-la depuis Factures.");
    }
    if (input.checkInvoice) {
      for (const invoice of existing) {
        if (!(await input.checkInvoice(invoice))) return fail(403, `La facture ${invoice.invoice_number} n'appartient pas à votre zone.`);
      }
    }
  }

  // Facture automatique des colis encore sans facture (vrais prix, aucun frais ajouté).
  let created: { id: string; invoice_number: string } | null = null;
  let rollbackInvoice = async () => {};
  if (toInvoice.length) {
    const invoiced = await invoiceCounterParcels(db, {
      customerCode, parcels: toInvoice, assetOrigin: input.assetOrigin, auditLabel: "Facture à la remise", place: input.place, audit: input.audit,
      dokasavPricing: input.dokasavPricing,
    });
    if (!invoiced.ok) return fail(invoiced.status, invoiced.reason);
    created = invoiced.invoice;
    rollbackInvoice = invoiced.rollback;
  }

  // Argent reçu : réparti sur les factures de ces colis (la plus ancienne d'abord).
  let payments: unknown[] = [];
  if (lines.length) {
    const ids = [...existingIds, ...(created ? [created.id] : [])];
    const result = await db.from("invoices").select(PAYMENT_INVOICE_COLUMNS).in("id", ids).order("created_at", { ascending: true });
    if (result.error) { await rollbackInvoice(); throw result.error; }
    const plan = planPaymentLines((result.data ?? []) as PaymentInvoice[], lines);
    if (!plan.ok) { await rollbackInvoice(); return fail(409, plan.reason); }
    const committed = await commitPaymentAllocations(db, plan.allocations, { recorder: input.recorder, allowDuplicate: input.allowDuplicate });
    if (!committed.ok) {
      await rollbackInvoice();
      return { ok: false, status: committed.conflict ? 409 : 500, reason: committed.reason, duplicate: committed.duplicate };
    }
    payments = committed.payments;
    const numbers = Array.from(new Set(committed.payments.map((payment) => payment.invoice_number))).join(", ");
    await input.audit("Paiement client reçu", `${numbers} · ${describePaymentLines(lines)} · ${input.place}`, numbers, customerCode);
  }

  // Remise : le reste éventuel devient le solde (rouge) du client.
  // À ce stade chaque colis a une facture (ancienne ou créée ci-dessus). Un colis qui l'a
  // perdue entre-temps (facture annulée sur un autre appareil) n'est PAS remis : sinon il
  // partirait sans rien devoir.
  const deliveredAt = new Date().toISOString();
  const update = await markDelivered((patch) => db.from("packages").update(patch)
    .in("id", packageIds).in("status", ["Disponible", "Facturé"]).not("invoice_id", "is", null).select("id"), deliveredAt, input.deliveredBy);
  if (update.error) throw update.error;
  const delivered = (update.data ?? []) as Array<{ id: string }>;
  const completedRetraits = await completePreparedRetraits(db, customerCode);
  const references = selected.map((parcel) => code(parcel.tracking_manual || parcel.tracking_number)).filter(Boolean).slice(0, 5).join(", ");
  await input.audit(mode === "facturer" ? "Remise avec facture" : "Remise colis",
    `${delivered.length} colis remis · ${input.place}${created ? ` · facture ${created.invoice_number}` : ""}${completedRetraits ? ` · ${completedRetraits} demande(s) clôturée(s)` : ""}`, references, customerCode);

  let balanceUsd = 0, balanceHtg = 0;
  if (!isCentral) {
    const balances = await db.from("invoices")
      .select("grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, payment_paid_usd, payment_paid_htg")
      .eq("customer_code", customerCode).eq("has_pdf", true);
    for (const row of (balances.data ?? []) as Row[]) {
      if (!hasSignificantInvoiceBalance(row as never)) continue;
      const left = invoiceRemainingAmounts(row as never);
      balanceUsd += left.remainingUsd; balanceHtg += left.remainingHtg;
    }
  }
  const pushConfig = getSupabaseAdminConfig();
  if (pushConfig && delivered.length) {
    // Envoyé AVANT la réponse : sur Vercel, une promesse non attendue peut être coupée.
    const copy = { title: "Colis remis", text: delivered.length > 1 ? `${delivered.length} colis vous ont été remis.` : "Votre colis vous a été remis." };
    await Promise.allSettled([sendPushToCustomer(pushConfig, customerCode, copy), sendFcmToCustomer(pushConfig, customerCode, copy)]);
  }
  return {
    ok: true, mode, delivered: delivered.length, delivered_at: deliveredAt, package_ids: delivered.map((row) => code(row.id)),
    invoice: created, payments, balance_usd: money(balanceUsd), balance_htg: money(balanceHtg)
  };
}

/**
 * Facture des colis au comptoir encore sans facture (même moteur et même PDF que
 * l'administration). Les colis passent « Facturé » mais restent au comptoir.
 * `rollback` annule la facture si l'étape suivante échoue.
 */
export async function invoiceCounterParcels(db: any, opts: {
  customerCode: string; parcels: Row[]; assetOrigin: string; auditLabel: string; place: string;
  audit: (action: string, details: string, packageRef: string, customerCode: string) => Promise<void>;
  /** Espace Dokasav : taux du dollar Dokasav et ville Dokasav (voir lib/dokasav-config-server). */
  dokasavPricing?: boolean;
}): Promise<{ ok: true; invoice: { id: string; invoice_number: string }; rollback: () => Promise<void> } | { ok: false; status: number; reason: string }> {
  const { customerCode } = opts;
  const toInvoice = opts.parcels;
  const fail = (status: number, reason: string) => ({ ok: false as const, status, reason });
  let created: { id: string; invoice_number: string } | null = null;
  const rollbackInvoice = async () => {
    if (!created) return;
    for (const parcel of toInvoice) {
      await db.from("packages").update({
        status: "Disponible", invoice_id: null,
        price_usd: parcel.price_usd ?? 0, tax_usd: parcel.tax_usd ?? 0, price_htg: parcel.price_htg ?? 0, tax_htg: parcel.tax_htg ?? 0
      }).eq("id", parcel.id).eq("invoice_id", created.id);
    }
    await db.from("invoice_items").delete().eq("invoice_id", created.id);
    await db.from("invoices").delete().eq("id", created.id);
  };
  if (!toInvoice.length) return fail(400, "Aucun colis à facturer.");
  {
    const [clientResult, rateResult, settingsResult] = await Promise.all([
      db.from("clients").select("*, ville:villes(id,name,price_personal,price_business,tax_personal,tax_business,fixed_fee,active)").eq("customer_code", customerCode).maybeSingle(),
      opts.dokasavPricing
        ? readDokasavRate(db).then((usd_rate) => ({ data: { usd_rate }, error: null }))
        : db.from("exchange_rate").select("usd_rate").eq("id", 1).maybeSingle(),
      db.from("app_settings").select("key, value").in("key", ["small_parcel_min", "small_parcel_max", "small_parcel_price"]),
    ]);
    if (clientResult.error) throw clientResult.error;
    const clientRow = clientResult.data as (Client & { whatsapp_encrypted?: string | null }) | null;
    if (!clientRow) return fail(404, "Fiche client introuvable.");
    let whatsapp = code(clientRow.whatsapp);
    if (!whatsapp && clientRow.whatsapp_encrypted) { try { whatsapp = code(decryptPII(code(clientRow.whatsapp_encrypted))); } catch { whatsapp = ""; } }
    const client = { ...clientRow, whatsapp } as Client;
    if (opts.dokasavPricing) client.ville = dokasavTariffVille(client);
    const rate = Number(rateResult.data?.usd_rate) || 0;
    if (rate <= 0) return fail(409, "Taux du dollar introuvable. Vérifiez Paramètres.");
    const settings = Object.fromEntries(((settingsResult.data ?? []) as Array<{ key: string; value: string }>).map((row) => [row.key, Number(row.value)]));
    const smallCfg: SmallParcelConfig = {
      min: Number.isFinite(settings.small_parcel_min) && settings.small_parcel_min >= 0 ? settings.small_parcel_min : DEFAULT_SMALL_PARCEL.min,
      max: settings.small_parcel_max > 0 ? settings.small_parcel_max : DEFAULT_SMALL_PARCEL.max,
      price: settings.small_parcel_price > 0 ? settings.small_parcel_price : DEFAULT_SMALL_PARCEL.price,
    };
    const fixedPrices: FixedPriceMap = {};
    const packageTaxes: Record<string, number> = {};
    for (const parcel of toInvoice) {
      const info = specialPackageInfo(parcel);
      if (info.isSpecial) fixedPrices[parcel.id] = { label: `Colis spécial${info.reason ? ` · ${info.reason}` : ""}`, price: specialPriceOf(parcel) ?? 0 };
      const tax = money(parcel.tax_usd);
      if (tax > 0) packageTaxes[parcel.id] = tax;
    }
    const comp = computeInvoice({
      client, pkgs: toInvoice as unknown as Pkg[], rate, smallCfg, mode: "addition",
      fixedPrices, packageTaxes, taxeFixe: 0, fraisDga: 0, discount: 0,
    });
    if (!comp.ok) return fail(409, "Facture impossible : " + comp.errors.join(" "));
    try {
      const record = await insertInvoiceRecord(db, client, comp, rate, "addition");
      created = { id: record.inv.id, invoice_number: record.invoice_number };
      await issueInvoicePdfServer(db, opts.assetOrigin, record.inv as Invoice, record.items as unknown as InvoiceItem[]);
    } catch (error) {
      await rollbackInvoice();
      return fail(409, error instanceof Error ? error.message : "Facture impossible.");
    }
    await opts.audit(opts.auditLabel, `${created.invoice_number} · ${comp.lines.length} colis · ${comp.totalUsd.toFixed(2)} USD · ${opts.place}`, created.invoice_number, customerCode);
  }
  return { ok: true, invoice: created as { id: string; invoice_number: string }, rollback: rollbackInvoice };
}
