import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdminConfig } from "@/lib/supabase-server";
import { clientIp, rateLimit, tooMany } from "@/lib/ratelimit";
import { dokasavCodesFrom } from "@/lib/invoice-brand";
import { normalizeMcCode } from "@/lib/utils";
import { decryptPII, encryptPII } from "@/lib/pii-crypto";
import { hasSignificantInvoiceBalance, invoiceRemainingAmounts } from "@/lib/invoice-payable";
import { specialPackageInfo, specialPriceOf } from "@/lib/special-package";
import {
  archiveParcel, markParcelSpecial, planInvoiceRevision, priceUnpricedParcels, readMoney, setParcelSpecialPrice, setParcelsTax, setVipPrice, updateParcel
} from "@/lib/dokasav-parcels-server";
import { isBannedUser } from "@/lib/auth-ban";
import { dokasavConduceDetail, dokasavConduceList, dokasavParcelInfo } from "@/lib/dokasav-info-server";
import { dokasavReport } from "@/lib/dokasav-report-server";
import { dokasavClaims, dokasavPendingClaims, setDokasavClaimStatus } from "@/lib/dokasav-claims-server";
import { isDokasavOwner, manageDokasavAccount, readDokasavSettings, saveDokasavBrand, saveDokasavNotify } from "@/lib/dokasav-settings-server";
import { resetReport } from "@/lib/report-reset-server";
import { manageDokasavVille, readDokasavRates, readDokasavVilles, saveDokasavRate } from "@/lib/dokasav-config-server";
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
const CLIENT_COLUMNS = "id, customer_code, fullname, surname, whatsapp, whatsapp_encrypted, phone, phone_encrypted, email, ville_id, city, account_type, vip_price_per_lb, pickup_location, created_at";
const PACKAGE_COLUMNS = "id, tracking_number, tracking_manual, customer_code, quantity, content, weight, status, price_usd, tax_usd, price_htg, tax_htg, invoice_id, archived, created_at, received_at, delivered_at, mcpack_data";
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
    email: code(row.email), ville_id: code(row.ville_id), ville_name: code(row.city) || (villes.get(code(row.ville_id)) ?? ""),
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
    if (url.searchParams.get("report") === "1") {
      return NextResponse.json({ ok: true, ...(await dokasavReport(db, list)), can_reset: await isDokasavOwner(db, code(partner.id)) });
    }
    // ── Réglages : coordonnées des factures, courriels aux clients, comptes ──
    if (url.searchParams.get("settings") === "1") {
      const [settings, rates, dkVilles] = await Promise.all([readDokasavSettings(db, partner.id), readDokasavRates(db), readDokasavVilles(db)]);
      return NextResponse.json({ ok: true, ...settings, rates, villes: dkVilles });
    }
    // ── Réclamations des clients Dokasav ──
    if (url.searchParams.get("claims") === "1") return NextResponse.json({ ok: true, claims: await dokasavClaims(db, list) });
    // ── Fiche complète d'un colis ──
    const parcelId = code(url.searchParams.get("parcel"));
    if (parcelId) {
      if (!UUID.test(parcelId)) return fail("Colis invalide.");
      const r = await dokasavParcelInfo(db, { id: parcelId, codes, normalize: normalizeMcCode });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    // ── Manifestes (conduces) : seuls les colis Dokasav y figurent ──
    if (url.searchParams.get("conduces") === "1") return NextResponse.json({ ok: true, ...(await dokasavConduceList(db, list)) });
    const conduceId = code(url.searchParams.get("conduce"));
    if (conduceId) {
      if (!UUID.test(conduceId)) return fail("Manifeste invalide.");
      const r = await dokasavConduceDetail(db, { id: conduceId, list });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    const villes = await villesMap(db);
    const wanted = normalizeMcCode(url.searchParams.get("client"));

    // ── Dossier d'un client ──
    if (wanted) {
      if (!codes.has(wanted)) return fail("Ce client ne fait pas partie des clients Dokasav.", 403);
      // Colis arrivés sans prix : tarif VIP du client au taux Dokasav, avant l'affichage.
      try { await priceUnpricedParcels(db, wanted); } catch (error) { console.error("[dokasav-portal:auto-price]", error); }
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
          created_at: p.created_at, delivered_at: p.delivered_at ?? null
        })),
        invoices: invoices.map(invoiceView),
        payments: payments.map((row) => ({
          id: code(row.id), invoice_number: numberById.get(code(row.invoice_id)) ?? "", amount: money(row.amount),
          currency: code(row.currency), method: code(row.payment_method), reference: code(row.payment_reference),
          received_by: code(row.received_by_name), created_at: row.created_at,
          // Annulable ici : reçu par Dokasav il y a moins de 24 h, pas clôturé, colis pas encore remis.
          cancellable: paymentUndoable(row, withDelivered.has(code(row.invoice_id)))
        })),
      });
    }

    // ── Vue d'ensemble : tous les clients Dokasav ──
    const [clients, packages, invoices] = list.length ? await Promise.all([
      fetchAll<Row>((a, b) => db.from("clients").select(CLIENT_COLUMNS).in("customer_code", list).order("id").range(a, b)),
      fetchAll<Row>((a, b) => db.from("packages").select("customer_code, status, content, archived, invoice_id, price_usd, tax_usd, mcpack_data").in("customer_code", list).neq("status", "Livré").order("id").range(a, b), 50_000),
      fetchAll<Row>((a, b) => db.from("invoices").select(INVOICE_COLUMNS).in("customer_code", list).eq("has_pdf", true).order("id").range(a, b), 20_000),
    ]) : [[], [], []];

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
    const recent = list.length ? await db.from("invoice_payments")
      .select("id, amount, currency, payment_method, created_at, invoices!inner(customer_code, invoice_number)")
      .in("invoices.customer_code", list).order("created_at", { ascending: false }).limit(8) : { data: [], error: null };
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
    // Pastille « Réclamations » : une erreur ici ne bloque pas l'écran.
    const pendingClaims = await dokasavPendingClaims(db, list).catch((error) => { console.error("[dokasav-portal:claims]", error); return 0; });
    return NextResponse.json({
      ok: true,
      me: { name: partnerName(partner), username: partner.username },
      recent_payments: recentPayments,
      pending_claims: pendingClaims,
      // Villes de retrait propres à Dokasav (Réglages) : les villes STANDA ne sont pas proposées.
      villes: (await readDokasavVilles(db)).map((v) => ({ id: v.id, name: v.name, pickup: v.pickup, active: v.active })),
      clients: rows,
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

    // ── Réclamations : statut et message au client ──
    if (action === "set_claim_status") {
      const r = await setDokasavClaimStatus(db, { id: body?.id, status: body?.status, note: body?.note, updatedAt: body?.updated_at, codes, by: `${partnerName(partner)} · Dokasav`, audit });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }

    // ── Remise à zéro du rapport Dokasav (compte principal seulement) ──
    // N'agit que sur le rapport de l'espace Dokasav, jamais sur ceux de STANDA.
    if (action === "reset_report") {
      if (!(await isDokasavOwner(db, code(partner.id)))) return fail("Seul le compte principal Dokasav peut remettre le rapport à zéro.", 403);
      // Coupure 5 s en arrière : un paiement en cours d'écriture va dans la période suivante.
      const cutoff = new Date(Date.now() - 5000).toISOString();
      const { period } = await dokasavReport(db, Array.from(codes), cutoff);
      const expected = typeof body?.expected_start === "string" ? body.expected_start : null;
      if ((expected ? Date.parse(expected) : null) !== (period.start ? Date.parse(period.start) : null)) return fail("Le rapport vient de changer. Actualisez la page.", 409);
      const totals = { payments: period.payments, cash_usd: period.cash_usd, cash_htg: period.cash_htg, received_usd: period.received_usd, delivered: period.delivered, balance_usd: period.balance_usd };
      const r = await resetReport(db, { scope: "dokasav", by: `${partnerName(partner)} · Dokasav`, start: period.start, cutoff, totals });
      if (!r.ok) return fail(r.reason, r.status);
      await audit("Rapport remis à zéro", `${totals.payments} paiement(s) · ${totals.cash_usd.toFixed(2)} USD · ${totals.cash_htg.toFixed(2)} HTG · ${totals.delivered} colis remis`, "", "");
      return NextResponse.json({ ok: true, reset: r.reset });
    }

    // ── Réglages Dokasav ──
    if (action === "save_brand") {
      const r = await saveDokasavBrand(db, { brand: body?.brand, audit });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    if (action === "save_notify") {
      const r = await saveDokasavNotify(db, { enabled: body?.enabled !== false, audit });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    if (action === "save_rate") {
      const r = await saveDokasavRate(db, { rate: body?.rate, audit });
      return r.ok ? NextResponse.json(r) : fail(r.reason, r.status);
    }
    if (["create_ville", "update_ville", "toggle_ville"].includes(action)) {
      const r = await manageDokasavVille(db, { body: body ?? {}, codes: Array.from(codes), audit });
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
      // Tous les clients Dokasav sont VIP (prix au livre propre à chacun).
      const accountType = "VIP";
      const dkVilleId = code(body?.dokasav_ville_id);
      if (dkVilleId && !UUID.test(dkVilleId)) return fail("Ville invalide.");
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

      // Ville de retrait choisie dans la liste Dokasav : nom + lieu de retrait sur la fiche, sans ville STANDA.
      // Sans choix : à la création, fiche sans ville ; à la modification, la ville actuelle reste.
      let place: { city: string; pickup_location: string; ville_id: null } | null = null;
      if (dkVilleId) {
        const ville = (await readDokasavVilles(db)).find((v) => v.id === dkVilleId);
        if (!ville) return fail("Ville introuvable. Actualisez l'écran.", 404);
        if (!ville.active) return fail("Cette ville est désactivée (Réglages › Villes Dokasav).", 409);
        place = { city: ville.name, pickup_location: ville.pickup, ville_id: null };
      }
      const row: Row = {
        fullname, surname: text(body?.surname, 120), whatsapp: text(body?.whatsapp, 40), phone: text(body?.phone, 40),
        email: email || null, ...(place ?? {}),
        account_type: accountType, vip_price_per_lb: accountType === "VIP" ? vipPrice : null,
      };
      // Miroir chiffré des numéros (même règle que l'inscription : actif seulement si la clé est définie).
      if (process.env.PII_ENCRYPTION_KEY?.trim()) {
        try { row.whatsapp_encrypted = encryptPII(row.whatsapp); row.phone_encrypted = encryptPII(row.phone); }
        catch (error) { console.error("[dokasav-portal] chiffrement PII désactivé :", error instanceof Error ? error.message : error); }
      }

      if (action === "create_client") {
        // Fiche d'abord, liste ensuite : un échec d'insertion ne laisse jamais le code dans la liste Dokasav.
        const inserted = await db.from("clients").insert({ city: "", pickup_location: "", ville_id: null, ...row, customer_code: customerCode }).select("id").single();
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
    if (action === "set_tax") {
      const ids = Array.isArray(body?.package_ids) ? body.package_ids.map(code) : [];
      if (!ids.length || ids.some((id: string) => !UUID.test(id))) return fail("Colis invalide.");
      const r = await setParcelsTax(db, { ids, tax: body?.tax_usd, ...scope });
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

    // ── Modifier une facture : l'ancienne est supprimée, une nouvelle est créée avec la liste corrigée ──
    if (action === "modify_invoice") {
      const id = code(body?.invoice_id);
      if (!UUID.test(id)) return fail("Facture invalide.");
      const found = await db.from("invoices").select("id, invoice_number, customer_code").eq("id", id).maybeSingle();
      if (found.error) throw found.error;
      if (!found.data) return fail("Facture introuvable. Actualisez l'écran.", 404);
      const customerCode = code(found.data.customer_code);
      const oldNumber = code(found.data.invoice_number);
      if (!codes.has(normalizeMcCode(customerCode))) return fail("Cette facture n'est pas à un client Dokasav.", 403);
      // 1) Tout est vérifié AVANT de supprimer quoi que ce soit.
      const plan = await planInvoiceRevision(db, { invoiceId: id, customerCode, lines: body?.lines, codes, normalize: normalizeMcCode });
      if (!plan.ok) return fail(plan.reason, plan.status);
      // 2) Suppression de l'ancienne facture (mêmes gardes que « Supprimer » : sans paiement, sans colis remis).
      const cancelled = await cancelDokasavInvoice(db, { id, ...scope });
      if (!cancelled.ok) return fail(cancelled.reason, cancelled.status);
      // Après la suppression, toute erreur est expliquée (deleted: true) : l'écran se recharge.
      const afterDelete = (reason: string) => NextResponse.json({
        ok: false, deleted: true,
        reason: `La facture ${oldNumber} est supprimée et ses colis sont au comptoir, mais la nouvelle facture n'a pas été créée : ${reason} Facturez-les depuis « Remettre ».`,
      }, { status: 409 });
      // 3) Corrections des colis, puis nouvelle facture (même moteur et même PDF).
      try {
        try { await plan.apply(); }
        catch (error) { console.error("[dokasav-portal:modify-apply]", error); return afterDelete("les corrections n'ont pas pu être enregistrées."); }
        const reread = await db.from("packages").select("*").in("id", plan.ids);
        if (reread.error) throw reread.error;
        const rows = (reread.data ?? []) as Row[];
        if (rows.length !== plan.ids.length || rows.some((p) => !isInvoiceable(p))) return afterDelete("un colis a changé entre-temps.");
        const invoiced = await invoiceCounterParcels(db, {
          customerCode, parcels: rows, assetOrigin: assetOrigin(req), auditLabel: "Facture Dokasav", place: "espace Dokasav", audit, dokasavPricing: true,
        });
        if (!invoiced.ok) return afterDelete(invoiced.reason.endsWith(".") ? invoiced.reason : `${invoiced.reason}.`);
        await audit("Facture modifiée", `${oldNumber} supprimée → ${invoiced.invoice.invoice_number} · ${rows.length} colis · espace Dokasav`, invoiced.invoice.invoice_number, customerCode);
        return NextResponse.json({ ok: true, invoice: invoiced.invoice, replaced: oldNumber });
      } catch (error) {
        console.error("[dokasav-portal:modify-invoice]", error);
        return afterDelete("erreur technique.");
      }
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
        customerCode, parcels: rows, assetOrigin: assetOrigin(req), auditLabel: "Facture Dokasav", place: "espace Dokasav", audit, dokasavPricing: true,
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
        audit, dokasavPricing: true,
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
