import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdminConfig } from "@/lib/supabase-server";
import { clientIp, rateLimit, tooMany } from "@/lib/ratelimit";
import { dokasavCodesFrom } from "@/lib/invoice-brand";
import { normalizeMcCode } from "@/lib/utils";
import { pickupLabel, pickupLocationForCity } from "@/lib/pickup-location";
import { decryptPII, encryptPII } from "@/lib/pii-crypto";
import { hasSignificantInvoiceBalance, invoiceRemainingAmounts } from "@/lib/invoice-payable";
import { specialPackageInfo, specialPriceOf } from "@/lib/special-package";
import {
  archiveParcel, markParcelSpecial, readMoney, setParcelSpecialPrice, setVipPrice, updateParcel
} from "@/lib/dokasav-parcels-server";
import { isBannedUser } from "@/lib/auth-ban";
import { dokasavReport } from "@/lib/dokasav-report-server";
import { DOKASAV_START_ISO, DOKASAV_START_LABEL, parcelInScope, scopedParcels } from "@/lib/dokasav-scope-server";
import { manageDokasavAccount, readDokasavSettings, saveDokasavBrand, saveDokasavNotify } from "@/lib/dokasav-settings-server";
import { cancelDokasavInvoice, cancelDokasavPayment, paymentUndoable } from "@/lib/dokasav-invoices-server";
import { assetOrigin, counterDeliver, invoiceCounterParcels, readPackageIds } from "@/lib/counter-deliver-server";
import {
  commitPaymentAllocations, describePaymentLines, PAYMENT_INVOICE_COLUMNS, planPaymentLines,
  readInvoiceIds, readPaymentLines, type PaymentInvoice
} from "@/lib/invoice-payment-server";

/**
 * ESPACE PARTENAIRE DOKASAV — seul point d'accès du compte « dokasav ».
 * ══════════════════════════════════════════════════════════════════════
 * Le rôle `dokasav` n'a AUCUN droit RLS : il ne lit rien depuis le
 * navigateur. Chaque lecture et chaque écriture passe ici, avec la clé
 * service, après deux vérifications :
 *   1. la session appartient à un compte staff de rôle « dokasav » ;
 *   2. le client concerné figure dans la liste Dokasav
 *      (app_settings.mcpack_ergens_codes : Dokasav + Blic Express).
 * Seul le CODE compte (jamais le nom, que ce compte peut modifier).
 * Un client créé ici est ajouté à la liste Dokasav ; un code qui appartient
 * déjà à un client STANDA est refusé.
 */
type Partner = { id: string; username: string; prenom: string; nom: string; role: string };
type Row = Record<string, any>;

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;
const MC_CODE = /^MC-\d{3,}$/;
const ACCOUNT_TYPES = new Set(["Personnel", "Business", "VIP"]);
const CLIENT_COLUMNS = "id, customer_code, fullname, surname, whatsapp, whatsapp_encrypted, phone, phone_encrypted, email, ville_id, account_type, vip_price_per_lb, pickup_location, created_at";
const PACKAGE_COLUMNS = "id, tracking_number, tracking_manual, customer_code, quantity, content, weight, status, price_usd, tax_usd, price_htg, tax_htg, invoice_id, archived, created_at, received_at, delivered_at, mcpack_data, conduce_id, conduce_linked_at";
const INVOICE_COLUMNS = "id, invoice_number, customer_code, customer_name, package_count, grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, has_pdf, created_at, payment_status, payment_paid_usd, payment_paid_htg";

const code = (value: unknown) => String(value ?? "").trim();
const money = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100;
const text = (value: unknown, max: number) => code(value).slice(0, max);
const fail = (reason: string, status = 400, duplicate = false) => NextResponse.json({ ok: false, reason, ...(duplicate ? { duplicate: true } : {}) }, { status });

function bearer(req: Request) {
  const value = req.headers.get("authorization") ?? "";
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}
const partnerName = (partner: Partner) => [partner.prenom, partner.nom].filter(Boolean).join(" ").trim() || partner.username;

