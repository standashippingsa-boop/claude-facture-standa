import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdminConfig } from "@/lib/supabase-server";
import { clientIp, rateLimit, tooMany } from "@/lib/ratelimit";
import { hasSignificantInvoiceBalance, invoicePayableAmounts, invoiceRemainingAmounts, paymentStatusFromAmounts } from "@/lib/invoice-payable";
import { specialPackageInfo, specialPriceOf, tarifPriceFor } from "@/lib/special-package";
import { computePrice, DEFAULT_SMALL_PARCEL, round2, villeForClient, type FixedPriceMap, type SmallParcelConfig } from "@/lib/pricing";
import type { AccountType, Client, Invoice, InvoiceItem, Pkg, Ville } from "@/lib/types";
import { computeInvoice } from "@/lib/invoice-engine";
import { insertInvoiceRecord } from "@/lib/invoice-record";
import { issueInvoicePdfServer } from "@/lib/invoice-pdf-server";
import { sendPushToCustomer } from "@/lib/push-server";
import { sendFcmToCustomer } from "@/lib/push-fcm-server";
import { sendAgentReport } from "@/lib/agent-report-server";
import { decryptPII } from "@/lib/pii-crypto";
import { SITE_URL } from "@/lib/branding";
import { commitPaymentAllocations, describePaymentLines, PAYMENT_INVOICE_COLUMNS, planPaymentLines, readInvoiceIds, readPaymentLines, type PaymentInvoice } from "@/lib/invoice-payment-server";

/**
 * API isolée des points de retrait.
 * L'agent n'a aucun droit RLS direct sur les colis, clients, factures ou
 * paiements. Toutes les données sortent d'ici après une double vérification:
 * la session appartient à un agent_retrait ET le client est dans sa zone.
 */