async function contextFor(req: Request): Promise<{ ok: true; db: any; partner: Partner } | { ok: false; response: NextResponse }> {
  const config = getSupabaseAdminConfig();
  if (!config) return { ok: false, response: fail("Service indisponible.", 503) };
  const token = bearer(req);
  if (!token) return { ok: false, response: fail("Session requise.", 401) };
  // Clé service utilisée EXCLUSIVEMENT ici, côté serveur.
  const db: any = createClient(config.url, config.key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: auth } = await db.auth.getUser(token);
  if (!auth.user) return { ok: false, response: fail("Session invalide.", 401) };
  // Compte bloqué par le compte principal Dokasav : plus aucun accès, même avec une session ouverte.
  if (isBannedUser(auth.user)) return { ok: false, response: fail("Ce compte est bloqué.", 403) };
  const { data } = await db.from("staff").select("id, username, prenom, nom, role").eq("auth_user_id", auth.user.id).maybeSingle();
  const partner = data as Partner | null;
  if (!partner || partner.role !== "dokasav") return { ok: false, response: fail("Accès réservé au compte Dokasav.", 403) };
  return { ok: true, db, partner };
}

/** Liste Dokasav à jour (relue à chaque requête : l'administration peut la modifier). */
async function readErgensSetting(db: any): Promise<{ raw: string; codes: Set<string> }> {
  const { data, error } = await db.from("app_settings").select("value").eq("key", "mcpack_ergens_codes").maybeSingle();
  if (error) throw error;
  const raw = typeof data?.value === "string" ? data.value : data?.value == null ? "" : String(data.value);
  return { raw, codes: dokasavCodesFrom(raw) };
}

/** Ajoute un code à la liste Dokasav, sans toucher aux autres listes du réglage. */
async function addDokasavCode(db: any, customerCode: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { raw, codes } = await readErgensSetting(db);
    if (codes.has(customerCode)) return;
    let value: Record<string, unknown> = {};
    try { value = raw.trim() ? JSON.parse(raw) : {}; } catch { value = {}; }
    const dokasav = Array.isArray(value.dokasav) ? (value.dokasav as unknown[]).map(code).filter(Boolean) : [];
    const next = JSON.stringify({ ...value, dokasav: [...dokasav, customerCode], blic: Array.isArray(value.blic) ? value.blic : [] });
    // Écriture optimiste : si l'administration a modifié la liste entre-temps, on relit et on recommence.
    const write = raw
      ? await db.from("app_settings").update({ value: next }).eq("key", "mcpack_ergens_codes").eq("value", raw).select("key")
      : await db.from("app_settings").upsert({ key: "mcpack_ergens_codes", value: next }, { onConflict: "key" }).select("key");
    if (write.error) throw write.error;
    if ((write.data ?? []).length) return;
  }
  throw new Error("La liste des clients Dokasav vient de changer. Réessayez.");
}

function readPii(plain: unknown, encrypted: unknown) {
  const clear = code(plain);
  if (clear) return clear;
  try { return code(decryptPII(code(encrypted))); } catch { return ""; }
}

function publicClient(row: Row, villes: Map<string, string>) {
  return {
    id: code(row.id), customer_code: code(row.customer_code),
    fullname: code(row.fullname), surname: code(row.surname),
    whatsapp: readPii(row.whatsapp, row.whatsapp_encrypted), phone: readPii(row.phone, row.phone_encrypted),
    email: code(row.email), ville_id: code(row.ville_id), ville_name: villes.get(code(row.ville_id)) ?? "",
    account_type: code(row.account_type) || "Personnel", vip_price_per_lb: row.vip_price_per_lb ?? null,
    pickup_location: code(row.pickup_location), created_at: row.created_at ?? null
  };
}

function invoiceView(row: Row) {
  const left = invoiceRemainingAmounts(row as never);
  const open = Boolean(row.has_pdf) && hasSignificantInvoiceBalance(row as never);
  return {
    id: code(row.id), invoice_number: code(row.invoice_number), customer_code: code(row.customer_code),
    package_count: Number(row.package_count) || 0, total_usd: money(row.total_usd), total_htg: money(row.total_htg),
    has_pdf: Boolean(row.has_pdf), created_at: row.created_at, payment_status: code(row.payment_status) || "Non payé",
    remaining_usd: open ? money(left.remainingUsd) : 0, remaining_htg: open ? money(left.remainingHtg) : 0,
    paid: money(row.payment_paid_usd) > 0 || money(row.payment_paid_htg) > 0
  };
}

/** PostgREST plafonne à 1 000 lignes : lecture par pages. */
async function fetchAll<T>(build: (from: number, to: number) => any, cap = 20_000): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; offset < cap; offset += 1000) {
    const { data, error } = await build(offset, offset + 999);
    if (error) throw error;
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) break;
  }
  return out;
}

async function villesMap(db: any) {
  const { data, error } = await db.from("villes").select("id, name, active").order("name");
  if (error) throw error;
  const rows = (data ?? []) as Array<{ id: string; name: string; active: boolean | null }>;
  return { rows, byId: new Map(rows.map((v) => [code(v.id), code(v.name)])) };
}

async function writeAudit(db: any, req: Request, partner: Partner, action: string, details: string, packageRef = "", customerCode = "") {
  try {
    const { error } = await db.from("journal").insert({
      user_name: `${partnerName(partner)} · dokasav`, action, details,
      package_ref: packageRef.slice(0, 120), customer_code: customerCode.slice(0, 60),
      ip_address: clientIp(req), user_agent: (req.headers.get("user-agent") ?? "").slice(0, 400)
    });
    if (error) console.error("[dokasav-portal:audit]", error);
  } catch (error) { console.error("[dokasav-portal:audit]", error); }
}

/** Colis au comptoir, sans facture, dont le prix est connu. */
function isInvoiceable(parcel: Row) {
  if (code(parcel.status) !== "Disponible" || code(parcel.invoice_id) || parcel.archived) return false;
  return !(specialPackageInfo(parcel).isSpecial && specialPriceOf(parcel) === null);
}