type Agent = {
  id: string; username: string; prenom: string; nom: string;
  role: string; pickup_ville_id: string | null;
};
type Parcel = {
  id: string; tracking_number: string | null; tracking_manual: string | null;
  customer_code: string; quantity: number | null; content: string | null;
  created_date: string | null; received_at: string | null; delivered_at: string | null; status: string;
  invoice_id: string | null; conduce_id: string | null; bon_remise_id: string | null; archived: boolean | null;
  mcpack_data: Record<string, string> | null;
  weight?: number | null; created_at?: string | null; status_dates?: Record<string, string> | null;
  price_usd?: number | null; tax_usd?: number | null; price_htg?: number | null; tax_htg?: number | null;
};
type ZoneInvoice = {
  id: string; invoice_number: string; customer_code: string; package_count: number | null;
  grand_total: number | null; total_usd: number | null; total_htg: number | null; exchange_rate_used: number | null;
  order_deposit: number | null; balance_due: number | null;
  has_pdf: boolean | null; created_at: string; payment_status: string | null;
  payment_paid_usd: number | null; payment_paid_htg: number | null;
};
type ZoneCustomer = {
  customer_code: string; fullname: string | null; surname: string | null;
  account_type?: string | null; created_at?: string | null; pickup_location?: string | null;
  phone?: string | null; whatsapp?: string | null; id_type?: string | null; id_number?: string | null;
};
/** Fiche client de l'agent : seulement ce qu'il faut pour servir et identifier le client au comptoir. */
const CLIENT_CARD_COLUMNS = "customer_code, fullname, surname, account_type, created_at, pickup_location, phone, whatsapp, phone_encrypted, whatsapp_encrypted, id_type, id_number";
type CustomerBalance = { usd: number; htg: number; invoiceId: string; invoiceNumber: string };
type ZonePayment = {
  id: string; invoice_id: string; amount: number | null; currency: string | null;
  amount_usd: number | null; amount_htg: number | null;
  payment_method: string | null; payment_reference: string | null;
  recorded_by_role: string | null; created_at: string;
  settled_at?: string | null;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;
const money = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100;
const code = (value: unknown) => String(value ?? "").trim();
const paymentSourceLabel = (role: string | null) => code(role) === "admin" ? "Administrateur" : "Point de retrait";

/** Origine sûre pour relire logo et polices publics (jamais un hôte arbitraire envoyé par la requête). */
function assetOrigin(req: Request) {
  try {
    const url = new URL(req.url);
    if (/^(www\.)?standacommercialsa\.com$|\.vercel\.app$|^localhost$|^127\.0\.0\.1$/i.test(url.hostname)) return url.origin;
  } catch { /* adresse illisible : site officiel */ }
  return SITE_URL;
}

function bearerToken(req: Request) {
  const value = req.headers.get("authorization") ?? "";
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}
function agentName(agent: Agent) {
  return [agent.prenom, agent.nom].filter(Boolean).join(" ") || agent.username;
}
function auditRow(req: Request, agent: Agent, action: string, details: string, packageRef = "", customerCode = "") {
  return {
    user_name: `${agentName(agent)} · agent_retrait`, action, details,
    package_ref: packageRef.slice(0, 120), customer_code: customerCode.slice(0, 60),
    ip_address: clientIp(req),
    user_agent: (req.headers.get("user-agent") ?? "").slice(0, 400)
  };
}

async function contextFor(req: Request): Promise<
  | { ok: true; db: any; agent: Agent; zoneName: string }
  | { ok: false; response: NextResponse }
> {
  const config = getSupabaseAdminConfig();
  if (!config) return { ok: false, response: NextResponse.json({ ok: false, reason: "Service indisponible." }, { status: 503 }) };
  const token = bearerToken(req);
  if (!token) return { ok: false, response: NextResponse.json({ ok: false, reason: "Session requise." }, { status: 401 }) };

  // Le client Supabase est utilisé EXCLUSIVEMENT ici, sur le serveur Vercel.
  const db: any = createClient(config.url, config.key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: auth } = await db.auth.getUser(token);
  if (!auth.user) return { ok: false, response: NextResponse.json({ ok: false, reason: "Session invalide." }, { status: 401 }) };

  const result = await db.from("staff").select("id, username, prenom, nom, role, pickup_ville_id")
    .eq("auth_user_id", auth.user.id).maybeSingle();
  const agent = result.data as Agent | null;
  if (!agent || agent.role !== "agent_retrait") {
    return { ok: false, response: NextResponse.json({ ok: false, reason: "Accès réservé aux agents de remise." }, { status: 403 }) };
  }
  if (!agent.pickup_ville_id) {
    return { ok: false, response: NextResponse.json({ ok: false, reason: "Votre zone de remise n'est pas configurée." }, { status: 409 }) };
  }
  const zoneResult = await db.from("villes").select("name").eq("id", agent.pickup_ville_id).maybeSingle();
  if (!zoneResult.data?.name) {
    return { ok: false, response: NextResponse.json({ ok: false, reason: "Votre zone de remise est introuvable." }, { status: 409 }) };
  }
  return { ok: true, db, agent, zoneName: code(zoneResult.data.name) };
}

async function zoneCustomers(db: any, villeId: string): Promise<ZoneCustomer[]> {
  let result = await db.from("clients").select(CLIENT_CARD_COLUMNS).eq("ville_id", villeId).neq("customer_code", "");
  // Base plus ancienne (colonnes de fiche absentes) : on garde au moins le nom.
  if (result.error) result = await db.from("clients").select("customer_code, fullname, surname").eq("ville_id", villeId).neq("customer_code", "");
  if (result.error) throw result.error;
  const known = new Map<string, ZoneCustomer>();
  const readPii = (plain: unknown, encrypted: unknown) => {
    const clear = code(plain);
    if (clear) return clear;
    try { return code(decryptPII(code(encrypted))); } catch { return ""; }
  };
  for (const row of (result.data ?? []) as Array<Record<string, string | null>>) {
    const customer_code = code(row.customer_code);
    if (customer_code) known.set(customer_code, {
      customer_code, fullname: row.fullname, surname: row.surname,
      account_type: row.account_type ?? null, created_at: row.created_at ?? null, pickup_location: row.pickup_location ?? null,
      phone: readPii(row.phone, row.phone_encrypted), whatsapp: readPii(row.whatsapp, row.whatsapp_encrypted),
      id_type: row.id_type ?? null, id_number: row.id_number ?? null
    });
  }
  return Array.from(known.values());
}

function customerName(customer?: ZoneCustomer) {
  return [code(customer?.fullname), code(customer?.surname)].filter(Boolean).join(" ");
}

function paymentDetails(status: string, payments: ZonePayment[]) {
  if (!payments.length) return "";
  const methods = Array.from(new Set(payments.map((payment) => code(payment.payment_method)).filter(Boolean)));
  if (!methods.length) return "";
  const sources = new Set(payments.map((payment) => code(payment.recorded_by_role)));
  const source = sources.size === 1
    ? sources.has("admin") ? " · Administrateur" : sources.has("agent_retrait") ? " · Point de retrait" : ""
    : " · Paiements multiples";
  return `${status === "Payé" ? "Payé" : "Paiement enregistré"} par ${methods.join(", ")}${source}`;
}

function missingSchemaColumn(error: unknown, column: string) {
  const message = error && typeof error === "object" && "message" in error ? String(error.message ?? "") : "";
  return message.toLowerCase().includes(column.toLowerCase());
}

/**
 * Marque des colis « Livré » avec la date ET l'agent de la remise (ticket de
 * remise). Les colonnes `delivered_by` puis `delivered_at` viennent de
 * migrations séparées : on retombe proprement sur ce qui existe déjà.
 */
async function markDelivered(run: (patch: Record<string, string>) => Promise<any>, deliveredAt: string, deliveredBy: string) {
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

async function customerBelongsToZone(db: any, customerCode: string, villeId: string) {
  const result = await db.from("clients").select("ville_id").eq("customer_code", customerCode).maybeSingle();
  return result.data?.ville_id === villeId;
}

/**
 * Kont santral STANDA pa gen vil kliyan: se destinasyon Bon de remise a ki
 * bay zòn li. Sa evite yon koli Port-de-Paix parèt sou ekran Gonaïves, epi
 * sa kenbe kont lan deyò dosye kliyan òdinè yo.
 */
async function centralAccountCode(db: any) {
  const result = await db.from("app_settings").select("value").eq("key", "central_account_code").maybeSingle();
  if (result.error) throw result.error;
  return code(result.data?.value).toUpperCase();
}

async function centralPackagesBelongToZone(db: any, centralCode: string, packageIds: string[], zoneName: string) {
  const ids = Array.from(new Set(packageIds.map(code).filter((id) => uuid.test(id))));
  if (!centralCode || !ids.length) return false;
  const packagesResult = await db.from("packages").select("id, customer_code, bon_remise_id")
    .in("id", ids).eq("customer_code", centralCode);
  if (packagesResult.error) throw packagesResult.error;
  const rows = (packagesResult.data ?? []) as Array<{ id: string; customer_code: string; bon_remise_id: string | null }>;
  if (rows.length !== ids.length || rows.some((row) => !code(row.bon_remise_id))) return false;
  const bonIds = Array.from(new Set(rows.map((row) => code(row.bon_remise_id)).filter(Boolean)));
  const bonsResult = await db.from("bons_remise").select("id").in("id", bonIds).ilike("destination", zoneName);
  if (bonsResult.error) throw bonsResult.error;
  return (bonsResult.data ?? []).length === bonIds.length;
}

async function invoiceBelongsToAgentZone(db: any, invoiceId: string, customerCode: string, villeId: string, zoneName: string, centralCode: string) {
  if (code(customerCode).toUpperCase() !== centralCode) return customerBelongsToZone(db, customerCode, villeId);
  const packagesResult = await db.from("packages").select("id").eq("invoice_id", invoiceId).eq("customer_code", centralCode);
  if (packagesResult.error) throw packagesResult.error;
  const packageIds = (packagesResult.data ?? []).map((row: { id: string }) => code(row.id)).filter(Boolean);
  return centralPackagesBelongToZone(db, centralCode, packageIds, zoneName);
}

/**
 * Une demande de retrait devient « Remis » seulement quand tous les colis
 * initialement demandés ont réellement le statut Livré. Les rapprochements se
 * font avec les deux numéros de suivi, puisque les anciennes demandes peuvent
 * contenir la Guía ou le Tracking Number.
 */
async function completePreparedRetraits(db: any, customerCode: string) {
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
    // La remise du colis est déjà enregistrée. Un problème de synchronisation
    // de l'affichage ne doit jamais annuler la remise validée par l'agent.
    console.error("[pickup-agent:retraits]", error);
    return 0;
  }
}

async function writeAudit(db: any, req: Request, agent: Agent, action: string, details: string, packageRef = "", customerCode = "") {
  try {
    const { error } = await db.from("journal").insert(auditRow(req, agent, action, details, packageRef, customerCode));
    if (error) console.error("[pickup-agent:audit]", error);
  } catch (error) { console.error("[pickup-agent:audit]", error); }
}

export async function GET(req: Request) {
  const rl = await rateLimit("pickup-agent:read:" + clientIp(req), 600, 60_000);
  if (!rl.ok) return tooMany(rl.retryAfter);
  try {
    const context = await contextFor(req);
    if (!context.ok) return context.response;
    const { db, agent, zoneName } = context;
    const centralCode = await centralAccountCode(db);
    // Même si le compte central a été créé avec une ville par erreur, il ne
    // doit jamais devenir un dossier client de cette ville.
    const customers = (await zoneCustomers(db, agent.pickup_ville_id!))
      .filter((customer) => customer.customer_code.toUpperCase() !== centralCode);
    const codes = customers.map((customer) => customer.customer_code);
    const customerByCode = new Map(customers.map((customer) => [customer.customer_code, customer]));
    // Se Bon de remise a, pa fich kliyan an, ki deside nan ki zòn kont
    // santral la parèt. Nou pran id yo anvan pou n pa janm voye yon koli nan
    // yon lòt vil, menm si yon Conduce gen plizyè destinasyon.
    const centralBonsResult = await db.from("bons_remise").select("id").ilike("destination", zoneName);
    if (centralBonsResult.error && !String(centralBonsResult.error.message ?? "").includes("does not exist")) throw centralBonsResult.error;
    const centralBonIds = (centralBonsResult.data ?? []).map((bon: { id: string }) => code(bon.id)).filter(Boolean);

    let parcels: Parcel[] = [];
    let invoices: ZoneInvoice[] = [];
    if (codes.length) {
      // Un colis livré doit rester consultable dans l'historique et depuis son
      // numéro de facture, même si l'administration l'a archivé par la suite.
      // Les autres colis archivés restent, eux, invisibles pour l'agent.
      let parcelResult = await db.from("packages").select("id, tracking_number, tracking_manual, customer_code, quantity, content, weight, price_usd, tax_usd, price_htg, tax_htg, created_at, status_dates, created_date, received_at, delivered_at, status, invoice_id, conduce_id, bon_remise_id, archived, mcpack_data")
        .in("customer_code", codes).order("created_at", { ascending: false }).limit(5000);
      // Le site reste utilisable durant le très court délai entre le
      // déploiement et l'application de la migration Supabase.
      if (missingSchemaColumn(parcelResult.error, "delivered_at")) {
        parcelResult = await db.from("packages").select("id, tracking_number, tracking_manual, customer_code, quantity, content, weight, price_usd, tax_usd, price_htg, tax_htg, created_at, status_dates, created_date, received_at, status, invoice_id, conduce_id, bon_remise_id, archived, mcpack_data")
          .in("customer_code", codes).order("created_at", { ascending: false }).limit(5000);
      }
      const invoiceResult = await db.from("invoices").select("id, invoice_number, customer_code, customer_name, package_count, grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, has_pdf, created_at, payment_status, payment_paid_usd, payment_paid_htg")
        .in("customer_code", codes).order("created_at", { ascending: false }).limit(1000);
      if (parcelResult.error) throw parcelResult.error;
      if (invoiceResult.error) throw invoiceResult.error;
      parcels = ((parcelResult.data ?? []) as Parcel[])
        .filter((parcel) => !parcel.archived || code(parcel.status) === "Livré");
      invoices = (invoiceResult.data ?? []) as ZoneInvoice[];
    }

    if (centralCode && centralBonIds.length) {
      let centralParcelsResult = await db.from("packages").select("id, tracking_number, tracking_manual, customer_code, quantity, content, weight, price_usd, tax_usd, price_htg, tax_htg, created_at, status_dates, created_date, received_at, delivered_at, status, invoice_id, conduce_id, bon_remise_id, archived, mcpack_data")
        .eq("customer_code", centralCode).in("bon_remise_id", centralBonIds).order("created_at", { ascending: false }).limit(5000);
      if (missingSchemaColumn(centralParcelsResult.error, "delivered_at")) {
        centralParcelsResult = await db.from("packages").select("id, tracking_number, tracking_manual, customer_code, quantity, content, weight, price_usd, tax_usd, price_htg, tax_htg, created_at, status_dates, created_date, received_at, status, invoice_id, conduce_id, bon_remise_id, archived, mcpack_data")
          .eq("customer_code", centralCode).in("bon_remise_id", centralBonIds).order("created_at", { ascending: false }).limit(5000);
      }
      if (centralParcelsResult.error) throw centralParcelsResult.error;
      const centralParcels = ((centralParcelsResult.data ?? []) as Parcel[])
        .filter((parcel) => !parcel.archived || code(parcel.status) === "Livré");
      const centralInvoiceIds = Array.from(new Set(centralParcels.map((parcel) => code(parcel.invoice_id)).filter(Boolean)));
      let eligibleCentralInvoiceIds = new Set<string>();
      if (centralInvoiceIds.length) {
        // Yon fakti kont santral ki gen koli pou de vil pa dwe parèt ni peye
        // nan yon sèl ajans. Li bezwen separe pa administrasyon an avan.
        const linksResult = await db.from("packages").select("invoice_id, bon_remise_id")
          .eq("customer_code", centralCode).in("invoice_id", centralInvoiceIds);
        if (linksResult.error) throw linksResult.error;
        const linksByInvoice = new Map<string, Array<{ bon_remise_id: string | null }>>();
        for (const link of (linksResult.data ?? []) as Array<{ invoice_id: string | null; bon_remise_id: string | null }>) {
          const invoiceId = code(link.invoice_id);
          if (invoiceId) linksByInvoice.set(invoiceId, [...(linksByInvoice.get(invoiceId) ?? []), link]);
        }
        eligibleCentralInvoiceIds = new Set(centralInvoiceIds.filter((invoiceId) => {
          const links = linksByInvoice.get(invoiceId) ?? [];
          return links.length > 0 && links.every((link) => centralBonIds.includes(code(link.bon_remise_id)));
        }));
        if (eligibleCentralInvoiceIds.size) {
          const centralInvoicesResult = await db.from("invoices").select("id, invoice_number, customer_code, customer_name, package_count, grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, has_pdf, created_at, payment_status, payment_paid_usd, payment_paid_htg")
            .in("id", Array.from(eligibleCentralInvoiceIds)).eq("customer_code", centralCode).order("created_at", { ascending: false }).limit(1000);
          if (centralInvoicesResult.error) throw centralInvoicesResult.error;
          invoices = [...invoices, ...((centralInvoicesResult.data ?? []) as ZoneInvoice[])];
        }
      }
      // Koli ki poko gen fakti yo toujou vizib pou ajans destinasyon an;
      // apre faktirasyon, sèlman fakti ki rete nan menm zòn nan pase.
      parcels = [...parcels, ...centralParcels.filter((parcel) => !code(parcel.invoice_id) || eligibleCentralInvoiceIds.has(code(parcel.invoice_id)))];
      customerByCode.set(centralCode, { customer_code: centralCode, fullname: "Compte central STANDA", surname: null });
    }

    // Yon pri pa janm soti pou ajan an jis fakti a gen PDF li a (sa vle di li
    // te finalise pou kliyan an). Yon fakti ki toujou an preparasyon rete
    // envizib pou Rony, menm si li deja gen yon id nan baz la.
    const issuedInvoices = invoices.filter((invoice) => Boolean(invoice.has_pdf));
    const invoiceMap = new Map(issuedInvoices.map((invoice) => [invoice.id, invoice]));
    const issuedInvoiceIds = issuedInvoices.map((invoice) => code(invoice.id)).filter(Boolean);
    let paymentsByInvoice = new Map<string, ZonePayment[]>();
    if (issuedInvoiceIds.length) {
      const paymentColumns = "id, invoice_id, amount, currency, amount_usd, amount_htg, payment_method, payment_reference, recorded_by_role, created_at";
      // `settled_at` (clôture du rapport par l'administration) vient d'une
      // migration séparée : le portail reste utilisable avant son exécution.
      let paymentsResult = await db.from("invoice_payments").select(paymentColumns + ", settled_at")
        .in("invoice_id", issuedInvoiceIds).order("created_at", { ascending: true });
      if (missingSchemaColumn(paymentsResult.error, "settled_at")) {
        paymentsResult = await db.from("invoice_payments").select(paymentColumns)
          .in("invoice_id", issuedInvoiceIds).order("created_at", { ascending: true });
      }
      if (paymentsResult.error) throw paymentsResult.error;
      for (const payment of (paymentsResult.data ?? []) as ZonePayment[]) {
        const invoiceId = code(payment.invoice_id);
        paymentsByInvoice.set(invoiceId, [...(paymentsByInvoice.get(invoiceId) ?? []), payment]);
      }
    }
    // Balans lan kalkile sou TOUT fakti kliyan an ki deja emèt epi ki poko
    // peye nèt. Nou kenbe pi ansyen fakti a kòm sa Rony dwe regle an premye.
    const balanceByCustomer = new Map<string, CustomerBalance>();
    const oldestFirst = [...issuedInvoices].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    for (const invoice of oldestFirst) {
      const { remainingUsd, remainingHtg } = invoiceRemainingAmounts(invoice);
      if (!hasSignificantInvoiceBalance(invoice)) continue;
      const current = balanceByCustomer.get(code(invoice.customer_code));
      balanceByCustomer.set(code(invoice.customer_code), {
        usd: money((current?.usd ?? 0) + remainingUsd), htg: money((current?.htg ?? 0) + remainingHtg),
        invoiceId: current?.invoiceId || code(invoice.id), invoiceNumber: current?.invoiceNumber || code(invoice.invoice_number)
      });
    }
    let bons: Array<{
      id: string; bon_number: string; destination: string; package_count: number; created_at: string;
      pdf_path: string | null; received_at: string | null; received_by: string | null;
    }> = [];
    // La destination écrite sur le Bon est la seule référence de zone. Une
    // Conduce peut mélanger plusieurs villes; ses liens ne doivent jamais
    // faire apparaître un Bon Port-de-Paix dans l'espace de Gonaïves.
    let destinationBons = await db.from("bons_remise")
      .select("id, bon_number, destination, package_count, created_at, pdf_path, received_at, received_by")
      .ilike("destination", zoneName).order("created_at", { ascending: false });
    // Le site reste utilisable durant le très court délai entre le
    // déploiement et l'application de la migration Supabase (received_at).
    if (missingSchemaColumn(destinationBons.error, "received_at")) {
      destinationBons = await db.from("bons_remise")
        .select("id, bon_number, destination, package_count, created_at, pdf_path")
        .ilike("destination", zoneName).order("created_at", { ascending: false });
    }
    if (destinationBons.error && !String(destinationBons.error.message ?? "").includes("does not exist")) throw destinationBons.error;
    bons = (destinationBons.data ?? []) as typeof bons;

    // Réception colis par colis : pour chaque Bon encore ouvert, la liste exacte de
    // ses colis (liste blanche : ni téléphone, ni adresse, ni prix).
    const openBonIds = bons.filter((bon) => !bon.received_at).map((bon) => code(bon.id)).filter(Boolean);
    const bonParcelsById = new Map<string, Array<{ id: string; tracking_number: string; tracking_manual: string; customer_code: string; content: string; quantity: number; status: string }>>();
    if (openBonIds.length) {
      const bonParcelsResult = await db.from("packages")
        .select("id, bon_remise_id, tracking_number, tracking_manual, customer_code, content, quantity, status")
        .in("bon_remise_id", openBonIds).order("created_at", { ascending: true }).limit(5000);
      if (bonParcelsResult.error) throw bonParcelsResult.error;
      for (const row of (bonParcelsResult.data ?? []) as Array<{ id: string; bon_remise_id: string; tracking_number: string; tracking_manual: string | null; customer_code: string; content: string | null; quantity: number | null; status: string }>) {
        const key = code(row.bon_remise_id);
        bonParcelsById.set(key, [...(bonParcelsById.get(key) ?? []), {
          id: code(row.id), tracking_number: code(row.tracking_number), tracking_manual: code(row.tracking_manual),
          customer_code: code(row.customer_code), content: code(row.content), quantity: Number(row.quantity ?? 1) || 1, status: code(row.status)
        }]);
      }
    }
    // Un Bon ouvert qui n'a plus aucun colis à pointer (colis retirés du Bon, ou
    // tous déjà en agence) passe à l'historique : il ne reste pas « à pointer ».
    const AT_AGENCY = new Set(["Disponible", "Facturé", "Livré"]);
    const bonCards = bons.map((bon) => {
      const parcels = bonParcelsById.get(code(bon.id)) ?? [];
      const open = !code(bon.received_at);
      const nothingLeft = open && parcels.every((parcel) => AT_AGENCY.has(parcel.status));
      return {
        id: code(bon.id), bon_number: code(bon.bon_number), destination: code(bon.destination),
        package_count: Number(bon.package_count ?? 0), created_at: code(bon.created_at),
        has_pdf: Boolean(bon.pdf_path),
        received_at: nothingLeft ? code(bon.created_at) : code(bon.received_at),
        received_by: nothingLeft ? "" : code(bon.received_by),
        parcels: nothingLeft ? [] : parcels
      };
    });

    // Chaîne de transport de chaque colis : numéro + date de Conduce, numéro du
    // Bordereau et qui l'a pointé. Lecture seule, pour la fiche colis.
    const conduceIds = Array.from(new Set(parcels.map((parcel) => code(parcel.conduce_id)).filter(Boolean)));
    const conduceById = new Map<string, { number: string; date: string }>();
    for (let i = 0; i < conduceIds.length; i += 500) {
      const chunk = await db.from("conduces").select("id, conduce_number, conduce_date").in("id", conduceIds.slice(i, i + 500));
      if (chunk.error) break;
      for (const row of (chunk.data ?? []) as Array<{ id: string; conduce_number: string | null; conduce_date: string | null }>) {
        conduceById.set(code(row.id), { number: code(row.conduce_number), date: code(row.conduce_date) });
      }
    }
    const bonById = new Map<string, { number: string; received_at: string; received_by: string }>(
      bons.map((bon) => [code(bon.id), { number: code(bon.bon_number), received_at: code(bon.received_at), received_by: code(bon.received_by) }]));
    const otherBonIds = Array.from(new Set(parcels.map((parcel) => code(parcel.bon_remise_id)).filter((id) => id && !bonById.has(id))));
    for (let i = 0; i < otherBonIds.length; i += 500) {
      const chunk = await db.from("bons_remise").select("id, bon_number, received_at, received_by").in("id", otherBonIds.slice(i, i + 500));
      if (chunk.error) break;
      for (const row of (chunk.data ?? []) as Array<{ id: string; bon_number: string | null; received_at: string | null; received_by: string | null }>) {
        bonById.set(code(row.id), { number: code(row.bon_number), received_at: code(row.received_at), received_by: code(row.received_by) });
      }
    }

    const deliveryByInvoice = new Map<string, { total: number; delivered: number }>();
    for (const parcel of parcels) {
      const invoiceId = code(parcel.invoice_id);
      if (!invoiceId || !invoiceMap.has(invoiceId)) continue;
      const current = deliveryByInvoice.get(invoiceId) ?? { total: 0, delivered: 0 };
      current.total += 1;
      if (code(parcel.status) === "Livré") current.delivered += 1;
      deliveryByInvoice.set(invoiceId, current);
    }

    // Liste blanche stricte : ni adresse ni coûts internes ; le prix client du colis seulement une fois en agence.
    const PRICED_STATUSES = new Set(["Disponible", "Facturé", "Livré"]);
    // Colis Disponible resté sans prix : même calcul qu'au pointage (affichage seulement, rien n'est écrit).
    // Colis spécial : jamais de prix au poids (prix fixé par l'administrateur, sinon « en attente »).
    const isUnpriced = (parcel: Parcel) => code(parcel.status) === "Disponible" && !code(parcel.invoice_id) && !(Number(parcel.price_usd) > 0) && Number(parcel.weight) > 0 && !specialPackageInfo(parcel).isSpecial;
    const unpricedCodes = Array.from(new Set(parcels.filter(isUnpriced).map((parcel) => code(parcel.customer_code))));
    const [rateRow, zoneVilleRow, unpricedClients] = await Promise.all([
      db.from("exchange_rate").select("usd_rate").eq("id", 1).maybeSingle(),
      unpricedCodes.length
        ? db.from("villes").select("id, name, price_personal, price_business, tax_personal, tax_business, fixed_fee, active").eq("id", agent.pickup_ville_id).maybeSingle()
        : Promise.resolve({ data: null }),
      unpricedCodes.length
        ? db.from("clients").select("customer_code, account_type, vip_price_per_lb").in("customer_code", unpricedCodes)
        : Promise.resolve({ data: [] })
    ]);
    const usdRate = Number(rateRow.data?.usd_rate) || 0;
    const tarifByCode = new Map(((unpricedClients.data ?? []) as Array<{ customer_code: string; account_type: AccountType | null; vip_price_per_lb: number | null }>)
      .map((row) => [code(row.customer_code), row] as const));
    for (const parcel of parcels.filter(isUnpriced)) {
      const row = tarifByCode.get(code(parcel.customer_code));
      const accountType: AccountType = row?.account_type ?? "Personnel";
      const price = computePrice(Number(parcel.weight) || 0, accountType, villeForClient({ account_type: accountType, vip_price_per_lb: row?.vip_price_per_lb ?? null, ville: zoneVilleRow.data as Ville | null }));
      if (!price) continue;
      parcel.price_usd = price.price;
      parcel.price_htg = round2(price.price * usdRate);
    }

    // « À payer » par client : colis Disponible PAS encore facturés (un colis facturé
    // est déjà dans le solde, il ne compte jamais deux fois). Colis spécial : compté
    // dès que l'administrateur a fixé son prix ; sans prix, il reste hors du total.
    const readyTotals: Record<string, { usd: number; htg: number }> = {};
    for (const parcel of parcels) {
      if (code(parcel.status) !== "Disponible" || code(parcel.invoice_id)) continue;
      if (specialPackageInfo(parcel).isSpecial && specialPriceOf(parcel) === null) continue;
      const key = code(parcel.customer_code);
      const current = readyTotals[key] ?? { usd: 0, htg: 0 };
      readyTotals[key] = {
        usd: money(current.usd + (Number(parcel.price_usd) || 0) + (Number(parcel.tax_usd) || 0)),
        htg: money(current.htg + (Number(parcel.price_htg) || 0) + (Number(parcel.tax_htg) || 0))
      };
    }
    const packageCards = parcels.map((parcel) => {
      const invoice = parcel.invoice_id ? invoiceMap.get(parcel.invoice_id) : undefined;
      const customer = customerByCode.get(code(parcel.customer_code));
      const balance = balanceByCustomer.get(code(parcel.customer_code));
      const paymentStatus = invoice ? paymentStatusFromAmounts(invoice) : "Non facturé";
      // Nous ne transmettons jamais la ligne Excel complète à l'agent :
      // seulement le drapeau et la note ADIC. qui expliquent le traitement spécial.
      const special = specialPackageInfo(parcel);
      return {
        id: code(parcel.id), tracking_number: code(parcel.tracking_number), tracking_manual: code(parcel.tracking_manual),
        customer_code: code(parcel.customer_code), customer_name: customerName(customer), quantity: Number(parcel.quantity ?? 1) || 1,
        content: code(parcel.content), created_date: code(parcel.created_date), received_at: code(parcel.received_at), delivered_at: code(parcel.delivered_at),
        status: code(parcel.status), invoice_id: invoice?.id ?? "", invoice_number: invoice?.invoice_number ?? "",
        invoice_payment_status: paymentStatus, invoice_payment_details: invoice ? paymentDetails(paymentStatus, paymentsByInvoice.get(invoice.id) ?? []) : "", customer_balance_usd: balance?.usd ?? 0,
        customer_balance_htg: balance?.htg ?? 0, balance_invoice_id: balance?.invoiceId ?? "", balance_invoice_number: balance?.invoiceNumber ?? "",
        is_central_account: code(parcel.customer_code).toUpperCase() === centralCode,
        is_special: special.isSpecial, special_reason: special.reason,
        special_price_pending: special.isSpecial && !invoice && specialPriceOf(parcel) === null,
        weight: Number(parcel.weight ?? 0) || 0, created_at: code(parcel.created_at), status_dates: parcel.status_dates ?? null,
        // Prix visible dès que le colis est en agence (Disponible, Facturé, Livré)
        // ou dès que sa facture est émise.
        ...(invoice || PRICED_STATUSES.has(code(parcel.status))
          ? { price_usd: money(parcel.price_usd), tax_usd: money(parcel.tax_usd), price_htg: money(parcel.price_htg), tax_htg: money(parcel.tax_htg) }
          : { price_usd: 0, tax_usd: 0, price_htg: 0, tax_htg: 0 }),
        conduce_number: conduceById.get(code(parcel.conduce_id))?.number ?? "", conduce_date: conduceById.get(code(parcel.conduce_id))?.date ?? "",
        bon_number: bonById.get(code(parcel.bon_remise_id))?.number ?? "", bon_received_at: bonById.get(code(parcel.bon_remise_id))?.received_at ?? "",
        bon_received_by: bonById.get(code(parcel.bon_remise_id))?.received_by ?? ""
      };
    });
    const invoiceCards = issuedInvoices.map((invoice) => {
      const customerCode = code(invoice.customer_code);
      const balance = balanceByCustomer.get(customerCode);
      const amounts = invoicePayableAmounts(invoice);
      const delivery = deliveryByInvoice.get(code(invoice.id)) ?? { total: 0, delivered: 0 };
      const expectedPackageCount = Math.max(Number(invoice.package_count ?? 0), delivery.total);
      const deliveryStatus = expectedPackageCount > 0 && delivery.delivered >= expectedPackageCount ? "Livrée" : "À remettre";
      return {
      id: code(invoice.id), invoice_number: code(invoice.invoice_number), customer_code: customerCode,
      customer_name: customerCode.toUpperCase() === centralCode
        ? `${code((invoice as { customer_name?: string }).customer_name) || "Client"} (Compte central)`
        : customerName(customerByCode.get(customerCode)), customer_balance_usd: balance?.usd ?? 0, customer_balance_htg: balance?.htg ?? 0,
      package_count: Number(invoice.package_count ?? 0), grand_total_usd: amounts.grandTotalUsd, deposit_usd: amounts.depositUsd, amount_due_usd: amounts.payableUsd, amount_due_htg: amounts.payableHtg,
      amount_label: amounts.hasDeposit ? "Solde à payer selon la facture" : "Total de la facture", payment_status: paymentStatusFromAmounts(invoice), payment_details: paymentDetails(paymentStatusFromAmounts(invoice), paymentsByInvoice.get(invoice.id) ?? []), payment_paid_usd: money(invoice.payment_paid_usd),
      payment_paid_htg: money(invoice.payment_paid_htg),
      exchange_rate: Number(invoice.exchange_rate_used) > 0 ? Number(invoice.exchange_rate_used) : money(amounts.payableHtg / Math.max(amounts.payableUsd, 1)),
      payments: (paymentsByInvoice.get(invoice.id) ?? []).map((payment) => ({
        method: code(payment.payment_method) || "Espèces", amount: money(payment.amount), currency: code(payment.currency),
        created_at: code(payment.created_at), by: paymentSourceLabel(payment.recorded_by_role)
      })),
      delivery_status: deliveryStatus, delivered_packages_count: delivery.delivered, has_pdf: Boolean(invoice.has_pdf), created_at: code(invoice.created_at),
      is_central_account: customerCode.toUpperCase() === centralCode
    }; });

    // Rapò ajan an pa konte peman administratè a kòm lajan ajan an resevwa.
    // Li montre sèlman encaissements ki soti nan point de retrait sa a, pandan
    // lis soldes la rete kalkile sou tout fakti finalisées kliyan zòn nan.
    const agentPayments = Array.from(paymentsByInvoice.entries()).flatMap(([invoiceId, payments]) => {
      const invoice = invoiceMap.get(invoiceId);
      if (!invoice) return [];
      return payments
        // Les paiements déjà clôturés par l'administration sortent du rapport.
        // Zelle y figure (le point de retrait l'a enregistré) mais l'écran le
        // sépare de l'argent liquide à remettre.
        .filter((payment) => code(payment.recorded_by_role) === "agent_retrait" && !code(payment.settled_at))
        .map((payment) => ({
          id: code(payment.id), invoice_id: invoiceId, invoice_number: code(invoice.invoice_number),
          customer_code: code(invoice.customer_code), customer_name: customerName(customerByCode.get(code(invoice.customer_code))),
          amount: money(payment.amount), currency: code(payment.currency),
          amount_usd: money(payment.amount_usd), amount_htg: money(payment.amount_htg),
          payment_method: code(payment.payment_method), payment_reference: code(payment.payment_reference), created_at: code(payment.created_at)
        }));
    }).sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)));
    const customerBalances = Array.from(balanceByCustomer.entries()).map(([customerCode, balance]) => {
      const unpaidInvoices = issuedInvoices.filter((invoice) => code(invoice.customer_code) === customerCode && hasSignificantInvoiceBalance(invoice));
      return {
        customer_code: customerCode, customer_name: customerName(customerByCode.get(customerCode)),
        balance_usd: balance.usd, balance_htg: balance.htg,
        invoice_id: balance.invoiceId, invoice_number: balance.invoiceNumber,
        invoice_count: unpaidInvoices.length
      };
    }).sort((left, right) => right.balance_usd - left.balance_usd || left.customer_code.localeCompare(right.customer_code, "fr-CA"));

    // Fiches clients : seulement les clients de la zone qui ont au moins un colis ou une facture ici.
    const activeCodes = new Set([...packageCards.map((parcel) => parcel.customer_code), ...invoiceCards.map((invoice) => invoice.customer_code)]);
    const clientCards = customers.filter((customer) => activeCodes.has(customer.customer_code)).map((customer) => ({
      customer_code: customer.customer_code, name: customerName(customer),
      account_type: code(customer.account_type) || "Personnel", since: code(customer.created_at),
      pickup_location: code(customer.pickup_location), phone: code(customer.phone), whatsapp: code(customer.whatsapp),
      id_type: code(customer.id_type), id_number: code(customer.id_number)
    }));

    return NextResponse.json({ ok: true, agent: { id: agent.id, name: agentName(agent), username: agent.username }, zone: { name: zoneName },
      ready_totals: readyTotals, clients: clientCards, packages: packageCards, invoices: invoiceCards, bons: bonCards,
      report: { agent_payments: agentPayments, customer_balances: customerBalances } }, {
      headers: { "Cache-Control": "no-store, max-age=0" }
    });
  } catch (error) {
    console.error("[pickup-agent:get]", error);
    return NextResponse.json({ ok: false, reason: "Impossible de charger les opérations de votre zone." }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const rl = await rateLimit("pickup-agent:write:" + clientIp(req), 300, 60_000);
  if (!rl.ok) return tooMany(rl.retryAfter);
  try {
    const context = await contextFor(req);
    if (!context.ok) return context.response;
    const { db, agent, zoneName } = context;
    const centralCode = await centralAccountCode(db);
    const body = await req.json().catch(() => null);

    // Rapport PDF (fait dans l'app de l'agent) → archivé + envoyé à l'administration.
    if (body?.action === "send_report") {
      const config = getSupabaseAdminConfig();
      if (!config) return NextResponse.json({ ok: false, reason: "Service indisponible." }, { status: 503 });
      const agentName = [agent.prenom, agent.nom].filter(Boolean).join(" ").trim() || agent.username;
      const sent = await sendAgentReport(config, db, { agentName, zone: zoneName, pdfBase64: String(body.pdf ?? ""), summary: String(body.summary ?? "") });
      if (!sent.ok) return NextResponse.json({ ok: false, reason: sent.reason }, { status: 400 });
      return NextResponse.json(sent);
    }

    if (body?.action === "confirm_bon_remise") {
      const bonId = code(body.bon_remise_id);
      if (!uuid.test(bonId)) return NextResponse.json({ ok: false, reason: "Bordereau invalide." }, { status: 400 });

      // Rechèch estwat pa (id + destination = zòn ajan an) — menm si yon moun
      // ta forje yon id valid, li pa ka konfime yon Bon ki pa pou zòn li.
      const bonResult = await db.from("bons_remise")
        .select("id, bon_number, destination, received_at").eq("id", bonId).ilike("destination", zoneName).maybeSingle();
      if (bonResult.error) throw bonResult.error;
      const bon = bonResult.data as { id: string; bon_number: string; destination: string; received_at: string | null } | null;
      if (!bon) return NextResponse.json({ ok: false, reason: "Ce bordereau n'appartient pas à votre zone." }, { status: 403 });
      if (bon.received_at) return NextResponse.json({ ok: true, updated: 0, alreadyReady: 0, alreadyConfirmed: true });

      // Réception colis par colis : l'agent doit cocher chaque colis réellement reçu.
      // Plus aucune confirmation « tout le Bon » : sans sélection, rien n'est touché.
      const selectedIds = Array.from(new Set((Array.isArray(body.package_ids) ? body.package_ids : []).map((id: unknown) => code(id)).filter((id: string) => uuid.test(id))));
      if (!selectedIds.length) return NextResponse.json({ ok: false, reason: "Pointez les colis reçus." }, { status: 400 });

      const parcelsResult = await db.from("packages")
        .select("id, weight, customer_code, status, content, mcpack_data").eq("bon_remise_id", bonId);
      if (parcelsResult.error) throw parcelsResult.error;
      const allBonParcels = (parcelsResult.data ?? []) as Array<{ id: string; weight: number; customer_code: string; status: string; content: string | null; mcpack_data: Record<string, string> | null }>;
      const parcels = allBonParcels.filter((p) => selectedIds.includes(code(p.id)));
      if (parcels.length !== selectedIds.length) {
        return NextResponse.json({ ok: false, reason: "Un colis sélectionné n'appartient pas à ce bordereau. Actualisez l'écran." }, { status: 409 });
      }

      // SÈLMAN koli ki poko pi lwen (Disponible/Facturé/Livré) chanje. Yon
      // koli ki deja pi lwen nan sikil la pa dwe janm fè bak.
      const ADVANCED = ["Disponible", "Facturé", "Livré"];
      const targets = parcels.filter((p) => !ADVANCED.includes(code(p.status)));
      let updated = 0;
      const alreadyReady = parcels.length - targets.length;
      // Colis du Bon pas encore reçus après cette confirmation : le Bon reste ouvert.
      const remaining = allBonParcels.filter((p) => !selectedIds.includes(code(p.id)) && !ADVANCED.includes(code(p.status))).length;

      if (targets.length) {
        const [villeResult, rateResult, clientsResult] = await Promise.all([
          db.from("villes").select("id, name, price_personal, price_business, tax_personal, tax_business, fixed_fee, active")
            .eq("id", agent.pickup_ville_id).maybeSingle(),
          db.from("exchange_rate").select("usd_rate").eq("id", 1).maybeSingle(),
          db.from("clients").select("customer_code, account_type, vip_price_per_lb")
            .in("customer_code", Array.from(new Set(targets.map((p) => code(p.customer_code)))))
        ]);
        if (villeResult.error) throw villeResult.error;
        const ville = villeResult.data as Ville | null;
        const rate = Number(rateResult.data?.usd_rate) || 0;
        const accountByCode = new Map<string, AccountType>((clientsResult.data ?? [])
          .map((c: { customer_code: string; account_type: AccountType | null }) => [code(c.customer_code), c.account_type ?? "Personnel"] as const));
        const vipByCode = new Map<string, number | null>((clientsResult.data ?? [])
          .map((c: { customer_code: string; vip_price_per_lb?: number | null }) => [code(c.customer_code), c.vip_price_per_lb ?? null] as const));

        const updates = await Promise.all(targets.map(async (parcel) => {
          const accountType: AccountType = accountByCode.get(code(parcel.customer_code)) ?? "Personnel";
          const price = computePrice(Number(parcel.weight) || 0, accountType, villeForClient({ account_type: accountType, vip_price_per_lb: vipByCode.get(code(parcel.customer_code)), ville }));
          // Colis spécial : prix fixé par l'administrateur, jamais au poids.
          const priceUsd = tarifPriceFor(parcel, price?.price ?? 0);
          // total_usd/total_htg sont des colonnes calculées dans PostgreSQL.
          // Les écrire provoquait une erreur silencieuse et marquait le Bon
          // « reçu » alors que les colis n'étaient pas disponibles.
          const patch = {
            status: "Disponible",
            // La taxe posée par l'administrateur sur le colis est conservée.
            price_usd: priceUsd, price_htg: round2(priceUsd * rate)
          };
          const result = await db.from("packages").update(patch).eq("id", parcel.id).select("id");
          if (!result.error && (result.data ?? []).length) updated++;
          return { parcel, result };
        }));
        const failed = updates.find(({ result }) => result.error || !(result.data ?? []).length);
        if (failed) {
          // Ne jamais confirmer un Bon à moitié: tout colis déjà basculé est
          // remis à son statut d'origine, puis l'agent reçoit le vrai détail.
          const completed = updates.filter(({ result }) => !result.error && (result.data ?? []).length);
          await Promise.all(completed.map(({ parcel }) => db.from("packages")
            .update({ status: parcel.status }).eq("id", parcel.id)));
          throw new Error(`Le bordereau n’a pas été pointé : ${String(failed.result.error?.message ?? "un colis n’a pas été mis à jour")}`);
        }
      }

      // Le Bon n'est « reçu » que lorsque TOUS ses colis ont été cochés/reçus.
      if (remaining === 0) {
        const closed = await db.from("bons_remise").update({ received_at: new Date().toISOString(), received_by: agentName(agent) }).eq("id", bonId);
        if (closed.error) throw closed.error;
      }
      await writeAudit(db, req, agent, remaining === 0 ? "Bon de remise reçu" : "Bon de remise reçu partiellement",
        `${bon.bon_number} · ${updated} colis rendus disponibles${alreadyReady ? `, ${alreadyReady} déjà prêts` : ""}${remaining ? `, ${remaining} colis restent à recevoir` : ""} · ${zoneName}`, bon.bon_number, "");
      // Courriel + push « Disponible » : envoyés par la file d'attente des
      // notifications (trigger sur le statut du colis, /api/notify-dispatch).
      return NextResponse.json({ ok: true, updated, alreadyReady, remaining, bonClosed: remaining === 0 });
    }

    if (body?.action === "record_payment") {
      // Le client remet un montant total : il est réparti automatiquement sur
      // ses factures choisies (la plus ancienne d'abord). Ancien champ
      // `invoice_id` toujours accepté.
      const invoiceIds = readInvoiceIds(body, uuid);
      if (!invoiceIds) return NextResponse.json({ ok: false, reason: "Choisissez au moins une facture." }, { status: 400 });
      // Une ou plusieurs lignes (ex. gourdes en espèces + dollars par Zelle).
      const parsedLines = readPaymentLines(body);
      if (!parsedLines.ok) return NextResponse.json({ ok: false, reason: parsedLines.reason }, { status: 400 });
      const lines = parsedLines.lines;
      const invoiceResult = await db.from("invoices").select(PAYMENT_INVOICE_COLUMNS).in("id", invoiceIds);
      if (invoiceResult.error) throw invoiceResult.error;
      const invoices = (invoiceResult.data ?? []) as PaymentInvoice[];
      if (invoices.length !== invoiceIds.length) {
        return NextResponse.json({ ok: false, reason: "Facture introuvable. Actualisez l'écran." }, { status: 404 });
      }
      if (new Set(invoices.map((invoice) => code(invoice.customer_code))).size > 1) {
        return NextResponse.json({ ok: false, reason: "Un paiement ne peut couvrir que les factures d'un seul client." }, { status: 400 });
      }
      for (const invoice of invoices) {
        if (!(await invoiceBelongsToAgentZone(db, invoice.id, invoice.customer_code, agent.pickup_ville_id!, zoneName, centralCode))) {
          return NextResponse.json({ ok: false, reason: `La facture ${invoice.invoice_number} n'appartient pas à votre zone.` }, { status: 403 });
        }
        if (!invoice.has_pdf) {
          return NextResponse.json({ ok: false, reason: `La facture ${invoice.invoice_number} doit être générée pour le client avant tout encaissement.` }, { status: 409 });
        }
      }
      const plan = planPaymentLines(invoices, lines);
      if (!plan.ok) return NextResponse.json({ ok: false, reason: plan.reason }, { status: 409 });
      const committed = await commitPaymentAllocations(db, plan.allocations, {
        recorder: { staffId: agent.id, staffName: agentName(agent), role: "agent_retrait" }
      });
      if (!committed.ok) return NextResponse.json({ ok: false, reason: committed.reason }, { status: committed.conflict ? 409 : 500 });
      const numbers = Array.from(new Set(committed.payments.map((payment) => payment.invoice_number))).join(", ");
      await writeAudit(db, req, agent, "Paiement client reçu", `${numbers} · ${describePaymentLines(lines)} · ${zoneName}`, numbers, code(invoices[0].customer_code));
      const last = committed.payments[committed.payments.length - 1];
      return NextResponse.json({
        ok: true, currency: lines[0].currency, payments: committed.payments,
        payment_status: last?.payment_status ?? "",
        overpayment_amount: committed.payments.reduce((total, payment) => total + payment.overpayment_amount, 0)
      });
    }

    /*
     * REMISE AU COMPTOIR SANS ATTENDRE LA FACTURE (« Livrer » / « Facturer »).
     * Le client voit déjà le vrai prix de chaque colis dans son compte :
     * l'agent peut donc remettre les colis tout de suite. Les colis encore
     * sans facture sont facturés ici (même moteur et même PDF que
     * l'administration), l'argent reçu est enregistré, et ce qui reste dû
     * devient le solde du client. Un colis spécial sans prix reste bloqué.
     */
    if (body?.action === "counter_deliver") {
      const mode = code(body?.mode) === "facturer" ? "facturer" : "livrer";
      const rawIds: unknown[] = Array.isArray(body?.package_ids) ? body.package_ids as unknown[] : [];
      const packageIds = Array.from(new Set(rawIds.map((id) => code(id)).filter((id) => uuid.test(id))));
      if (!packageIds.length || packageIds.length !== rawIds.length || packageIds.length > 100) {
        return NextResponse.json({ ok: false, reason: "Sélection de colis invalide." }, { status: 400 });
      }
      const hasLines = Array.isArray(body?.lines) && body.lines.length > 0;
      const parsedLines = hasLines ? readPaymentLines(body) : { ok: true as const, lines: [] };
      if (!parsedLines.ok) return NextResponse.json({ ok: false, reason: parsedLines.reason }, { status: 400 });
      const lines = parsedLines.lines;

      const parcelsResult = await db.from("packages").select("*").in("id", packageIds);
      if (parcelsResult.error) throw parcelsResult.error;
      const selected = (parcelsResult.data ?? []) as Array<Parcel & { weight: number | null }>;
      if (selected.length !== packageIds.length) {
        return NextResponse.json({ ok: false, reason: "Un ou plusieurs colis ne sont plus disponibles. Actualisez la liste." }, { status: 409 });
      }
      const customerCode = code(selected[0]?.customer_code);
      if (!customerCode || selected.some((parcel) => code(parcel.customer_code) !== customerCode)) {
        return NextResponse.json({ ok: false, reason: "Une remise doit concerner un seul client." }, { status: 400 });
      }
      const isCentralAccount = customerCode.toUpperCase() === centralCode;
      const belongsToZone = isCentralAccount
        ? await centralPackagesBelongToZone(db, centralCode, packageIds, zoneName)
        : await customerBelongsToZone(db, customerCode, agent.pickup_ville_id!);
      if (!belongsToZone) {
        return NextResponse.json({ ok: false, reason: "Ces colis n'appartiennent pas à votre zone de retrait." }, { status: 403 });
      }
      if (selected.some((parcel) => parcel.archived || !["Disponible", "Facturé"].includes(code(parcel.status)))) {
        return NextResponse.json({ ok: false, reason: "Tous les colis sélectionnés doivent être au comptoir." }, { status: 409 });
      }
      const toInvoice = selected.filter((parcel) => !code(parcel.invoice_id));
      const pendingSpecial = toInvoice.filter((parcel) => specialPackageInfo(parcel).isSpecial && specialPriceOf(parcel) === null);
      if (pendingSpecial.length) {
        const refs = pendingSpecial.map((parcel) => code(parcel.tracking_manual || parcel.tracking_number)).slice(0, 3).join(", ");
        return NextResponse.json({ ok: false, reason: `Colis spécial sans prix (${refs}). Attendez que l'administration fixe son prix.` }, { status: 409 });
      }
      if (toInvoice.length && isCentralAccount) {
        return NextResponse.json({ ok: false, reason: "Les colis du compte central sont facturés par l'administration." }, { status: 409 });
      }

      // Factures déjà émises de ces colis : elles doivent exister et appartenir à la zone.
      const existingIds = Array.from(new Set(selected.map((parcel) => code(parcel.invoice_id)).filter(Boolean)));
      let existingInvoices: PaymentInvoice[] = [];
      if (existingIds.length) {
        const result = await db.from("invoices").select(PAYMENT_INVOICE_COLUMNS).in("id", existingIds);
        if (result.error) throw result.error;
        existingInvoices = (result.data ?? []) as PaymentInvoice[];
        if (existingInvoices.length !== existingIds.length || existingInvoices.some((invoice) => !invoice.has_pdf)) {
          return NextResponse.json({ ok: false, reason: "Une facture de ces colis n'est pas encore émise. Contactez l'administration." }, { status: 409 });
        }
        for (const invoice of existingInvoices) {
          if (!(await invoiceBelongsToAgentZone(db, invoice.id, invoice.customer_code, agent.pickup_ville_id!, zoneName, centralCode))) {
            return NextResponse.json({ ok: false, reason: `La facture ${invoice.invoice_number} n'appartient pas à votre zone.` }, { status: 403 });
          }
        }
      }

      // Facture automatique des colis encore sans facture (vrais prix, aucun frais ajouté).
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
      if (toInvoice.length) {
        const [clientResult, rateResult, settingsResult] = await Promise.all([
          db.from("clients").select("*, ville:villes(id,name,price_personal,price_business,tax_personal,tax_business,fixed_fee,active)").eq("customer_code", customerCode).maybeSingle(),
          db.from("exchange_rate").select("usd_rate").eq("id", 1).maybeSingle(),
          db.from("app_settings").select("key, value").in("key", ["small_parcel_min", "small_parcel_max", "small_parcel_price"]),
        ]);
        if (clientResult.error) throw clientResult.error;
        const clientRow = clientResult.data as (Client & { whatsapp_encrypted?: string | null }) | null;
        if (!clientRow) return NextResponse.json({ ok: false, reason: "Fiche client introuvable." }, { status: 404 });
        let whatsapp = code(clientRow.whatsapp);
        if (!whatsapp && clientRow.whatsapp_encrypted) { try { whatsapp = code(decryptPII(code(clientRow.whatsapp_encrypted))); } catch { whatsapp = ""; } }
        const client = { ...clientRow, whatsapp } as Client;
        const rate = Number(rateResult.data?.usd_rate) || 0;
        if (rate <= 0) return NextResponse.json({ ok: false, reason: "Taux du dollar introuvable. Contactez l'administration." }, { status: 409 });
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
        if (!comp.ok) return NextResponse.json({ ok: false, reason: "Facture impossible : " + comp.errors.join(" ") }, { status: 409 });
        try {
          const record = await insertInvoiceRecord(db, client, comp, rate, "addition");
          created = { id: record.inv.id, invoice_number: record.invoice_number };
          await issueInvoicePdfServer(db, assetOrigin(req), record.inv as Invoice, record.items as unknown as InvoiceItem[]);
        } catch (error) {
          await rollbackInvoice();
          const reason = error instanceof Error ? error.message : "Facture impossible.";
          return NextResponse.json({ ok: false, reason }, { status: 409 });
        }
        await writeAudit(db, req, agent, "Facture point de retrait", `${created.invoice_number} · ${comp.lines.length} colis · ${comp.totalUsd.toFixed(2)} USD · ${zoneName}`, created.invoice_number, customerCode);
      }

      // Argent reçu au comptoir : réparti sur les factures de ces colis (la plus ancienne d'abord).
      let payments: Awaited<ReturnType<typeof commitPaymentAllocations>> | null = null;
      if (lines.length) {
        const ids = [...existingIds, ...(created ? [created.id] : [])];
        const result = await db.from("invoices").select(PAYMENT_INVOICE_COLUMNS).in("id", ids).order("created_at", { ascending: true });
        if (result.error) { await rollbackInvoice(); throw result.error; }
        const plan = planPaymentLines((result.data ?? []) as PaymentInvoice[], lines);
        if (!plan.ok) { await rollbackInvoice(); return NextResponse.json({ ok: false, reason: plan.reason }, { status: 409 }); }
        payments = await commitPaymentAllocations(db, plan.allocations, {
          recorder: { staffId: agent.id, staffName: agentName(agent), role: "agent_retrait" }
        });
        if (!payments.ok) { await rollbackInvoice(); return NextResponse.json({ ok: false, reason: payments.reason }, { status: payments.conflict ? 409 : 500 }); }
        const numbers = Array.from(new Set(payments.payments.map((payment) => payment.invoice_number))).join(", ");
        await writeAudit(db, req, agent, "Paiement client reçu", `${numbers} · ${describePaymentLines(lines)} · ${zoneName}`, numbers, customerCode);
      }

      // Remise des colis : le reste éventuel devient le solde (rouge) du client.
      const deliveredAt = new Date().toISOString();
      const update = await markDelivered((patch) => db.from("packages").update(patch)
        .in("id", packageIds).in("status", ["Disponible", "Facturé"]).select("id"), deliveredAt, `${agentName(agent)} · Point de retrait`);
      if (update.error) throw update.error;
      const completedRetraits = await completePreparedRetraits(db, customerCode);
      const references = selected.map((parcel) => code(parcel.tracking_manual || parcel.tracking_number)).filter(Boolean).slice(0, 5).join(", ");
      await writeAudit(db, req, agent, mode === "facturer" ? "Remise avec facture" : "Remise au comptoir",
        `${(update.data ?? []).length} colis remis au point de retrait ${zoneName}${created ? ` · facture ${created.invoice_number}` : ""}${completedRetraits ? ` · ${completedRetraits} demande(s) clôturée(s)` : ""}`, references, customerCode);

      // Solde du client après l'opération (toutes ses factures émises).
      let balanceUsd = 0, balanceHtg = 0;
      if (!isCentralAccount) {
        const balances = await db.from("invoices")
          .select("grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, payment_paid_usd, payment_paid_htg")
          .eq("customer_code", customerCode).eq("has_pdf", true);
        for (const row of (balances.data ?? []) as ZoneInvoice[]) {
          if (!hasSignificantInvoiceBalance(row)) continue;
          const left = invoiceRemainingAmounts(row);
          balanceUsd += left.remainingUsd; balanceHtg += left.remainingHtg;
        }
      }
      const pushConfig = getSupabaseAdminConfig();
      if (pushConfig) {
        const copy = { title: "Colis remis", text: packageIds.length > 1 ? `${packageIds.length} colis vous ont été remis.` : "Votre colis vous a été remis." };
        await Promise.allSettled([
          sendPushToCustomer(pushConfig, customerCode, copy),
          sendFcmToCustomer(pushConfig, customerCode, copy)
        ]);
      }
      return NextResponse.json({
        ok: true, mode, delivered: (update.data ?? []).length, delivered_at: deliveredAt,
        invoice: created, payments: payments && payments.ok ? payments.payments : [],
        balance_usd: money(balanceUsd), balance_htg: money(balanceHtg)
      });
    }

    if (body?.action === "release_many") {
      const rawIds: unknown[] = Array.isArray(body?.package_ids) ? body.package_ids as unknown[] : [];
      const packageIds = Array.from(new Set(rawIds.map((id) => code(id)).filter((id) => uuid.test(id))));
      if (!packageIds.length || packageIds.length !== rawIds.length || packageIds.length > 100) {
        return NextResponse.json({ ok: false, reason: "Sélection de colis invalide." }, { status: 400 });
      }
      const parcelsResult = await db.from("packages")
        .select("id, tracking_number, tracking_manual, customer_code, status, invoice_id")
        .in("id", packageIds);
      const selected = (parcelsResult.data ?? []) as Array<{
        id: string; tracking_number: string | null; tracking_manual: string | null;
        customer_code: string; status: string; invoice_id: string | null;
      }>;
      if (parcelsResult.error) throw parcelsResult.error;
      if (selected.length !== packageIds.length) {
        return NextResponse.json({ ok: false, reason: "Un ou plusieurs colis ne sont plus disponibles. Actualisez la liste." }, { status: 409 });
      }
      const customerCode = code(selected[0]?.customer_code);
      if (!customerCode || selected.some((parcel) => code(parcel.customer_code) !== customerCode)) {
        return NextResponse.json({ ok: false, reason: "Un retrait doit concerner un seul client." }, { status: 400 });
      }
      const isCentralAccount = customerCode.toUpperCase() === centralCode;
      const belongsToZone = isCentralAccount
        ? await centralPackagesBelongToZone(db, centralCode, packageIds, zoneName)
        : await customerBelongsToZone(db, customerCode, agent.pickup_ville_id!);
      if (!belongsToZone) {
        return NextResponse.json({ ok: false, reason: "Ces colis n'appartiennent pas à votre zone de retrait." }, { status: 403 });
      }
      if (selected.some((parcel) => !["Disponible", "Facturé"].includes(code(parcel.status)) || !code(parcel.invoice_id))) {
        return NextResponse.json({ ok: false, reason: "Tous les colis sélectionnés doivent être facturés et au comptoir." }, { status: 409 });
      }
      const invoiceIds = Array.from(new Set(selected.map((parcel) => code(parcel.invoice_id)).filter(Boolean)));
      const invoicesResult = await db.from("invoices")
        .select("id, invoice_number, grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, has_pdf, payment_paid_usd, payment_paid_htg")
        .in("id", invoiceIds);
      if (invoicesResult.error) throw invoicesResult.error;
      const selectedInvoices = invoicesResult.data ?? [];
      if (selectedInvoices.length !== invoiceIds.length || selectedInvoices.some((invoice: any) => !invoice.has_pdf || hasSignificantInvoiceBalance(invoice))) {
        return NextResponse.json({ ok: false, reason: "Toutes les factures sélectionnées doivent être générées et entièrement payées avant le retrait." }, { status: 409 });
      }
      if (isCentralAccount) {
        const invoicesAreInZone = await Promise.all(invoiceIds.map((invoiceId) =>
          invoiceBelongsToAgentZone(db, invoiceId, customerCode, agent.pickup_ville_id!, zoneName, centralCode)));
        if (invoicesAreInZone.some((isInZone) => !isInZone)) {
          return NextResponse.json({ ok: false, reason: "Cette facture du compte central mélange plusieurs zones. Elle doit être séparée par l’administration avant le retrait." }, { status: 409 });
        }
      }
      const balances = isCentralAccount
        ? { data: [], error: null }
        : await db.from("invoices")
          .select("invoice_number, grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, payment_paid_usd, payment_paid_htg")
          .eq("customer_code", customerCode).eq("has_pdf", true).order("created_at", { ascending: true });
      if (balances.error) throw balances.error;
      const outstanding = (balances.data ?? []).filter((row: ZoneInvoice) => hasSignificantInvoiceBalance(row))
        .map((row: ZoneInvoice) => ({ number: code(row.invoice_number), remaining: invoiceRemainingAmounts(row).remainingUsd }));
      if (outstanding.length) {
        const total = money(outstanding.reduce((sum: number, row: { remaining: number }) => sum + row.remaining, 0));
        const refs = outstanding.map((row: { number: string }) => row.number).filter(Boolean).join(", ");
        return NextResponse.json({ ok: false, reason: `Client avec un solde de ${total.toFixed(2)} USD (${refs}). Réglez ce solde avant tout retrait.` }, { status: 409 });
      }
      const deliveredAt = new Date().toISOString();
      const update = await markDelivered((patch) => db.from("packages").update(patch)
        .in("id", packageIds).in("status", ["Disponible", "Facturé"]).select("id"), deliveredAt, `${agentName(agent)} · Point de retrait`);
      if (update.error) throw update.error;
      if ((update.data ?? []).length !== packageIds.length) {
        return NextResponse.json({ ok: false, reason: "Un colis vient déjà d'être traité. Actualisez la liste." }, { status: 409 });
      }
      const completedRetraits = await completePreparedRetraits(db, customerCode);
      const references = selected.map((parcel) => code(parcel.tracking_manual || parcel.tracking_number)).filter(Boolean).slice(0, 5).join(", ");
      await writeAudit(db, req, agent, "Remise groupée", `${packageIds.length} colis remis au point de retrait ${zoneName}${completedRetraits ? ` · ${completedRetraits} demande(s) clôturée(s)` : ""}`, references, customerCode);
      const pushConfig = getSupabaseAdminConfig();
      if (pushConfig) {
        // Anvwa a AVAN repons lan — sou Vercel, yon pwomès ki pa "await" ka
        // touye lè fonksyon an reponn, epi push la pa janm pati. De kanal
        // (Web Push + FCM app Android) an paralèl, youn pa dwe bloke lòt la.
        const copy = { title: "Colis remis", text: packageIds.length > 1 ? `${packageIds.length} colis vous ont été remis.` : "Votre colis vous a été remis." };
        await Promise.allSettled([
          sendPushToCustomer(pushConfig, customerCode, copy),
          sendFcmToCustomer(pushConfig, customerCode, copy)
        ]);
      }
      return NextResponse.json({ ok: true, package_ids: packageIds, delivered_at: deliveredAt });
    }

    if (body?.action === "release") {
      const packageId = code(body.package_id);
      if (!uuid.test(packageId)) return NextResponse.json({ ok: false, reason: "Demande de retrait invalide." }, { status: 400 });
      const parcelResult = await db.from("packages")
        .select("id, tracking_number, tracking_manual, customer_code, status, invoice_id")
        .eq("id", packageId).maybeSingle();
      const parcel = parcelResult.data as {
        id: string; tracking_number: string | null; tracking_manual: string | null;
        customer_code: string; status: string; invoice_id: string | null;
      } | null;
      if (!parcel || !["Disponible", "Facturé"].includes(parcel.status)) {
        return NextResponse.json({ ok: false, reason: "Ce colis n'est pas au comptoir." }, { status: 409 });
      }
      const isCentralAccount = code(parcel.customer_code).toUpperCase() === centralCode;
      const belongsToZone = isCentralAccount
        ? await centralPackagesBelongToZone(db, centralCode, [parcel.id], zoneName)
        : await customerBelongsToZone(db, parcel.customer_code, agent.pickup_ville_id!);
      if (!belongsToZone) {
        return NextResponse.json({ ok: false, reason: "Ce colis n'appartient pas à votre zone de retrait." }, { status: 403 });
      }
      if (!parcel.invoice_id) {
        return NextResponse.json({ ok: false, reason: "Ce colis doit être facturé avant le retrait." }, { status: 409 });
      }
      const invoiceResult = await db.from("invoices").select("invoice_number, grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, has_pdf, payment_paid_usd, payment_paid_htg")
        .eq("id", parcel.invoice_id).maybeSingle();
      if (!(await invoiceBelongsToAgentZone(db, parcel.invoice_id, parcel.customer_code, agent.pickup_ville_id!, zoneName, centralCode))) {
        return NextResponse.json({ ok: false, reason: "Cette facture n'appartient pas à votre zone de retrait." }, { status: 403 });
      }
      if (!invoiceResult.data?.has_pdf) {
        return NextResponse.json({ ok: false, reason: "La facture doit être générée pour le client avant tout retrait." }, { status: 409 });
      }
      if (hasSignificantInvoiceBalance(invoiceResult.data)) {
        return NextResponse.json({ ok: false, reason: "Enregistrez le paiement complet de la facture avant le retrait de ce colis." }, { status: 409 });
      }
      // Règle de caisse: un client doit aussi solder ses anciennes factures.
      // Sinon il pourrait payer uniquement le dernier colis et laisser une
      // dette antérieure, puis continuer les retraits sans contrôle.
      const balances = isCentralAccount
        ? { data: [], error: null }
        : await db.from("invoices")
          .select("invoice_number, grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, payment_paid_usd, payment_paid_htg")
          .eq("customer_code", parcel.customer_code).eq("has_pdf", true).order("created_at", { ascending: true });
      if (balances.error) throw balances.error;
      const outstanding = (balances.data ?? []).filter((row: ZoneInvoice) => hasSignificantInvoiceBalance(row)).map((row: ZoneInvoice) => ({
        number: code(row.invoice_number), remaining: invoiceRemainingAmounts(row).remainingUsd
      }));
      if (outstanding.length) {
        const total = money(outstanding.reduce((sum: number, row: { remaining: number }) => sum + row.remaining, 0));
        const refs = outstanding.map((row: { number: string }) => row.number).filter(Boolean).join(", ");
        return NextResponse.json({ ok: false, reason: `Client avec un solde de ${total.toFixed(2)} USD (${refs}). Réglez ce solde avant tout retrait.` }, { status: 409 });
      }
      const update = await markDelivered((patch) => db.from("packages").update(patch)
        .eq("id", packageId).in("status", ["Disponible", "Facturé"]).select("id").maybeSingle(), new Date().toISOString(), `${agentName(agent)} · Point de retrait`);
      if (update.error) throw update.error;
      if (!update.data) return NextResponse.json({ ok: false, reason: "Ce colis vient déjà d'être traité. Actualisez la liste." }, { status: 409 });
      const completedRetraits = await completePreparedRetraits(db, parcel.customer_code);
      const ref = code(parcel.tracking_manual || parcel.tracking_number);
      await writeAudit(db, req, agent, "Remise colis", `Colis remis au point de retrait ${zoneName}${completedRetraits ? ` · ${completedRetraits} demande(s) clôturée(s)` : ""}`, ref, parcel.customer_code);
      const pushConfig = getSupabaseAdminConfig();
      if (pushConfig) {
        const copy = { title: "Colis remis", text: "Votre colis vous a été remis." };
        await Promise.allSettled([
          sendPushToCustomer(pushConfig, parcel.customer_code, copy),
          sendFcmToCustomer(pushConfig, parcel.customer_code, copy)
        ]);
      }
      return NextResponse.json({ ok: true, package_id: packageId });
    }

    return NextResponse.json({ ok: false, reason: "Action inconnue." }, { status: 400 });
  } catch (error) {
    console.error("[pickup-agent:post]", error);
    return NextResponse.json({ ok: false, reason: "Impossible d'enregistrer l'opération pour le moment." }, { status: 500 });
  }
}