export async function GET(req: Request) {
  const rl = await rateLimit("dokasav-portal:read:" + clientIp(req), 300, 60_000);
  if (!rl.ok) return tooMany(rl.retryAfter);
  try {
    const context = await contextFor(req);
    if (!context.ok) return context.response;
    const { db, partner } = context;
    const { codes } = await readErgensSetting(db);
    const list = Array.from(codes);
    const url = new URL(req.url);
    // ── Rapports : argent reçu, colis remis, journal de l'espace Dokasav ──
    if (url.searchParams.get("report") === "1") return NextResponse.json({ ok: true, ...(await dokasavReport(db, list)) });
    // ── Réglages : coordonnées des factures, courriels aux clients, comptes ──
    if (url.searchParams.get("settings") === "1") return NextResponse.json({ ok: true, ...(await readDokasavSettings(db, partner.id)) });
    const villes = await villesMap(db);
    const wanted = normalizeMcCode(url.searchParams.get("client"));

    // ── Dossier d'un client ──
    if (wanted) {
      if (!codes.has(wanted)) return fail("Ce client ne fait pas partie des clients Dokasav.", 403);
      const [clientResult, packages, invoices] = await Promise.all([
        db.from("clients").select(CLIENT_COLUMNS).eq("customer_code", wanted).maybeSingle(),
        fetchAll<Row>((a, b) => db.from("packages").select(PACKAGE_COLUMNS).eq("customer_code", wanted).order("created_at", { ascending: false }).order("id").range(a, b), 5000),
        fetchAll<Row>((a, b) => db.from("invoices").select(INVOICE_COLUMNS).eq("customer_code", wanted).order("created_at", { ascending: false }).range(a, b), 2000),
      ]);
      if (clientResult.error) throw clientResult.error;
      const invoiceIds = invoices.map((row) => code(row.id)).filter(Boolean);
      const payments = invoiceIds.length
        ? await fetchAll<Row>((a, b) => db.from("invoice_payments")
          .select("id, invoice_id, amount, currency, payment_method, payment_reference, received_by_name, recorded_by_role, settled_at, created_at")
          .in("invoice_id", invoiceIds).order("created_at", { ascending: false }).range(a, b), 5000)
        : [];
      const numberById = new Map(invoices.map((row) => [code(row.id), code(row.invoice_number)]));
      const withDelivered = new Set(packages.filter((p) => code(p.status) === "Livré").map((p) => code(p.invoice_id)).filter(Boolean));
      // Suivi Dokasav : colis des conduces depuis le début du suivi, et leurs factures / paiements.
      const scopedIds = new Set(packages.filter((p) => parcelInScope(p)).map((p) => code(p.id)));
      const scopedInvoices = new Set(packages.filter((p) => scopedIds.has(code(p.id))).map((p) => code(p.invoice_id)).filter(Boolean));
      return NextResponse.json({
        ok: true,
        client: clientResult.data ? publicClient(clientResult.data, villes.byId) : { customer_code: wanted, missing: true },
        packages: packages.map((p) => ({
          id: code(p.id), tracking: code(p.tracking_manual || p.tracking_number), content: code(p.content),
          weight: Number(p.weight) || 0, quantity: Number(p.quantity) || 1, status: code(p.status), archived: Boolean(p.archived),
          price_usd: money(p.price_usd), tax_usd: money(p.tax_usd), price_htg: money(p.price_htg), tax_htg: money(p.tax_htg), invoice_id: code(p.invoice_id) || null,
          invoice_number: numberById.get(code(p.invoice_id)) ?? "", invoiceable: isInvoiceable(p),
          special: specialPackageInfo(p).isSpecial, special_kind: specialPackageInfo(p).kind ?? "",
          special_pending: specialPackageInfo(p).isSpecial && specialPriceOf(p) === null,
          created_at: p.created_at, delivered_at: p.delivered_at ?? null, in_scope: scopedIds.has(code(p.id))
        })),
        invoices: invoices.map((row) => ({ ...invoiceView(row), in_scope: scopedInvoices.has(code(row.id)) })),
        start_label: DOKASAV_START_LABEL,
        payments: payments.map((row) => ({
          id: code(row.id), invoice_number: numberById.get(code(row.invoice_id)) ?? "", amount: money(row.amount),
          currency: code(row.currency), method: code(row.payment_method), reference: code(row.payment_reference),
          received_by: code(row.received_by_name), created_at: row.created_at,
          // Annulable ici : reçu par Dokasav il y a moins de 24 h, pas clôturé, colis pas encore remis.
          cancellable: paymentUndoable(row, withDelivered.has(code(row.invoice_id))),
          in_scope: scopedInvoices.has(code(row.invoice_id))
        })),
      });
    }

    // ── Vue d'ensemble : tous les clients Dokasav ──
    // Chiffres : seulement les colis suivis (conduces depuis le début du suivi) et leurs factures.
    const [clients, scoped] = list.length ? await Promise.all([
      fetchAll<Row>((a, b) => db.from("clients").select(CLIENT_COLUMNS).in("customer_code", list).order("id").range(a, b)),
      scopedParcels(db, list, "customer_code, status, content, archived, invoice_id, price_usd, tax_usd, mcpack_data, conduce_id, conduce_linked_at, created_at"),
    ]) : [[], []];
    const packages = scoped.filter((p) => code(p.status) !== "Livré");
    const scopedInvoiceIds = Array.from(new Set(scoped.map((p) => code(p.invoice_id)).filter(Boolean)));
    const invoices: Row[] = [];
    for (let i = 0; i < scopedInvoiceIds.length; i += 200) {
      const chunk = await db.from("invoices").select(INVOICE_COLUMNS).in("id", scopedInvoiceIds.slice(i, i + 200)).eq("has_pdf", true);
      if (chunk.error) throw chunk.error;
      invoices.push(...((chunk.data ?? []) as Row[]));
    }

    const stats = new Map<string, { transit: number; ready: number; unpriced: number; pending_invoice: number; invoiced: number; ready_usd: number; balance_usd: number; balance_htg: number }>();
    const statOf = (c: string) => {
      let s = stats.get(c);
      if (!s) { s = { transit: 0, ready: 0, unpriced: 0, pending_invoice: 0, invoiced: 0, ready_usd: 0, balance_usd: 0, balance_htg: 0 }; stats.set(c, s); }
      return s;
    };
    // Factures dont le PDF n'est pas encore prêt : leur solde n'est pas encore compté.
    const issued = new Set(invoices.map((inv) => code(inv.id)));
    for (const p of packages) {
      if (p.archived) continue;
      const s = statOf(code(p.customer_code));
      const status = code(p.status);
      if (status === "Disponible" && !code(p.invoice_id)) {
        s.ready++;
        const total = money(p.price_usd) + money(p.tax_usd);
        // Colis spécial sans prix, ou colis sans tarif : montant inconnu, à fixer avant facturation.
        if (!isInvoiceable(p) || total <= 0) s.unpriced++;
        else s.ready_usd += total;
      }
      else if (status === "Disponible" || status === "Facturé") { s.invoiced++; if (!issued.has(code(p.invoice_id))) s.pending_invoice++; }
      else s.transit++;
    }
    for (const inv of invoices) {
      if (!hasSignificantInvoiceBalance(inv as never)) continue;
      const left = invoiceRemainingAmounts(inv as never);
      const s = statOf(code(inv.customer_code));
      s.balance_usd += left.remainingUsd; s.balance_htg += left.remainingHtg;
    }
    const known = new Set(clients.map((row) => code(row.customer_code)));
    const rows = [
      ...clients.map((row) => publicClient(row, villes.byId)),
      // Code dans la liste Dokasav mais sans fiche client (ex. compte principal saisi à la main).
      ...list.filter((c) => !known.has(c)).map((c) => ({ customer_code: c, fullname: "", surname: "", missing: true })),
    ].map((row) => {
      const s = stats.get(row.customer_code) ?? { transit: 0, ready: 0, unpriced: 0, pending_invoice: 0, invoiced: 0, ready_usd: 0, balance_usd: 0, balance_htg: 0 };
      return { ...row, ...s, ready_usd: money(s.ready_usd), balance_usd: money(s.balance_usd), balance_htg: money(s.balance_htg) };
    });
    // Derniers paiements des clients Dokasav (accueil « Comptoir »).
    // Les plus récents d'abord, puis seulement ceux des factures suivies (aucune liste d'id dans l'URL).
    const scopedInvoiceSet = new Set(scopedInvoiceIds);
    const recentRaw = scopedInvoiceIds.length ? await db.from("invoice_payments")
      .select("id, invoice_id, amount, currency, payment_method, created_at, invoices!inner(customer_code, invoice_number)")
      .in("invoices.customer_code", list).gte("created_at", DOKASAV_START_ISO).order("created_at", { ascending: false }).limit(60) : { data: [], error: null };
    const recent = { error: recentRaw.error, data: ((recentRaw.data ?? []) as Row[]).filter((row) => scopedInvoiceSet.has(code(row.invoice_id))).slice(0, 8) };
    if (recent.error) console.error("[dokasav-portal:recent]", recent.error);
    const nameByCode = new Map(rows.map((row) => [row.customer_code, [row.fullname, row.surname].filter(Boolean).join(" ").trim()]));
    const recentPayments = ((recent.data ?? []) as Row[]).map((row) => {
      const invoice = (Array.isArray(row.invoices) ? row.invoices[0] : row.invoices) as Row | undefined;
      const customer = code(invoice?.customer_code);
      return {
        id: code(row.id), customer_code: customer, name: nameByCode.get(customer) || customer, invoice_number: code(invoice?.invoice_number),
        amount: money(row.amount), currency: code(row.currency), method: code(row.payment_method), created_at: row.created_at,
      };
    });
    return NextResponse.json({
      ok: true,
      me: { name: partnerName(partner), username: partner.username },
      recent_payments: recentPayments,
      villes: villes.rows.filter((v) => v.active !== false).map((v) => ({ id: code(v.id), name: code(v.name) })),
      clients: rows,
      start_label: DOKASAV_START_LABEL,
    });
  } catch (error) {
    console.error("[dokasav-portal:get]", error);
    return fail("Lecture impossible pour le moment.", 500);
  }
}

export async function POST(req: Request) {
  const rl = await rateLimit("dokasav-portal:write:" + clientIp(req), 120, 60_000);
  if (!rl.ok) return tooMany(rl.retryAfter);
  try {
    const context = await contextFor(req);
    if (!context.ok) return context.response;
    const { db, partner } = context;
    const body = await req.json().catch(() => null);
    const action = code(body?.action);
    const audit = (a: string, details: string, ref: string, customer: string) => writeAudit(db, req, partner, a, details, ref, customer);
    const { codes } = await readErgensSetting(db);

    // ── Réglages Dokasav ──
    if (action === "save_brand") {
      const r = await saveDokasavBrand(db, { brand: body?.brand, audit });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    if (action === "save_notify") {
      const r = await saveDokasavNotify(db, { enabled: body?.enabled !== false, audit });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    if (["create_account", "reset_account_password", "block_account"].includes(action)) {
      const r = await manageDokasavAccount(db, { meId: partner.id, body: body ?? {}, audit });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }

    // ── Création / modification d'une fiche client ──
    if (action === "create_client" || action === "update_client") {
      const customerCode = normalizeMcCode(body?.customer_code);
      if (!MC_CODE.test(customerCode)) return fail("Code client invalide (ex. MC-12345).");
      const fullname = text(body?.fullname, 120);
      if (!fullname) return fail("Le nom du client est obligatoire.");
      const accountType = code(body?.account_type) || "Personnel";
      if (!ACCOUNT_TYPES.has(accountType)) return fail("Type de compte invalide.");
      const villeId = code(body?.ville_id);
      if (villeId && !UUID.test(villeId)) return fail("Ville invalide.");
      const email = text(body?.email, 160);
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("Adresse e-mail invalide.");

      const existing = await db.from("clients").select("id, customer_code, account_type, vip_price_per_lb").eq("customer_code", customerCode).maybeSingle();
      if (existing.error) throw existing.error;
      // Compte VIP : Dokasav fixe lui-même le prix au livre de chacun de ses clients.
      let vipPrice: number | null = null;
      if (accountType === "VIP") {
        const typed = code(body?.vip_price_per_lb);
        vipPrice = typed ? readMoney(typed, 1000) : (Number(existing.data?.vip_price_per_lb) > 0 ? money(existing.data?.vip_price_per_lb) : null);
        if (typed && vipPrice === null) return fail("Prix par livre invalide (ex. 2,50).");
        if (!(Number(vipPrice) > 0)) return fail("Encodez le prix par livre de ce client (ex. 2,50).");
      }
      if (action === "create_client") {
        // Un code déjà connu de STANDA n'est jamais repris par Dokasav.
        if (existing.data && !codes.has(customerCode)) return fail("Ce code appartient déjà à un client STANDA. Contactez l'administration.", 409);
        if (existing.data) return fail("Ce client existe déjà dans votre liste.", 409);
        // Code sans fiche mais avec des colis / factures (client MCPACK pas encore activé, compte
        // central…) : il appartient à STANDA tant que l'administration ne l'a pas mis dans la liste.
        if (!codes.has(customerCode)) {
          const [parcels, bills] = await Promise.all([
            db.from("packages").select("id", { count: "exact", head: true }).eq("customer_code", customerCode),
            db.from("invoices").select("id", { count: "exact", head: true }).eq("customer_code", customerCode),
          ]);
          if (parcels.error) throw parcels.error;
          if (bills.error) throw bills.error;
          if ((parcels.count ?? 0) + (bills.count ?? 0) > 0) return fail("Ce code a déjà des colis chez STANDA. Demandez à l'administration de l'ajouter à la liste Dokasav.", 409);
        }
      } else {
        if (!codes.has(customerCode)) return fail("Ce client ne fait pas partie des clients Dokasav.", 403);
        if (!existing.data) return fail("Fiche client introuvable.", 404);
      }

      let pickupLocation = "";
      let cityName = "";
      if (villeId) {
        const [villeResult, agencies] = await Promise.all([
          db.from("villes").select("name").eq("id", villeId).maybeSingle(),
          db.from("agences").select("nom, ordre, adresse").eq("active", true),
        ]);
        if (villeResult.error) throw villeResult.error;
        cityName = code(villeResult.data?.name);
        if (!cityName) return fail("Ville introuvable.");
        const agency = pickupLocationForCity(cityName, (agencies.data ?? []) as Array<{ nom: string; ordre?: number | null; adresse?: string | null }>);
        if (agency) pickupLocation = pickupLabel(agency);
      }
      const row: Row = {
        fullname, surname: text(body?.surname, 120), whatsapp: text(body?.whatsapp, 40), phone: text(body?.phone, 40),
        email: email || null, ville_id: villeId || null, ...(cityName ? { city: cityName } : {}),
        ...(pickupLocation ? { pickup_location: pickupLocation } : {}),
        account_type: accountType, vip_price_per_lb: accountType === "VIP" ? vipPrice : null,
      };
      // Miroir chiffré des numéros (même règle que l'inscription : actif seulement si la clé est définie).
      if (process.env.PII_ENCRYPTION_KEY?.trim()) {
        try { row.whatsapp_encrypted = encryptPII(row.whatsapp); row.phone_encrypted = encryptPII(row.phone); }
        catch (error) { console.error("[dokasav-portal] chiffrement PII désactivé :", error instanceof Error ? error.message : error); }
      }

      if (action === "create_client") {
        // Fiche d'abord, liste ensuite : un échec d'insertion ne laisse jamais le code dans la liste Dokasav.
        const inserted = await db.from("clients").insert({ ...row, customer_code: customerCode, pickup_location: pickupLocation }).select("id").single();
        if (inserted.error) {
          if (String(inserted.error.code) === "23505") return fail("Ce code client existe déjà.", 409);
          throw inserted.error;
        }
        try { await addDokasavCode(db, customerCode); }
        catch (error) {
          await db.from("clients").delete().eq("id", inserted.data.id);
          throw error;
        }
        await audit("Client Dokasav créé", `${customerCode} · ${fullname}`, "", customerCode);
        return NextResponse.json({ ok: true, customer_code: customerCode });
      }
      const updated = await db.from("clients").update(row).eq("id", existing.data.id).select("id");
      if (updated.error) throw updated.error;
      const priceNote = vipPrice !== null && money(existing.data?.vip_price_per_lb) !== vipPrice ? ` · prix VIP ${vipPrice.toFixed(2)} USD/lb` : "";
      await audit("Fiche client Dokasav modifiée", `${customerCode} · ${fullname}${priceNote}`, "", customerCode);
      return NextResponse.json({ ok: true, customer_code: customerCode });
    }

    // ── Colis : corrections, colis spécial, archives, prix VIP. Le statut des colis reste à STANDA. ──
    const one = code(body?.package_id);
    const scope = { codes, normalize: normalizeMcCode, audit };
    if (action === "set_vip_price") {
      const customerCode = normalizeMcCode(body?.customer_code);
      if (!codes.has(customerCode)) return fail("Ce client ne fait pas partie des clients Dokasav.", 403);
      const r = await setVipPrice(db, { customerCode, price: body?.price_per_lb, reprice: body?.reprice === true, audit });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    if (["update_parcel", "set_special_price", "mark_special", "archive_parcel"].includes(action) && !UUID.test(one)) return fail("Colis invalide.");
    if (action === "update_parcel") {
      const r = await updateParcel(db, { id: one, body: body ?? {}, ...scope });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    if (action === "set_special_price") {
      const r = await setParcelSpecialPrice(db, { id: one, price: body?.price ?? null, ...scope });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    if (action === "mark_special") {
      const r = await markParcelSpecial(db, { id: one, kind: body?.kind, note: body?.note, ...scope });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    if (action === "archive_parcel") {
      const r = await archiveParcel(db, { id: one, archived: body?.archived !== false, by: `${partnerName(partner)} · Dokasav`, ...scope });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }

    // ── Corriger une erreur : annuler une facture (sans paiement) ou un paiement reçu par Dokasav ──
    if (action === "cancel_invoice" || action === "cancel_payment") {
      const id = code(action === "cancel_invoice" ? body?.invoice_id : body?.payment_id);
      if (!UUID.test(id)) return fail(action === "cancel_invoice" ? "Facture invalide." : "Paiement invalide.");
      const r = action === "cancel_invoice"
        ? await cancelDokasavInvoice(db, { id, ...scope })
        : await cancelDokasavPayment(db, { id, ...scope });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }

    // ── Facturer les colis disponibles d'un client (même moteur et même PDF que l'administration) ──
    if (action === "invoice_parcels") {
      const packageIds = readPackageIds(body);
      if (!packageIds) return fail("Sélection de colis invalide.");
      const parcels = await db.from("packages").select("*").in("id", packageIds);
      if (parcels.error) throw parcels.error;
      const rows = (parcels.data ?? []) as Row[];
      if (rows.length !== packageIds.length) return fail("Un colis n'est plus disponible. Actualisez la liste.", 409);
      const customerCode = code(rows[0]?.customer_code);
      if (!customerCode || rows.some((p) => code(p.customer_code) !== customerCode)) return fail("Une facture concerne un seul client.");
      if (!codes.has(normalizeMcCode(customerCode))) return fail("Ce client ne fait pas partie des clients Dokasav.", 403);
      if (rows.some((p) => !isInvoiceable(p))) return fail("Seuls les colis disponibles, sans facture et avec un prix peuvent être facturés.", 409);
      const invoiced = await invoiceCounterParcels(db, {
        customerCode, parcels: rows, assetOrigin: assetOrigin(req), auditLabel: "Facture Dokasav", place: "espace Dokasav", audit,
      });
      if (!invoiced.ok) return fail(invoiced.reason, invoiced.status);
      return NextResponse.json({ ok: true, invoice: invoiced.invoice });
    }

    // ── Encaissement sur une ou plusieurs factures d'un client ──
    if (action === "record_payment") {
      const invoiceIds = readInvoiceIds(body, UUID);
      if (!invoiceIds) return fail("Choisissez au moins une facture.");
      const parsed = readPaymentLines(body);
      if (!parsed.ok) return fail(parsed.reason);
      const result = await db.from("invoices").select(PAYMENT_INVOICE_COLUMNS).in("id", invoiceIds);
      if (result.error) throw result.error;
      const invoices = (result.data ?? []) as PaymentInvoice[];
      if (invoices.length !== invoiceIds.length) return fail("Facture introuvable. Actualisez l'écran.", 404);
      if (new Set(invoices.map((inv) => code(inv.customer_code))).size > 1) return fail("Un paiement ne couvre que les factures d'un seul client.");
      for (const invoice of invoices) {
        if (!codes.has(normalizeMcCode(invoice.customer_code))) return fail(`La facture ${invoice.invoice_number} n'est pas à un client Dokasav.`, 403);
        if (!invoice.has_pdf) return fail(`La facture ${invoice.invoice_number} n'a pas encore son PDF.`, 409);
      }
      const plan = planPaymentLines(invoices, parsed.lines);
      if (!plan.ok) return fail(plan.reason, 409);
      const committed = await commitPaymentAllocations(db, plan.allocations, {
        recorder: { staffId: partner.id, staffName: partnerName(partner), role: "dokasav" }, allowDuplicate: body?.allow_duplicate === true,
      });
      if (!committed.ok) return fail(committed.reason, committed.conflict ? 409 : 500, committed.duplicate === true);
      const numbers = Array.from(new Set(committed.payments.map((p) => p.invoice_number))).join(", ");
      await audit("Paiement client reçu", `${numbers} · ${describePaymentLines(parsed.lines)} · espace Dokasav`, numbers, code(invoices[0].customer_code));
      return NextResponse.json({ ok: true, payments: committed.payments });
    }

    // ── Remise des colis au client (facture automatique des colis sans facture) ──
    if (action === "counter_deliver") {
      const packageIds = readPackageIds(body);
      if (!packageIds) return fail("Sélection de colis invalide.");
      const hasLines = Array.isArray(body?.lines) && body.lines.length > 0;
      const parsed = hasLines ? readPaymentLines(body) : { ok: true as const, lines: [] };
      if (!parsed.ok) return fail(parsed.reason);
      const isDokasav = (customerCode: string) => codes.has(normalizeMcCode(customerCode));
      const result = await counterDeliver(db, {
        packageIds, mode: code(body?.mode) === "facturer" ? "facturer" : "livrer", lines: parsed.lines,
        recorder: { staffId: partner.id, staffName: partnerName(partner), role: "dokasav" }, allowDuplicate: body?.allow_duplicate === true,
        deliveredBy: `${partnerName(partner)} · Dokasav`, place: "espace Dokasav",
        assetOrigin: assetOrigin(req), centralCode: "",
        checkPackages: async (customerCode) => (isDokasav(customerCode) ? null : "Ces colis ne sont pas à un client Dokasav."),
        checkInvoice: async (invoice) => isDokasav(invoice.customer_code),
        audit,
      });
      if (!result.ok) return fail(result.reason, result.status, result.duplicate === true);
      return NextResponse.json(result);
    }

    return fail("Action inconnue.");
  } catch (error) {
    console.error("[dokasav-portal:post]", error);
    return fail(error instanceof Error && /liste des clients Dokasav/.test(error.message) ? error.message : "Opération impossible pour le moment.", 500);
  }
}
