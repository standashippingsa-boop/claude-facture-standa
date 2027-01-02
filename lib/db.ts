import { supabase } from "./supabase";
import { cleanTracking, isGuia, normalizeMcCode } from "./utils";
import { validateUpload, storagePath } from "./upload";
import {
  AccountType, Client, Conduce, DashboardStats, ImportLog, Invoice, InvoiceItem, InvoicePaymentStatus,
  BonRemiseRecord, McpackInvoice, McpackInvoiceConduce, Pkg, Ville
, Retrait, RetraitStatus, CONDUCE_ARRIVAL_STATUS, SCAN_ARRIVAL_STATUS, canAdvanceTo, shouldPromoteOnConduce
, Affiliate, AffiliateApplication, AffiliateCommission } from "./types";
import { McpackRow } from "./xlsx";
import { pickupLabel, pickupLocationForCity } from "./pickup-location";
import { specialPackageInfo, specialPriceOf, tarifPriceFor, withSpecialPrice, withManualSpecialPackageMetadata, withSpecialPackageMetadata, ManualSpecialPackageKind, SPECIAL_PACKAGE_FLAG, SPECIAL_PACKAGE_REASON, SPECIAL_PACKAGE_SOURCE } from "./special-package";
import { computePrice, computeLinePrice, DEFAULT_SMALL_PARCEL, DEFAULT_SMALL_PARCEL_PRICE, isSmallParcel, round2, SmallParcelConfig, SpecialArticle, parseSpecialArticles, DEFAULT_SPECIAL_ARTICLES, OrderFeeTier, parseOrderFeeTiers, serializeOrderFeeTiers, DEFAULT_ORDER_FEE_TIERS, villeForClient } from "./pricing";
import type { PdfPkgRow } from "./pdfimport";
import { ergensMatcher } from "./invoice-brand";
import { methodCurrencyError } from "./payment-allocation";
import { computeInvoice, invoiceLineContent, InvoiceComputation, verifyTotal } from "./invoice-engine";
import { insertInvoiceRecord } from "./invoice-record";
import { invoicePayableAmounts, parsePaymentAmount, paymentIsWithinRoundingMargin, paymentStatusFromAmounts } from "./invoice-payable";

const asNum = <T extends Record<string, any>>(r: T, keys: string[]): T => {
  keys.forEach((k) => (r[k as keyof T] = Number(r[k]) as any));
  return r;
};

// ================= CLIENTS =================
const CLIENT_SELECT = "*, ville:villes(id,name,price_personal,price_business,tax_personal,tax_business,fixed_fee,active)";

export async function getClients(): Promise<Client[]> {
  const { data, error } = await supabase.from("clients").select(CLIENT_SELECT)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return ((data ?? []) as Client[]).map((c) => ({ ...c, customer_code: c.customer_code ?? "" }));
}
export async function getClient(code: string): Promise<Client | null> {
  const { data } = await supabase.from("clients").select(CLIENT_SELECT)
    .eq("customer_code", code).maybeSingle();
  return data as Client | null;
}
/** Plizyè kliyan yon sèl kou pa kòd — pou File d'attente WhatsApp / bulk actions. */
export async function getClientsByCodes(codes: string[]): Promise<Client[]> {
  if (!codes.length) return [];
  const { data, error } = await supabase.from("clients").select(CLIENT_SELECT)
    .in("customer_code", codes);
  if (error) throw error;
  return (data ?? []) as Client[];
}
/** Map kòd kliyan -> { vil, tip kont } (pou tarification rapid) */
export interface ClientTarifInfo {
  ville: Ville | null;
  account_type: AccountType;
  phone: string;      // telefòn + WhatsApp (pou rechèch avanse)
  fullname: string;
  email: string;      // pou email otomatik yo (Reçu à Miami / Disponible)
}
export async function getClientTarifMap(): Promise<Map<string, ClientTarifInfo>> {
  const cs = await getClients();
  return new Map(cs.map((c) => [c.customer_code, {
    ville: villeForClient(c),
    account_type: c.account_type ?? "Personnel",
    phone: [c.phone, c.whatsapp].filter(Boolean).join(" "),
    fullname: [c.fullname, c.surname].filter(Boolean).join(" "),
    email: c.email ?? ""
  }]));
}
/** Admin louvri dosye yon kliyan ki soti nan enpòtasyon: retire ti boul wouj la. */
export async function markClientImportSeen(id: string): Promise<void> {
  const { error } = await supabase.from("clients").update({ import_new: false }).eq("id", id).eq("import_new", true);
  if (error) throw error;
}
/**
 * Ajoute un code à la liste des clients Dokasav (app_settings.mcpack_ergens_codes)
 * depuis l'administration. Écriture optimiste : si la liste change entre-temps
 * (le compte Dokasav crée aussi des clients), on relit et on recommence.
 */
export async function addDokasavClientCode(customerCode: string): Promise<void> {
  const wanted = normalizeMcCode(customerCode);
  if (!wanted) throw new Error("Code client invalide.");
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error } = await supabase.from("app_settings").select("value").eq("key", "mcpack_ergens_codes").maybeSingle();
    if (error) throw error;
    const raw = typeof data?.value === "string" ? data.value : "";
    let value: Record<string, unknown> = {};
    try { value = raw.trim() ? JSON.parse(raw) : {}; } catch { value = {}; }
    const list = Array.isArray(value.dokasav) ? (value.dokasav as unknown[]).map((c) => String(c ?? "").trim()).filter(Boolean) : [];
    if (list.some((c) => normalizeMcCode(c) === wanted)) return;
    const next = JSON.stringify({ ...value, dokasav: [...list, wanted], blic: Array.isArray(value.blic) ? value.blic : [] });
    const write = raw
      ? await supabase.from("app_settings").update({ value: next }).eq("key", "mcpack_ergens_codes").eq("value", raw).select("key")
      : await supabase.from("app_settings").upsert({ key: "mcpack_ergens_codes", value: next }, { onConflict: "key" }).select("key");
    if (write.error) throw write.error;
    if ((write.data ?? []).length) { await logAction("Client Dokasav ajouté", `${wanted} ajouté à la liste Dokasav`, "", wanted); return; }
  }
  throw new Error("La liste Dokasav vient de changer. Réessayez.");
}

/** Points de retrait actifs (agences), pour relier une ville à son lieu de récupération. */
export async function getActivePickupAgencies(): Promise<Array<{ nom: string; ordre?: number | null; adresse?: string | null }>> {
  const { data, error } = await supabase.from("agences").select("nom, ordre, adresse").eq("active", true);
  if (error) throw error;
  return (data ?? []) as Array<{ nom: string; ordre?: number | null; adresse?: string | null }>;
}

export async function upsertClient(c: Client): Promise<void> {
  // La ville choisie décide de l'agence : même règle que l'inscription en ligne.
  let pickupLocation = c.pickup_location.trim();
  let cityName: string | null = null;
  if (c.ville_id) {
    const [villeResult, agenciesResult] = await Promise.all([
      supabase.from("villes").select("name").eq("id", c.ville_id).maybeSingle(),
      supabase.from("agences").select("nom, ordre, adresse").eq("active", true)
    ]);
    const villeName = String((villeResult.data as { name?: string } | null)?.name ?? "").trim();
    if (villeName) {
      cityName = villeName;
      const agency = pickupLocationForCity(villeName, (agenciesResult.data ?? []) as Array<{ nom: string; ordre?: number | null; adresse?: string | null }>);
      if (agency) pickupLocation = pickupLabel(agency);
    }
  }
  const row = {
    customer_code: normalizeMcCode(c.customer_code),
    fullname: c.fullname.trim(),
    whatsapp: c.whatsapp.trim(),
    pickup_location: pickupLocation,
    ...(cityName ? { city: cityName } : {}),
    email: c.email?.trim() || null,
    ville_id: c.ville_id || null,
    account_type: c.account_type || "Personnel",
    // Pri VIP: sèlman pou kont VIP; lòt kont yo pa kenbe youn.
    vip_price_per_lb: c.account_type === "VIP" && Number(c.vip_price_per_lb) > 0 ? Math.round(Number(c.vip_price_per_lb) * 100) / 100 : null
  };
  const { error } = c.id
    ? await supabase.from("clients").update(row).eq("id", c.id)
    : await supabase.from("clients").insert(row);
  if (error) throw error;
}
export async function deleteClient(id: string): Promise<void> {
  const { error } = await supabase.from("clients").delete().eq("id", id);
  if (error) throw error;
}

/**
 * Supabase (PostgREST) pa janm voye plis pase 1000 liy nan yon sèl repons —
 * san avètisman. Depi bazdone a depase 1000 koli, tout lekti "tout liy yo"
 * te koupe an silans (grafik dashboard la pa t wè nouvo koli yo). Fonksyon
 * sa a li paj pa paj (1000 chak fwa) jiskaske tout liy yo rive.
 * `build` dwe retounen yon NOUVO rekèt ak yon lòd estab (ex: order("id")).
 */
async function fetchAllRows<T>(build: () => any, cap = 100000): Promise<T[]> {
  const pageSize = 1000;
  const out: T[] = [];
  for (let from = 0; from < cap; from += pageSize) {
    const { data, error } = await build().range(from, Math.min(from + pageSize, cap) - 1);
    if (error) throw error;
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < pageSize) break;
  }
  return out;
}

// ================= PACKAGES =================
export async function getPackages(status?: string, includeArchived = false, conduceId?: string): Promise<Pkg[]> {
  const data = await fetchAllRows<any>(() => {
    let q = supabase.from("packages").select("*").order("created_at", { ascending: false }).order("id", { ascending: true });
    if (status) q = q.eq("status", status);
    if (conduceId) q = q.eq("conduce_id", conduceId);   // Modil Conduces — menm motè, filtè sèlman
    return q;
  });
  const rows = (data ?? []).map((p) =>
    asNum(p, ["weight", "fob", "price_usd", "tax_usd", "total_usd", "price_htg", "tax_htg", "total_htg"])) as Pkg[];
  // Filtre nan JS -> pa kraze si migration 'archived' poko kouri (pwen #4)
  return includeArchived ? rows : rows.filter((p) => !p.archived);
}

/**
 * Koli ki poko nan okenn Conduce (ni livré, ni facturé, ni archivé).
 * Ti lis (sèlman koli k ap tann Miami) : sèvi pou alèt « la depi lontan ».
 */
export async function getPackagesSansConduce(): Promise<Pkg[]> {
  const data = await fetchAllRows<any>(() =>
    supabase.from("packages")
      .select("id, tracking_number, customer_code, customer_name, status, created_date, created_at, received_at, archived, conduce_id")
      .is("conduce_id", null)
      .not("status", "in", '("Livré","Facturé")')
      .order("created_at", { ascending: false })
      .order("id", { ascending: true })
  );
  return ((data ?? []) as Pkg[]).filter((p) => !p.archived);
}

// ============ PERFORMANCE — rechèch/pagination SÈVÈ (pou 1000-5000+ koli) ============
// getPackages() rete SAN TOUCHE (Historique ak lòt kote kontinye itilize l jan yo te ye).
// Fonksyon sa yo sèvi SÈLMAN pou lis Packages global la (paj ki gwosi ak volim lan).
export interface PackagesQueryFilters {
  search?: string;
  matchingClientCodes?: string[];        // customer_code ki matche non/telefòn/vil kliyan (kalkile kote kliyan)
  clientCodes?: string[];                // filtre egzak (eg. yon vil oswa yon kliyan)
  status?: string;
  source?: "" | "extension" | "caribe" | "facture";
  dateF?: string;
  invoiceState?: "invoiced" | "not_invoiced";
  verifiedState?: "verified" | "not_verified";
  specialState?: "special" | "regular";
  minWeight?: number;
  maxWeight?: number;
  includeArchived?: boolean;
  conduceId?: string;
}

/**
 * Rechèch ki sanble yon Tracking Number oswa yon Guía (WR…) : omwen 8 karaktè
 * alfanimerik ak 3 chif. Kòd kliyan (MC-12345) ak non pa konte.
 */
export function isTrackingSearch(raw?: string | null): boolean {
  const c = String(raw ?? "").replace(/[^A-Za-z0-9]/g, "");
  return c.length >= 8 && (c.match(/\d/g)?.length ?? 0) >= 3;
}

function applyPackagesFilters(q: any, f: PackagesQueryFilters) {
  // Yon koli facturé rete aktif: li dwe vizib jouk point de retrait la
  // konfime remise a. Se « Livré » sèlman ki antre nan historique.
  // Men lè admin nan tape yon tracking/Guía, koli a parèt kèlkeswa eta l
  // (livré, archivé) olye lis la rete vid.
  const byCode = isTrackingSearch(f.search);
  if (!byCode) q = q.neq("status", "Livré");
  if (!f.includeArchived && !byCode) q = q.eq("archived", false);
  if (f.conduceId) q = q.eq("conduce_id", f.conduceId);
  if (f.clientCodes?.length) q = q.in("customer_code", f.clientCodes);
  if (f.status) q = q.eq("status", f.status);
  if (f.source === "caribe") q = q.eq("src_caribe", true);
  else if (f.source === "facture") q = q.eq("src_facture", true);
  else if (f.source === "extension") q = q.eq("src_extension", true);
  if (f.dateF) q = q.ilike("created_date", `%${f.dateF}%`);
  if (f.invoiceState === "invoiced") q = q.not("invoice_id", "is", null);
  else if (f.invoiceState === "not_invoiced") q = q.is("invoice_id", null);
  if (f.verifiedState === "verified") q = q.eq("verified", true);
  else if (f.verifiedState === "not_verified") q = q.or("verified.is.null,verified.eq.false");
  // Nouvo import yo kenbe siy espesyal la nan JSON; ansyen Conduce yo te
  // genyen li nan deskripsyon an. Nou sipòte toude san kraze ansyen done yo.
  if (f.specialState === "special") q = q.or(`content.ilike.%COLIS SP%,mcpack_data->>${SPECIAL_PACKAGE_FLAG}.eq.true`);
  else if (f.specialState === "regular") {
    q = q.not("content", "ilike", "%COLIS SP%")
      .or(`mcpack_data->>${SPECIAL_PACKAGE_FLAG}.is.null,mcpack_data->>${SPECIAL_PACKAGE_FLAG}.neq.true`);
  }
  if (Number.isFinite(f.minWeight)) q = q.gte("weight", Number(f.minWeight));
  if (Number.isFinite(f.maxWeight)) q = q.lte("weight", Number(f.maxWeight));
  const s = (f.search ?? "").replace(/[(),]/g, "").trim();
  if (s) {
    const parts = [
      `tracking_number.ilike.%${s}%`, `tracking_manual.ilike.%${s}%`,
      `customer_code.ilike.%${s}%`, `customer_name.ilike.%${s}%`,
    ];
    if (f.matchingClientCodes?.length) parts.push(`customer_code.in.(${f.matchingClientCodes.join(",")})`);
    q = q.or(parts.join(","));
  }
  return q;
}

/** Yon paj koli filtre nan bazdone a (pa nan navigatè a) — rapid kèlkeswa volim done a. */
export async function getPackagesPage(
  filters: PackagesQueryFilters, page: number, perPage: number
): Promise<{ rows: Pkg[]; total: number }> {
  let q = supabase.from("packages").select("*", { count: "exact" });
  q = applyPackagesFilters(q, filters);
  q = q.order("created_at", { ascending: false }).range((page - 1) * perPage, page * perPage - 1);
  const { data, error, count } = await q;
  if (error) throw error;
  const rows = (data ?? []).map((p) =>
    asNum(p, ["weight", "fob", "price_usd", "tax_usd", "total_usd", "price_htg", "tax_htg", "total_htg"])) as Pkg[];
  return { rows, total: count ?? rows.length };
}

/** Nombre de colis par statut (non archivés), pour les compteurs en haut de Packages — comme MCPACK. */
export async function getPackageStatusCounts(statuses: string[], includeArchived = false): Promise<Record<string, number>> {
  const entries = await Promise.all(statuses.map(async (s) => {
    let q = supabase.from("packages").select("id", { count: "exact", head: true }).eq("status", s);
    if (!includeArchived) q = q.eq("archived", false);
    const { count, error } = await q;
    return [s, error ? 0 : count ?? 0] as const;
  }));
  return Object.fromEntries(entries);
}

/** Chaje TOUT koli ki matche filtè yo (sou demand — pou seleksyon global/bulk sou anpil paj). */
export async function getAllPackagesMatching(filters: PackagesQueryFilters, cap = 3000): Promise<Pkg[]> {
  const data = await fetchAllRows<any>(() => applyPackagesFilters(supabase.from("packages").select("*"), filters)
    .order("created_at", { ascending: false }).order("id", { ascending: true }), cap);
  return (data ?? []).map((p) =>
    asNum(p, ["weight", "fob", "price_usd", "tax_usd", "total_usd", "price_htg", "tax_htg", "total_htg"])) as Pkg[];
}

/**
 * Relije koli seleksyone yo FRE depi bazdone a (validasyon seleksyon global).
 * Itilize pa aksyon an gwoup: nou pa fè konfyans ak sa ki nan ekran an —
 * nou verifye koli a egziste toujou epi nou pran vrè eta li.
 */
export async function getPackagesByIds(ids: string[]): Promise<Pkg[]> {
  if (!ids.length) return [];
  const out: Pkg[] = [];
  // Pa chaje twòp ID nan yon sèl rekèt (limit URL)
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { data, error } = await supabase.from("packages").select("*").in("id", chunk);
    if (error) throw error;
    out.push(...(data ?? []).map((p) =>
      asNum(p, ["weight", "fob", "price_usd", "tax_usd", "total_usd", "price_htg", "tax_htg", "total_htg"])) as Pkg[]);
  }
  return out;
}

/**
 * Relije koli yo FRE depi Tracking ID (Guía) yo — sèvi pou demann retrait yo:
 * `retrait_items` sonje tracking la, pa yon lyen sou koli a. Nou pa fè konfyans
 * ak snapshot la: nou pran vrè eta koli a nan bazdone a kounye a.
 */
export async function getPackagesByTrackings(trackings: string[]): Promise<Pkg[]> {
  const clean = Array.from(new Set(trackings.map((t) => String(t ?? "").trim()).filter(Boolean)));
  if (!clean.length) return [];
  const out: Pkg[] = [];
  for (let i = 0; i < clean.length; i += 200) {
    const chunk = clean.slice(i, i + 200);
    const { data, error } = await supabase.from("packages").select("*").in("tracking_number", chunk);
    if (error) throw error;
    out.push(...(data ?? []).map((p) =>
      asNum(p, ["weight", "fob", "price_usd", "tax_usd", "total_usd", "price_htg", "tax_htg", "total_htg"])) as Pkg[]);
  }
  return out;
}

// ============ MODIL CONDUCES (Faz 1 — fondasyon) ============
// Single Source of Truth: AUCUN duplication Package. Yon Conduce se yon gwoup +
// yon filtè sou packages.conduce_id. Tablo/aksyon yo se MENM Packages engine a.

export async function getConduces(): Promise<Conduce[]> {
  const { data, error } = await supabase.from("conduces").select("*").order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []) as Conduce[];
}

/**
 * Chèche YON conduce dirèkteman pa ID li. Pi solid pase chaje tout lis la epi
 * filtre: si gen yon pwoblèm (rezo, dwa aksè), nou remonte VRE erè a olye di
 * "introuvable" — konsa nou konnen sa k pase vre.
 */
export async function getConduceById(id: string): Promise<Conduce | null> {
  const clean = String(id ?? "").trim();
  if (!clean) return null;
  const { data, error } = await supabase.from("conduces").select("*").eq("id", clean).maybeSingle();
  if (error) throw error;
  return (data as Conduce) ?? null;
}

export async function getConduceByNumber(num: string): Promise<Conduce | null> {
  const { data } = await supabase.from("conduces").select("*").eq("conduce_number", num.trim()).maybeSingle();
  return (data as Conduce) ?? null;
}

/** Kreye yon Conduce si li pa egziste, oswa retounen sa ki egziste a (jamè doublon). */
export async function ensureConduce(
  num: string, office = "", who = "", conduceDate?: string
): Promise<Conduce> {
  const existing = await getConduceByNumber(num);
  if (existing) return existing;
  const importedAt = new Date().toISOString();
  const { data, error } = await supabase.from("conduces").insert({
    conduce_number: num.trim(), office, imported_by: who, imported_at: importedAt,
    // Yon dat klè fè Conduce a antre egzakteman nan katab jounen admin lan chwazi a.
    ...(conduceDate ? { conduce_date: conduceDate } : {})
  }).select("*").single();
  if (error) throw error;
  await logAction("Création Conduce", `Conduce ${num} créée`, "", "");
  return data as Conduce;
}

/**
 * Kreye plizyè Conduce "an atant" yon sèl kou (etap 1 workflow la — pa mande kontni).
 * Yo rete vid jiskaske Extension Chrome ranpli yo via /api/ingest-conduce (etap 2).
 * JANM doublon — reyitilize ensureConduce pou chak nimewo.
 */
export async function createPendingConduces(
  numbers: string[], who = "", options: { conduceDate?: string } = {}
): Promise<{ number: string; id: string; alreadyExisted: boolean }[]> {
  const out: { number: string; id: string; alreadyExisted: boolean }[] = [];
  for (const raw of numbers) {
    const num = raw.trim();
    if (!num) continue;
    const before = await getConduceByNumber(num);
    const c = await ensureConduce(num, "", who, options.conduceDate);
    out.push({ number: c.conduce_number, id: c.id, alreadyExisted: !!before });
  }
  return out;
}

/**
 * KONT SANTRAL BIZNIS — kod kliyan (ex: MC-36191) ki sèvi pou tout kliyan
 * biznis ki POKO gen pwòp kont yo. Kont sa a:
 *   • parèt nan NENPÒT Bon de Remise, san blokaj (li pa mare ak yon sèl vil),
 *   • pran tarif VIL DESTINASYON an lè w ap fakti (Gonaïves, Port-de-Paix…).
 * Anrejistre nan `app_settings` (kle: central_account_code). Zewo SQL.
 */
export async function getCentralAccountCode(): Promise<string> {
  const s = await getSettings();
  return String(s.central_account_code ?? "").trim();
}
export async function setCentralAccountCode(code: string): Promise<void> {
  await setSetting("central_account_code", code.trim().toUpperCase());
}

/** Tout koli ki nan yon oswa plizyè Conduce (pou Bon de Remise). */
export async function getPackagesByConduceIds(conduceIds: string[]): Promise<Pkg[]> {
  const ids = Array.from(new Set(conduceIds.filter(Boolean)));
  if (!ids.length) return [];
  const out: Pkg[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    // Page par page : Supabase plafonne chaque lecture à 1000 lignes, et 50 Conduces dépassent souvent ce nombre.
    const data = await fetchAllRows<any>(() =>
      supabase.from("packages").select("*").in("conduce_id", chunk).order("id", { ascending: true }));
    out.push(...data.filter((p) => !p.archived).map((p) =>
      asNum(p, ["weight", "fob", "price_usd", "tax_usd", "total_usd", "price_htg", "tax_htg", "total_htg"])) as Pkg[]);
  }
  return out;
}

/** Rezilta aksyon "Rendre disponible" sou tout Conduces yon menm classeur. */
export interface ConduceAvailabilityResult {
  cityName: string;
  available: number;
  priced: number;
  alreadyAvailable: number;
  skippedLocked: number;
  customersInCity: number;
}

/**
 * Rann colis yon jounen disponib nan YON vil presi.
 *
 * Yon classeur ka genyen colis pou plizyè vil. Nou pa janm chanje vil kliyan
 * an isit la: nou pran sèlman kliyan ki DEJA asosye ak vil admin an chwazi a.
 * Konsa ajan point de retrait la resevwa egzakteman menm colis yo, e tarif ki
 * sove sou colis la sèvi ak menm vil la nan Admin, Employé ak kont kliyan an.
 */
export async function makeConducesAvailableForVille(
  conduceIds: string[], villeId: string, who = ""
): Promise<ConduceAvailabilityResult> {
  const ids = Array.from(new Set(conduceIds.filter(Boolean)));
  const zoneId = String(villeId ?? "").trim();
  if (!ids.length) throw new Error("Aucune Conduce dans ce classeur.");
  if (!zoneId) throw new Error("Choisissez une ville.");

  const [{ data: ville, error: villeError }, { data: clientRows, error: clientError }, rate] = await Promise.all([
    supabase.from("villes").select("id,name,price_personal,price_business,tax_personal,tax_business,fixed_fee,active").eq("id", zoneId).maybeSingle(),
    supabase.from("clients").select("customer_code,account_type,vip_price_per_lb").eq("ville_id", zoneId).neq("customer_code", ""),
    getUsdRate(),
  ]);
  if (villeError) throw villeError;
  if (clientError) throw clientError;
  if (!ville || !ville.active) throw new Error("Cette ville est introuvable ou désactivée dans Paramètres.");

  const accountByCode = new Map<string, AccountType>();
  const vipByCode = new Map<string, number | null>();
  for (const client of (clientRows ?? []) as Array<{ customer_code?: string; account_type?: AccountType; vip_price_per_lb?: number | null }>) {
    const code = String(client.customer_code ?? "").trim();
    if (code) { accountByCode.set(code, client.account_type ?? "Personnel"); vipByCode.set(code, client.vip_price_per_lb ?? null); }
  }
  const all = await getPackagesByConduceIds(ids);
  const zonePackages = all.filter((pkg) => accountByCode.has(pkg.customer_code));
  let available = 0, priced = 0, alreadyAvailable = 0, skippedLocked = 0;

  for (const pkg of zonePackages) {
    // Yon koli deja fakti/livre pa dwe janm retounen nan workflow disponible.
    if (pkg.status === "Facturé" || pkg.status === "Livré" || pkg.invoice_id) {
      skippedLocked++;
      continue;
    }
    const accountType = accountByCode.get(pkg.customer_code)!;
    const price = computePrice(Number(pkg.weight) || 0, accountType, villeForClient({ account_type: accountType, vip_price_per_lb: vipByCode.get(pkg.customer_code), ville: ville as Ville }));
    if (!price) continue;
    // Colis spécial : jamais au poids — prix fixé par l'administrateur, sinon 0 (en attente).
    const priceUsd = tarifPriceFor(pkg, price.price);
    const patch = {
      status: "Disponible",
      // total_usd / total_htg sont calculés par PostgreSQL à partir des prix.
      // Ils ne doivent donc jamais être écrits manuellement.
      // La taxe (posée par l'administrateur) n'est jamais touchée ici.
      price_usd: priceUsd, price_htg: round2(priceUsd * rate),
    };
    const { error } = await supabase.from("packages").update(patch).eq("id", pkg.id);
    if (error) throw error;
    if (pkg.status === "Disponible") alreadyAvailable++;
    else available++;
    priced++;
  }
  await closeBonsForPackages(zonePackages.map((pkg) => pkg.id));

  await logAction(
    "Colis rendus disponibles par ville",
    `${ids.length} Conduce(s) → ${ville.name} : ${available} rendus disponibles, ${priced} tarifés, ${alreadyAvailable} déjà disponibles, ${skippedLocked} facturé(s)/livré(s) conservé(s) · par ${who || "système"}`,
    "", ""
  );
  return { cityName: ville.name, available, priced, alreadyAvailable, skippedLocked, customersInCity: accountByCode.size };
}

/** Bons de remise qui contiennent des colis de ces Conduces — pour le bouton « Disponible ». */
export async function getBonsRemiseForConduces(conduceIds: string[]): Promise<BonRemiseRecord[]> {
  const ids = Array.from(new Set(conduceIds.filter(Boolean)));
  if (!ids.length) return [];
  const { data: links, error: linksError } = await supabase.from("bon_remise_conduces")
    .select("bon_remise_id").in("conduce_id", ids);
  if (linksError) throw linksError;
  const bonIds = Array.from(new Set((links ?? []).map((line: any) => String(line.bon_remise_id))));
  if (!bonIds.length) return [];
  // Sèlman bon ki poko trete: yon bon ki deja "Disponible" (oswa resevwa pa ajans lan) disparèt.
  const { data, error } = await supabase.from("bons_remise").select("*")
    .in("id", bonIds).is("received_at", null).order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []) as BonRemiseRecord[];
}

/**
 * « Disponible » relié au Bon de remise : les colis DU BON passent à
 * Disponible avec le tarif de la ville du Bon. Mêmes garde-fous que
 * makeConducesAvailableForVille (un colis facturé/livré n'est jamais touché).
 */
export async function makeBonRemiseAvailable(bonId: string, who = ""): Promise<ConduceAvailabilityResult> {
  const { data: bon, error: bonError } = await supabase.from("bons_remise")
    .select("id,bon_number,destination").eq("id", bonId).maybeSingle();
  if (bonError) throw bonError;
  if (!bon) throw new Error("Bon de remise introuvable.");
  const destination = String(bon.destination ?? "").trim();
  if (!destination) throw new Error("Ce Bon de remise n'a pas de ville de destination.");

  const [{ data: ville, error: villeError }, { data: pkgRows, error: pkgError }, rate] = await Promise.all([
    supabase.from("villes").select("id,name,price_personal,price_business,tax_personal,tax_business,fixed_fee,active").ilike("name", destination).maybeSingle(),
    supabase.from("packages").select("id,customer_code,weight,status,invoice_id,content,mcpack_data").eq("bon_remise_id", bonId),
    getUsdRate(),
  ]);
  if (villeError) throw villeError;
  if (pkgError) throw pkgError;
  if (!ville || !ville.active) throw new Error(`La ville « ${destination} » est introuvable ou désactivée dans Paramètres.`);
  const packages = (pkgRows ?? []) as Array<{ id: string; customer_code: string; weight: number; status: string; invoice_id: string | null; content: string | null; mcpack_data: Record<string, string> | null }>;
  if (!packages.length) throw new Error("Ce Bon de remise ne contient aucun colis.");

  const codes = Array.from(new Set(packages.map((pkg) => String(pkg.customer_code ?? "").trim()).filter(Boolean)));
  const { data: clientRows, error: clientError } = codes.length
    ? await supabase.from("clients").select("customer_code,account_type,vip_price_per_lb").in("customer_code", codes)
    : { data: [], error: null };
  if (clientError) throw clientError;
  const accountByCode = new Map<string, AccountType>();
  const vipByCode = new Map<string, number | null>();
  for (const client of (clientRows ?? []) as Array<{ customer_code?: string; account_type?: AccountType; vip_price_per_lb?: number | null }>) {
    const code = String(client.customer_code ?? "").trim();
    if (code) { accountByCode.set(code, client.account_type ?? "Personnel"); vipByCode.set(code, client.vip_price_per_lb ?? null); }
  }

  let available = 0, priced = 0, alreadyAvailable = 0, skippedLocked = 0;
  for (const pkg of packages) {
    if (pkg.status === "Facturé" || pkg.status === "Livré" || pkg.invoice_id) { skippedLocked++; continue; }
    const pkgCode = String(pkg.customer_code ?? "").trim();
    const accountType = accountByCode.get(pkgCode) ?? "Personnel";
    const price = computePrice(Number(pkg.weight) || 0, accountType, villeForClient({ account_type: accountType, vip_price_per_lb: vipByCode.get(pkgCode), ville: ville as Ville }));
    if (!price) continue;
    const priceUsd = tarifPriceFor(pkg, price.price);
    const { error } = await supabase.from("packages").update({
      status: "Disponible",
      // La taxe (posée par l'administrateur) n'est jamais touchée ici.
      price_usd: priceUsd, price_htg: round2(priceUsd * rate),
    }).eq("id", pkg.id);
    if (error) throw error;
    if (pkg.status === "Disponible") alreadyAvailable++;
    else available++;
    priced++;
  }

  // Koli yo disponib: bon an konsidere kòm resevwa (menm efè ak konfimasyon ajans lan),
  // li disparèt nan lis bon pou trete yo epi ajans lan pa resevwa l de fwa.
  const { error: receivedError } = await supabase.from("bons_remise")
    .update({ received_at: new Date().toISOString(), received_by: who ? `${who} · Disponible` : "Disponible (administration)" })
    .eq("id", bonId).is("received_at", null);
  if (receivedError) throw receivedError;

  await logAction(
    "Colis rendus disponibles par Bon de remise",
    `Bon ${bon.bon_number} → ${ville.name} : ${available} rendus disponibles, ${priced} tarifés, ${alreadyAvailable} déjà disponibles, ${skippedLocked} facturé(s)/livré(s) conservé(s) · par ${who || "système"}`,
    "", ""
  );
  return { cityName: ville.name, available, priced, alreadyAvailable, skippedLocked, customersInCity: codes.length };
}

// ================= BONS DE REMISE =================
// Yon Conduce ka gen colis pou PLIZYÈ vil (Gonaïves AK Port-de-Paix pa
// egzanp) — donk li ka antre nan PLIZYÈ Bon de remise, youn pa vil. Blokaj
// anti-doublon an fèt PA KOLI (packages.bon_remise_id), pa pa Conduce: se
// SÈLMAN yon koli ki deja sou yon Bon ki pa ka antre nan yon lòt.
// bon_remise_conduces rete yon tab ENFÒMATIF (ki Conduce ki kontribye nan ki
// Bon), itilize pou afichaj — li pa bloke okenn seleksyon ankò.

/** ID Conduce ki gen omwen yon koli deja sou yon Bon de remise — enfòmatif (badge), pa yon blokaj. */
export async function getBonRemiseConduceIds(): Promise<Set<string>> {
  const { data, error } = await supabase.from("bon_remise_conduces").select("conduce_id");
  if (error) throw error;
  return new Set((data ?? []).map((line: any) => String(line.conduce_id)));
}

/** Historique opérationnel des Bons: consultation et PDF sécurisé depuis l'admin. */
export async function getBonRemiseRecords(limit = 30): Promise<BonRemiseRecord[]> {
  const { data, error } = await supabase.from("bons_remise").select("*")
    .order("created_at", { ascending: false }).limit(Math.max(1, Math.min(100, Math.trunc(limit) || 30)));
  if (error) throw error;
  return (data ?? []) as BonRemiseRecord[];
}

export async function createBonRemiseRecord(input: {
  bonNumber: string;
  packageIds: string[];
  conduceIds: string[];
  packageCount: number;
  destination?: string;
  who?: string;
}): Promise<BonRemiseRecord> {
  const packageIds = Array.from(new Set(input.packageIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  const conduceIds = Array.from(new Set(input.conduceIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (!packageIds.length) throw new Error("Aucun colis valide pour ce Bon de remise.");

  // Chèk avan bay yon mesaj konprann. Filtè `is("bon_remise_id", null)` sou
  // UPDATE pi ba a rete gad final la si de moun klike an menm tan.
  const { data: existing, error: existingError } = await supabase
    .from("packages").select("id").in("id", packageIds).not("bon_remise_id", "is", null);
  if (existingError) throw existingError;
  if (existing?.length) {
    throw new Error(`${existing.length} colis sélectionné(s) ${existing.length > 1 ? "sont" : "est"} déjà dans un autre Bon de remise. Actualisez la page : aucun PDF n'a été créé.`);
  }

  const { data: bon, error } = await supabase.from("bons_remise").insert({
    bon_number: String(input.bonNumber ?? "").trim().slice(0, 80),
    destination: String(input.destination ?? "").trim().slice(0, 120),
    package_count: Math.max(0, Math.trunc(Number(input.packageCount) || 0)),
    conduce_count: conduceIds.length,
    created_by: String(input.who ?? "").trim().slice(0, 160),
  }).select("*").single();
  if (error) throw error;

  // Verouye chak koli — SÈLMAN si li poko sou yon lòt Bon. Si yon lòt moun
  // te pran youn nan yo antre chèk la ak isit la, `locked` ap pi kout pase
  // `packageIds` epi nou anile tout bagay.
  const { data: locked, error: lockError } = await supabase
    .from("packages").update({ bon_remise_id: bon.id })
    .in("id", packageIds).is("bon_remise_id", null).select("id");
  if (lockError || !locked || locked.length !== packageIds.length) {
    // Rollback: efase Bon lan retire referans la sou koli nou te fin
    // verouye yo (`on delete set null`) — okenn koli pa rete bloke pou granmesi.
    await supabase.from("bons_remise").delete().eq("id", bon.id);
    if (lockError) throw lockError;
    throw new Error("Un ou plusieurs colis viennent d'être ajoutés à un autre Bon de remise. Actualisez la page : aucun PDF n'a été créé.");
  }

  if (conduceIds.length) {
    const { error: linksError } = await supabase.from("bon_remise_conduces").insert(
      conduceIds.map((conduceId) => ({ bon_remise_id: bon.id, conduce_id: conduceId }))
    );
    // Enfòmatif sèlman (badge "Colis déjà remis" sou Conduce yo) — yon echèk
    // isit la pa dwe fè tout kreyasyon Bon an rate; koli yo deja verouye.
    if (linksError) console.error("[bon_remise_conduces]", linksError);
  }

  await logAction("Bon de remise créé",
    `${bon.bon_number} · ${packageIds.length} colis, ${conduceIds.length} Conduce(s)${input.destination ? ` · ${input.destination}` : ""}`,
    "", "");

  // Notifikasyon push pou ajan retrè zòn nan (app "Standa Agence") — kanal
  // SEPARE: yon echèk isit la pa dwe janm anpeche Bon de Remise a kreye,
  // se poutèt sa li nan pwòp try/catch li (menm prensip ak deklanchè
  // komisyon afilye a nan SQL).
  if (input.destination) {
    try {
      const { data } = await supabase.auth.getSession();
      await fetch("/api/notify-agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: data.session?.access_token ?? "",
          destination: input.destination, bon_number: bon.bon_number, package_count: packageIds.length
        })
      });
    } catch { /* Push la pa kritik — Bon de Remise a deja kreye ak siksè. */ }
  }

  return bon as BonRemiseRecord;
}

/**
 * Kreye yon Bon de remise PA VIL pou koli yon Conduce ki poko sou yon bon
 * (fonksyon SQL create_bons_remise_for_conduce), epi avèti ajan retrè chak vil.
 */
export async function createBonsForConduce(conduceId: string): Promise<{ destination: string; package_count: number }[]> {
  const { data, error } = await supabase.rpc("create_bons_remise_for_conduce", { p_conduce_id: conduceId });
  if (error) throw error;
  const bons = (Array.isArray(data) ? data : []) as Array<{ bon_number: string; destination: string; package_count: number }>;
  if (bons.length) {
    const { data: session } = await supabase.auth.getSession();
    await Promise.allSettled(bons.map((bon) => fetch("/api/notify-agent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: session.session?.access_token ?? "", destination: bon.destination, bon_number: bon.bon_number, package_count: bon.package_count })
    })));
  }
  return bons.map((bon) => ({ destination: bon.destination, package_count: bon.package_count }));
}

/** Sèlman pou netwaye yon dosye ki fèk kreye si jenerasyon PDF la ta echwe. */
export async function deleteBonRemiseRecord(id: string): Promise<void> {
  const { error } = await supabase.from("bons_remise").delete().eq("id", id);
  if (error) throw error;
}

/**
 * Archive le PDF d'un Bon de remise dans un bucket PRIVÉ. L'agent ne reçoit
 * ensuite qu'une URL signée, calculée par le serveur pour sa propre zone.
 */
export async function saveBonRemisePdf(bonId: string, pdf: Blob, filename: string): Promise<string> {
  const path = storagePath(filename, "bons/");
  const { error: uploadError } = await supabase.storage.from("bons-remise")
    .upload(path, pdf, { upsert: false, contentType: "application/pdf" });
  if (uploadError) throw uploadError;
  const { error: updateError } = await supabase.from("bons_remise")
    .update({ pdf_path: path, pdf_created_at: new Date().toISOString() })
    .eq("id", bonId);
  if (updateError) throw updateError;
  return path;
}

/**
 * EFASE YON CONDUCE (lè li te mal kreye).
 * ═══════════════════════════════════════
 * GAD SEKIRITE — nou pa janm efase done fakti:
 *   • Si conduce a gen KOLI DEJA FAKTI -> nou REFIZE. Efase l ta kase lyen
 *     ant fakti a ak lo transpò a.
 *   • Si li gen koli ki poko fakti -> koli yo PA efase. Nou jis DETACHE yo
 *     (conduce_id = null). Yo rete nan sistèm nan, prè pou yon lòt conduce.
 * Retounen konbyen koli ki te detache.
 */
export async function deleteConduce(conduceId: string): Promise<{ detached: number }> {
  const id = String(conduceId ?? "").trim();
  if (!id) throw new Error("Conduce invalide.");

  const { data: pkgs, error: e1 } = await supabase.from("packages")
    .select("id, invoice_id, status").eq("conduce_id", id);
  if (e1) throw e1;

  const fakti = (pkgs ?? []).filter((p: { invoice_id?: string | null; status?: string }) =>
    !!p.invoice_id || p.status === "Facturé");
  if (fakti.length) {
    throw new Error(
      `Suppression impossible : ${fakti.length} colis de cette conduce sont déjà facturés. ` +
      `Supprimer la conduce casserait le lien avec les factures.`);
  }

  const detached = (pkgs ?? []).length;
  if (detached) {
    const { error } = await supabase.from("packages").update({ conduce_id: null }).eq("conduce_id", id);
    if (error) throw error;
  }
  const { error } = await supabase.from("conduces").delete().eq("id", id);
  if (error) throw error;
  return { detached };
}

/** Ekri statut yon Conduce (En cours | Complète | Facturée). */
export async function setConduceStatus(conduceId: string, status: string): Promise<void> {
  const { error } = await supabase.from("conduces").update({ status }).eq("id", conduceId);
  if (error) throw error;
}

/**
 * Peman MCPACK pa menm bagay ak faktirasyon kliyan yo. Nou mete yon mak klè
 * sou chak Conduce, ak dat ak non moun ki valide l, pou lo ki poko peye yo
 * pa pèdi nan mitan Conduces ki deja fin faktire bay kliyan yo.
 */
export async function setConducePaymentStatus(
  conduceId: string, paymentStatus: "Non payé" | "Payé", who = ""
): Promise<void> {
  const paid = paymentStatus === "Payé";
  const { error } = await supabase.from("conduces").update({
    payment_status: paymentStatus,
    payment_paid_at: paid ? new Date().toISOString() : null,
    payment_paid_by: paid ? who : null,
  }).eq("id", conduceId);
  if (error) throw error;
  await logAction(
    paid ? "Paiement MCPACK validé" : "Paiement MCPACK remis à non payé",
    `Conduce ${conduceId} · ${paymentStatus}`,
    "", ""
  );
  // Si Conduce a te soti nan yon fakti MCPACK, mete eta fakti a ann amoni.
  // Nou pa kite yon ansyen baz (ki poko resevwa migration an) bloke peman nòmal la.
  await syncMcpackInvoicePaymentState(conduceId, who).catch(() => undefined);
}

export interface McpackInvoiceConduceCandidate {
  conduce: Conduce;
  /** Colis de cette Conduce trouvés dans la facture MCPACK. */
  packageCount: number;
  /** Tous les colis de la Conduce (hors archivés) : sert à repérer une Conduce que MCPACK n'a pas encore facturée. */
  totalPackageCount?: number;
}

/** Yon Conduce detekte nan PDF a men ki deja fè pati yon lòt fakti MCPACK. */
export interface McpackInvoiceAlreadyRecordedConduce {
  conduce: Conduce;
  reason: "Déjà payée MCPACK" | "Déjà dans une facture MCPACK";
  invoiceFileName?: string;
}

export interface McpackInvoiceAnalysis {
  extractedTrackingCount: number;
  /** Konbyen tracking nou teste vrèman (mòd rapid pa bezwen teste tout PDF la). */
  checkedTrackingCount: number;
  skippedTrackingCount: number;
  matchedPackageCount: number;
  unmatchedTrackingCount: number;
  unlinkedPackageCount: number;
  /** Menm tracking la jwenn nan plis pase yon Conduce: mande verifikasyon staff. */
  duplicateTrackings: { tracking: string; conduceNumbers: string[] }[];
  /** Eskli nan nouvo fakti a pou pa gen yon menm Conduce nan de fakti. */
  alreadyRecordedConduces: McpackInvoiceAlreadyRecordedConduce[];
  conduces: McpackInvoiceConduceCandidate[];
  /** Rapprochement : livres de la facture MCPACK vs livres STANDA des mêmes Conduces. */
  reconciliation: {
    invoiceLbs: number;
    systemLbs: number;
    weightDiffs: { tracking: string; invoiceLbs: number; systemLbs: number; conduceNumber: string; customerCode: string; conduceId?: string; packageId?: string; clientInvoiced?: boolean }[];
    missingFromInvoice: { tracking: string; systemLbs: number; conduceNumber: string; customerCode: string; conduceId?: string }[];
    /** Poids facturé par MCPACK pour chaque colis des Conduces (0 = absent de la facture). */
    billed: { id: string; lbs: number; conduceId?: string; systemLbs?: number }[];
  };
}

/**
 * Li tracking yo ki soti nan yon fakti MCPACK epi li retounen SÈLMAN Conduce
 * ki konsène yo. Fonksyon an se lekti sèlman: pa gen statu ni peman ki chanje
 * avan staff la klike sou bouton « Facturer ».
 *
 * Nou konpare ak Tracking Number AK Guía paske kèk fakti MCPACK sèvi ak youn,
 * lòt yo sèvi ak lòt la. Yon koli konte yon sèl fwa menm si PDF la repete li.
 */
/** Clé de comparaison : lettres et chiffres seulement (le PDF entoure parfois le numéro de points). */
const trackingKey = (value: unknown) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

export async function analyzeMcpackInvoiceTrackings(
  items: { value: string; weight?: number }[], options: { maximumTrackings?: number } = {}
): Promise<McpackInvoiceAnalysis> {
  // Un tracking peut figurer sur plusieurs lignes (une par boîte) : on garde tous ses poids.
  const weightsByTracking = new Map<string, number[]>();
  for (const item of items) {
    const key = trackingKey(item.value);
    if (key && Number(item.weight) > 0) weightsByTracking.set(key, [...(weightsByTracking.get(key) ?? []), Number(item.weight)]);
  }
  const allTrackings = Array.from(new Set(items
    .map((item) => trackingKey(item.value))
    .filter(Boolean)));
  const maximum = Math.max(1, Number(options.maximumTrackings) || allTrackings.length);
  const trackings = allTrackings.slice(0, maximum);
  if (!trackings.length) {
    return {
      extractedTrackingCount: 0, checkedTrackingCount: 0, skippedTrackingCount: 0,
      matchedPackageCount: 0, unmatchedTrackingCount: 0, unlinkedPackageCount: 0,
      duplicateTrackings: [], alreadyRecordedConduces: [], conduces: [],
      reconciliation: { invoiceLbs: 0, systemLbs: 0, weightDiffs: [], missingFromInvoice: [], billed: [] },
    };
  }

  // TOUS les colis, page par page : une seule lecture s'arrête à 1000 lignes
  // (avant : 109 tracking « introuvables » et des Conduces oubliées).
  const rows = await fetchAllRows<any>(() => supabase.from("packages")
    .select("id, tracking_number, tracking_manual, conduce_id, archived, weight, customer_code, invoice_id").order("id", { ascending: true }));

  const byTracking = new Map<string, any[]>();
  // Numéros USPS / FedEx longs : MCPACK ajoute parfois un préfixe (code postal) ; les 20 derniers chiffres suffisent.
  const bySuffix = new Map<string, any[]>();
  for (const pkg of rows ?? []) {
    for (const raw of [pkg.tracking_number, pkg.tracking_manual]) {
      const key = trackingKey(raw);
      if (key.length < 20) continue;
      const list = bySuffix.get(key.slice(-20)) ?? [];
      if (!list.some((row) => row.id === pkg.id)) list.push(pkg);
      bySuffix.set(key.slice(-20), list);
    }
  }
  for (const pkg of rows ?? []) {
    // Yon colis livré oswa archive kenbe `conduce_id` li. Li rete yon bon
    // prèv pou idantifye ki Conduce yon fakti MCPACK fè referans a.
    for (const raw of [pkg.tracking_number, pkg.tracking_manual]) {
      const key = trackingKey(raw);
      if (!key) continue;
      const existing = byTracking.get(key) ?? [];
      // Yon package ka gen menm valè nan tracking_number ak tracking_manual.
      // Li pa dwe parèt de fwa kòm yon fo konfli.
      if (!existing.some((row) => row.id === pkg.id)) existing.push(pkg);
      byTracking.set(key, existing);
    }
  }

  const matchedPackages = new Set<string>();
  const invoiceWeightByPackage = new Map<string, { tracking: string; lbs: number | undefined }>();
  const byConduce = new Map<string, number>();
  const duplicateConduceIds = new Map<string, string[]>();
  let unmatchedTrackingCount = 0;
  let unlinkedPackageCount = 0;
  let checkedTrackingCount = 0;

  for (const tracking of trackings) {
    checkedTrackingCount++;
    const exact = byTracking.get(tracking) ?? [];
    const suffix = !exact.length && tracking.length >= 20 ? (bySuffix.get(tracking.slice(-20)) ?? []) : [];
    const packages = exact.length ? exact : suffix.length === 1 ? suffix : [];
    if (!packages.length) { unmatchedTrackingCount++; continue; }
    // Chaque boîte reçoit le poids de la ligne MCPACK la plus proche de sa pesée STANDA.
    const remaining = [...(weightsByTracking.get(tracking) ?? [])];
    const single = remaining.length === 1 ? remaining[0] : undefined;
    [...packages].sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0)).forEach((pkg) => {
      matchedPackages.add(pkg.id);
      let lbs: number | undefined = single;
      if (remaining.length > 1 || (single === undefined && remaining.length)) {
        const own = Number(pkg.weight) || 0;
        let best = 0;
        remaining.forEach((value, index) => { if (Math.abs(value - own) < Math.abs(remaining[best] - own)) best = index; });
        lbs = remaining.splice(best, 1)[0];
      }
      invoiceWeightByPackage.set(pkg.id, { tracking, lbs });
    });

    const conduceIdsForTracking = Array.from(new Set(packages
      .map((pkg) => String(pkg.conduce_id ?? "").trim())
      .filter(Boolean)));
    if (conduceIdsForTracking.length > 1) {
      // GAD: yon sèl tracking sou de lo diferan se yon sitiyasyon anbig.
      // Nou avèti staff la epi nou pa ajoute li nan okenn Conduce otomatikman.
      duplicateConduceIds.set(tracking, conduceIdsForTracking);
      continue;
    }
    const conduceId = conduceIdsForTracking[0];
    if (!conduceId) { unlinkedPackageCount += packages.length; continue; }
    byConduce.set(conduceId, (byConduce.get(conduceId) ?? 0) + packages.length);
  }

  const conduceIds = Array.from(new Set([
    ...byConduce.keys(),
    ...Array.from(duplicateConduceIds.values()).flat(),
  ]));
  const { data: conduces, error: conduceError } = conduceIds.length
    ? await supabase.from("conduces").select("*").in("id", conduceIds)
    : { data: [], error: null };
  if (conduceError) throw conduceError;
  const conduceById = new Map((conduces ?? []).map((conduce: any) => [conduce.id, conduce as Conduce]));

  const result: McpackInvoiceConduceCandidate[] = [];
  for (const [conduceId, packageCount] of byConduce) {
    const conduce = conduceById.get(conduceId);
    if (!conduce) { unlinkedPackageCount += packageCount; continue; }
    result.push({ conduce, packageCount });
  }
  result.sort((a, b) => a.conduce.conduce_number.localeCompare(b.conduce.conduce_number, undefined, { numeric: true }));

  const duplicateTrackings = Array.from(duplicateConduceIds.entries()).map(([tracking, ids]) => ({
    tracking,
    conduceNumbers: ids.map((id) => conduceById.get(id)?.conduce_number ?? id)
      .sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true })),
  }));

  // Yon Conduce deja sou yon fakti MCPACK (oswa ki deja peye) pa dwe antre
  // nan fakti PDF aktyèl la ankò. Nou montre li apa pou admin wè repetisyon an.
  const detectedIds = result.map((line) => line.conduce.id);
  const { data: invoiceLinks, error: invoiceLinksError } = detectedIds.length
    ? await supabase.from("mcpack_invoice_conduces").select("conduce_id, invoice_id").in("conduce_id", detectedIds)
    : { data: [], error: null };
  if (invoiceLinksError) throw invoiceLinksError;

  const invoiceIds = Array.from(new Set((invoiceLinks ?? []).map((line: any) => line.invoice_id)));
  const { data: priorInvoices, error: priorInvoicesError } = invoiceIds.length
    ? await supabase.from("mcpack_invoices").select("id, file_name").in("id", invoiceIds)
    : { data: [], error: null };
  if (priorInvoicesError) throw priorInvoicesError;
  const fileNameByInvoice = new Map((priorInvoices ?? []).map((invoice: any) => [invoice.id, invoice.file_name]));
  const priorInvoiceByConduce = new Map((invoiceLinks ?? []).map((line: any) => [line.conduce_id, line.invoice_id]));

  const alreadyRecordedConduces: McpackInvoiceAlreadyRecordedConduce[] = [];
  const eligibleConduces: McpackInvoiceConduceCandidate[] = [];
  for (const line of result) {
    const priorInvoiceId = priorInvoiceByConduce.get(line.conduce.id);
    const paid = line.conduce.payment_status === "Payé";
    if (!paid && !priorInvoiceId) {
      eligibleConduces.push(line);
      continue;
    }
    alreadyRecordedConduces.push({
      conduce: line.conduce,
      reason: paid ? "Déjà payée MCPACK" : "Déjà dans une facture MCPACK",
      ...(priorInvoiceId ? { invoiceFileName: fileNameByInvoice.get(priorInvoiceId) } : {}),
    });
  }

  // Rapprochement des poids sur les Conduces de cette facture : un écart de
  // livres (pesée différente, colis absent de la facture) se voit tout de suite.
  const eligibleIds = new Set(eligibleConduces.map((line) => line.conduce.id));
  const numberOf = (conduceId: string) => conduceById.get(conduceId)?.conduce_number ?? "";
  const weightDiffs: McpackInvoiceAnalysis["reconciliation"]["weightDiffs"] = [];
  const missingFromInvoice: McpackInvoiceAnalysis["reconciliation"]["missingFromInvoice"] = [];
  let systemLbs = 0;
  const billed: { id: string; lbs: number; conduceId: string; systemLbs: number }[] = [];
  const totalByConduce = new Map<string, number>();
  for (const pkg of rows ?? []) {
    const conduceId = String(pkg.conduce_id ?? "");
    if (!eligibleIds.has(conduceId) || pkg.archived) continue;
    totalByConduce.set(conduceId, (totalByConduce.get(conduceId) ?? 0) + 1);
    const lbs = Number(pkg.weight) || 0;
    systemLbs += lbs;
    const tracking = trackingKey(pkg.tracking_manual) || trackingKey(pkg.tracking_number);
    billed.push({ id: pkg.id, lbs: invoiceWeightByPackage.get(pkg.id)?.lbs ?? (invoiceWeightByPackage.has(pkg.id) ? lbs : 0), conduceId, systemLbs: lbs });
    const billedLine = invoiceWeightByPackage.get(pkg.id);
    if (!billedLine) { missingFromInvoice.push({ tracking, systemLbs: lbs, conduceNumber: numberOf(pkg.conduce_id), customerCode: String(pkg.customer_code ?? ""), conduceId }); continue; }
    if (billedLine.lbs !== undefined && Math.abs(billedLine.lbs - lbs) > 0.004) {
      weightDiffs.push({ tracking: billedLine.tracking, invoiceLbs: billedLine.lbs, systemLbs: lbs, conduceNumber: numberOf(pkg.conduce_id), customerCode: String(pkg.customer_code ?? ""), conduceId, packageId: pkg.id, clientInvoiced: !!pkg.invoice_id });
    }
  }
  for (const line of eligibleConduces) line.totalPackageCount = totalByConduce.get(line.conduce.id) ?? line.packageCount;
  const invoiceLbs = Array.from(weightsByTracking.values()).flat().reduce((sum, value) => sum + value, 0);

  return {
    reconciliation: { invoiceLbs, systemLbs, weightDiffs, missingFromInvoice, billed },
    extractedTrackingCount: allTrackings.length,
    checkedTrackingCount,
    skippedTrackingCount: Math.max(0, allTrackings.length - checkedTrackingCount),
    matchedPackageCount: matchedPackages.size,
    unmatchedTrackingCount,
    unlinkedPackageCount,
    duplicateTrackings,
    alreadyRecordedConduces,
    conduces: eligibleConduces,
  };
}

/**
 * Garde seulement les Conduces cochées par le staff. Une Conduce décochée n'est
 * pas facturée maintenant : MCPACK la mettra sur sa prochaine facture.
 */
export function selectMcpackInvoiceConduces(analysis: McpackInvoiceAnalysis, keepIds: Set<string>): McpackInvoiceAnalysis {
  const keep = (conduceId?: string) => !conduceId || keepIds.has(conduceId);
  const billed = analysis.reconciliation.billed.filter((line) => keep(line.conduceId));
  return {
    ...analysis,
    conduces: analysis.conduces.filter((line) => keepIds.has(line.conduce.id)),
    reconciliation: {
      ...analysis.reconciliation,
      systemLbs: billed.reduce((sum, line) => sum + (line.systemLbs ?? 0), 0),
      weightDiffs: analysis.reconciliation.weightDiffs.filter((line) => keep(line.conduceId)),
      missingFromInvoice: analysis.reconciliation.missingFromInvoice.filter((line) => keep(line.conduceId)),
      billed,
    },
  };
}

/** Lis fakti MCPACK yo ansanm ak Conduce ki ladan yo — staff only via RLS. */
export async function getMcpackInvoices(): Promise<McpackInvoice[]> {
  const { data: invoices, error } = await supabase.from("mcpack_invoices")
    .select("*").order("created_at", { ascending: false });
  if (error) throw error;
  if (!invoices?.length) return [];

  const invoiceIds = invoices.map((invoice: any) => invoice.id);
  const { data: links, error: linksError } = await supabase.from("mcpack_invoice_conduces")
    .select("invoice_id, conduce_id, package_count").in("invoice_id", invoiceIds);
  if (linksError) throw linksError;

  const conduceIds = Array.from(new Set((links ?? []).map((link: any) => link.conduce_id)));
  const { data: conduces, error: conducesError } = conduceIds.length
    ? await supabase.from("conduces").select("*").in("id", conduceIds)
    : { data: [], error: null };
  if (conducesError) throw conducesError;
  const conduceById = new Map((conduces ?? []).map((conduce: any) => [conduce.id, conduce as Conduce]));

  const linksByInvoice = new Map<string, McpackInvoiceConduce[]>();
  for (const link of links ?? []) {
    const line: McpackInvoiceConduce = {
      invoice_id: link.invoice_id,
      conduce_id: link.conduce_id,
      package_count: Number(link.package_count) || 0,
      conduce: conduceById.get(link.conduce_id),
    };
    linksByInvoice.set(link.invoice_id, [...(linksByInvoice.get(link.invoice_id) ?? []), line]);
  }

  return invoices.map((invoice: any) => ({
    ...invoice,
    conduces: (linksByInvoice.get(invoice.id) ?? [])
      .sort((a, b) => String(a.conduce?.conduce_number ?? "").localeCompare(String(b.conduce?.conduce_number ?? ""), undefined, { numeric: true })),
  })) as McpackInvoice[];
}

/**
 * Konfime lis Conduce yo apre staff te verifye rezilta PDF a. Yon Conduce pa
 * ka antre de fwa nan de fakti MCPACK — constraint SQL la se dènye gad la.
 */
export async function createMcpackInvoice(
  input: McpackInvoiceAnalysis & { fileName: string; readCheck?: { totals: { lbs: number | null; usd: number | null } | null } }, who = ""
): Promise<McpackInvoice> {
  if (!input.conduces.length) throw new Error("Aucune Conduce n'a été détectée dans cette facture MCPACK.");
  const conduceIds = input.conduces.map((line) => line.conduce.id);
  const { data: existing, error: existingError } = await supabase.from("mcpack_invoice_conduces")
    .select("conduce_id").in("conduce_id", conduceIds);
  if (existingError) throw existingError;
  if (existing?.length) {
    const existingIds = new Set(existing.map((line: any) => line.conduce_id));
    const numbers = input.conduces.filter((line) => existingIds.has(line.conduce.id))
      .map((line) => line.conduce.conduce_number).join(", ");
    throw new Error(`Cette facture contient déjà une Conduce enregistrée : ${numbers}. Aucun doublon n'a été créé.`);
  }

  const { data: invoice, error } = await supabase.from("mcpack_invoices").insert({
    file_name: input.fileName.slice(0, 180),
    extracted_tracking_count: input.extractedTrackingCount,
    matched_package_count: input.matchedPackageCount,
    unmatched_tracking_count: input.unmatchedTrackingCount,
    unlinked_package_count: input.unlinkedPackageCount,
    status: "Facturée",
    created_by: who,
    // Totaux imprimés par MCPACK : le tableau de bord les compare à nos Conduces.
    invoice_total_lbs: input.readCheck?.totals?.lbs ?? null,
    invoice_total_usd: input.readCheck?.totals?.usd ?? null,
  }).select("*").single();
  if (error) throw error;

  const linksResult = await supabase.from("mcpack_invoice_conduces").insert(
    input.conduces.map((line) => ({
      invoice_id: invoice.id,
      conduce_id: line.conduce.id,
      package_count: line.packageCount,
    }))
  );
  const linksError = linksResult.error;
  if (!linksError && input.reconciliation?.billed.length) {
    // Le tableau de bord paie MCPACK au poids de SA facture (pas à notre pesée).
    const { error: billedError } = await supabase.rpc("set_mcpack_billed_lbs", { p_items: input.reconciliation.billed.map(({ id, lbs }) => ({ id, lbs })) });
    if (billedError) console.error("[mcpack billed lbs]", billedError);
  }
  if (linksError) {
    // Rollback konpansatwa. Policy staff la pèmèt netwaye dosye ki fèk kreye a.
    await supabase.from("mcpack_invoices").delete().eq("id", invoice.id);
    if ((linksError as any).code === "23505") {
      throw new Error("Une des Conduces vient déjà d'être ajoutée à une facture MCPACK. Actualisez la page.");
    }
    throw linksError;
  }

  // MCPACK fait foi sur le poids : chaque colis pesé différemment prend le poids de SA facture.
  const adjusted = await applyMcpackWeights(input.reconciliation?.weightDiffs ?? []);

  await logAction("Facture MCPACK enregistrée",
    `${input.fileName} · ${input.conduces.length} Conduce(s), ${input.matchedPackageCount} colis associés`
      + (adjusted.length ? ` · ${adjusted.length} poids alignés sur MCPACK` : ""), "", "");
  return {
    ...(invoice as Omit<McpackInvoice, "conduces">),
    conduces: input.conduces.map((line) => ({
      invoice_id: invoice.id,
      conduce_id: line.conduce.id,
      package_count: line.packageCount,
      conduce: line.conduce,
    })),
  };
}

/**
 * Aligne le poids STANDA de chaque colis sur le poids facturé par MCPACK.
 * Le prix d'une facture client déjà émise ne change pas (document déjà remis).
 * Chaque changement est journalisé (ancien → nouveau poids).
 */
async function applyMcpackWeights(
  diffs: McpackInvoiceAnalysis["reconciliation"]["weightDiffs"]
): Promise<McpackInvoiceAnalysis["reconciliation"]["weightDiffs"]> {
  const done: typeof diffs = [];
  for (const d of diffs) {
    if (!d.packageId || !(d.invoiceLbs > 0)) continue;
    const { error } = await supabase.from("packages").update({ weight: d.invoiceLbs }).eq("id", d.packageId);
    if (error) { console.error("[poids MCPACK]", d.tracking, error); continue; }
    done.push(d);
    await logAction("Poids aligné sur MCPACK",
      `${d.systemLbs} lb → ${d.invoiceLbs} lb · Conduce ${d.conduceNumber}${d.clientInvoiced ? " · facture client inchangée" : ""}`,
      d.tracking, d.customerCode);
  }
  return done;
}

/** Peye yon fakti MCPACK = make TOUT Conduce ki sou li kòm "Payé" ansanm. */
export async function payMcpackInvoice(invoice: McpackInvoice, who = ""): Promise<void> {
  const conduceIds = invoice.conduces.map((line) => line.conduce_id);
  if (!conduceIds.length) throw new Error("Cette facture MCPACK ne contient aucune Conduce.");
  const now = new Date().toISOString();
  const { error: conducesError } = await supabase.from("conduces").update({
    payment_status: "Payé", payment_paid_at: now, payment_paid_by: who,
  }).in("id", conduceIds);
  if (conducesError) throw conducesError;

  const { error: invoiceError } = await supabase.from("mcpack_invoices").update({
    status: "Payée", paid_at: now, paid_by: who,
  }).eq("id", invoice.id);
  if (invoiceError) throw invoiceError;
  await logAction("Facture MCPACK payée",
    `${invoice.file_name} · ${conduceIds.length} Conduce(s) réglée(s)`, "", "");
}

/** Met eta yon fakti MCPACK ajou si peman yon sèl Conduce chanje sou fich li. */
async function syncMcpackInvoicePaymentState(conduceId: string, who = ""): Promise<void> {
  const { data: links, error } = await supabase.from("mcpack_invoice_conduces")
    .select("invoice_id").eq("conduce_id", conduceId);
  if (error || !links?.length) return;
  for (const link of links) {
    const { data: invoiceLinks } = await supabase.from("mcpack_invoice_conduces")
      .select("conduce_id").eq("invoice_id", link.invoice_id);
    const ids = (invoiceLinks ?? []).map((row: any) => row.conduce_id);
    if (!ids.length) continue;
    const { data: conduces } = await supabase.from("conduces")
      .select("payment_status").in("id", ids);
    const allPaid = (conduces ?? []).length === ids.length && (conduces ?? []).every((row: any) => row.payment_status === "Payé");
    await supabase.from("mcpack_invoices").update(allPaid
      ? { status: "Payée", paid_at: new Date().toISOString(), paid_by: who }
      : { status: "Facturée", paid_at: null, paid_by: null })
      .eq("id", link.invoice_id);
  }
}

/**
 * STATUT DERIVE YON CONDUCE — kalkile depi koli yo, jamè yon chan dwaplike.
 *   0 koli                       -> "En attente"
 *   tout koli fakti               -> "Facturée"   (li ale nan Historique)
 *   sinon                         -> "En cours"
 */
export function deriveConduceStatus(count: number, facturedCount: number): string {
  if (count === 0) return "En attente";
  return facturedCount >= count ? "Facturée" : "En cours";
}

/** Estatistik yon Conduce, kalkile depi packages ki gen menm conduce_id — jamè chan dwaplike. */
/** Rekonèt kliyan Ergens yo (Dokasav, Blic, kliyan Dokasav) — paramèt la li yon sèl fwa pa 60 s. */
let ergensMatcherCache: { at: number; p: Promise<(code: unknown, name?: unknown) => boolean> } | null = null;
function loadErgensMatcher() {
  if (!ergensMatcherCache || Date.now() - ergensMatcherCache.at > 60_000) {
    const p = Promise.resolve(supabase.from("app_settings").select("value").eq("key", "mcpack_ergens_codes").maybeSingle())
      .then(({ data }) => ergensMatcher((data as { value?: string } | null)?.value ?? ""))
      .catch(() => ergensMatcher(""));
    ergensMatcherCache = { at: Date.now(), p };
  }
  return ergensMatcherCache.p;
}

export async function getConduceStats(conduceId: string): Promise<{
  count: number; weight: number; facturedCount: number; facturedTotal: number; verifiedCount: number;
  disponibleCount: number; livreCount: number; specialCount: number;
  /** Pwa koli Dokasav (Ergens, Blic konpri) ak pwa STANDA (tout lòt koli yo). */
  dokasavWeight: number; dokasavCount: number; standaWeight: number; standaCount: number;
}> {
  const [{ data }, isErgens] = await Promise.all([
    supabase.from("packages")
      .select("weight, invoice_id, total_usd, verified, archived, status, content, mcpack_data, customer_code, customer_name").eq("conduce_id", conduceId),
    loadErgensMatcher(),
  ]);
  const rows = (data ?? []).filter((r: any) => !r.archived);
  const dokasavRows = rows.filter((r: any) => isErgens(r.customer_code, r.customer_name));
  const sumW = (list: any[]) => list.reduce((s: number, r: any) => s + (Number(r.weight) || 0), 0);
  const totalWeight = sumW(rows);
  const dokasavWeight = sumW(dokasavRows);
  return {
    dokasavWeight, dokasavCount: dokasavRows.length,
    standaWeight: totalWeight - dokasavWeight, standaCount: rows.length - dokasavRows.length,
    count: rows.length,
    weight: totalWeight,
    facturedCount: rows.filter((r: any) => r.invoice_id).length,
    facturedTotal: rows.reduce((s: number, r: any) => s + (r.invoice_id ? (Number(r.total_usd) || 0) : 0), 0),
    verifiedCount: rows.filter((r: any) => r.verified).length,
    // Pipeline pa etap (pwen: Progression Synchronisé→Scanné→Validé→Facturé→Disponible→Livré)
    disponibleCount: rows.filter((r: any) => ["Disponible", "Facturé", "Livré"].includes(r.status)).length,
    livreCount: rows.filter((r: any) => r.status === "Livré").length,
    // Fichye Conduce MCPACK yo make ka sa yo ak `*`/nòt espesyal.
    // Parser la konsève prèv orijinal la; ansyen enpòtasyon yo rete sipòte.
    specialCount: rows.filter((r: any) => specialPackageInfo(r).isSpecial).length,
  };
}

/** Summary Panel (Faz 4) — estatistik konplè pou paj Conduce a. READ-ONLY. */
export async function getConduceSummary(conduceId: string): Promise<{
  packages: number; factures: number; nonFactures: number; poids: number;
  taxes: number; remises: number; montantFacture: number; totalGeneral: number; clients: number;
}> {
  const { data } = await supabase.from("packages")
    .select("weight, invoice_id, total_usd, tax_usd, customer_code, archived").eq("conduce_id", conduceId);
  const rows = (data ?? []).filter((r: any) => !r.archived);

  const invoiceIds = Array.from(new Set(rows.map((r: any) => r.invoice_id).filter(Boolean)));
  let remises = 0;
  if (invoiceIds.length) {
    const { data: invs } = await supabase.from("invoices").select("discount").in("id", invoiceIds);
    remises = (invs ?? []).reduce((s: number, i: any) => s + (Number(i.discount) || 0), 0);
  }

  return {
    packages: rows.length,
    factures: rows.filter((r: any) => r.invoice_id).length,
    nonFactures: rows.filter((r: any) => !r.invoice_id).length,
    poids: rows.reduce((s: number, r: any) => s + (Number(r.weight) || 0), 0),
    taxes: rows.reduce((s: number, r: any) => s + (Number(r.tax_usd) || 0), 0),
    remises,
    montantFacture: rows.reduce((s: number, r: any) => s + (r.invoice_id ? (Number(r.total_usd) || 0) : 0), 0),
    totalGeneral: rows.reduce((s: number, r: any) => s + (Number(r.total_usd) || 0), 0),
    clients: new Set(rows.map((r: any) => r.customer_code).filter(Boolean)).size,
  };
}

// ============ IMPORT CONDUCE (Faz 2) ============
// RÈG: Package egziste yon sèl fwa. Import Conduce JANM kreye nouvo Package —
// li JWENN sa ki egziste deja (pa Tracking ID/Guía oswa Tracking Number) epi LYE
// yo ak conduce_id la. Menm apwòch ak Import Facture (matching, pa devinèt).

export interface ConduceMatch {
  code: string;                 // kòd (WR... oswa tracking) jwenn nan tèks la
  matched: boolean;
  pkgId?: string;
  guia?: string;
  customerCode?: string;
  customerName?: string;
  status?: string;
  currentConduceId?: string | null;   // si li deja lye ak yon lòt conduce
}

/**
 * Chèche kòd yo (WR... oswa Tracking Number) nan yon tèks kole Conduce MCPACK,
 * epi match yo ak Package ki egziste deja. READ-ONLY — anyen pa chanje.
 */
export async function matchConduceCodes(rawCodes: string[]): Promise<ConduceMatch[]> {
  const codes = Array.from(new Set(rawCodes.map((c) => cleanTracking(c)).filter(Boolean)));
  if (!codes.length) return [];

  const data = await fetchAllRows<any>(() => supabase.from("packages")
    .select("id, tracking_number, tracking_manual, customer_code, customer_name, status, archived, conduce_id").order("id", { ascending: true }));
  const byGuia = new Map<string, any>(), byManual = new Map<string, any>();
  for (const p of (data ?? [])) {
    if (p.archived) continue;
    const g = cleanTracking(p.tracking_number); if (g) byGuia.set(g, p);
    const m = cleanTracking(p.tracking_manual); if (m) byManual.set(m, p);
  }

  return codes.map((code) => {
    const p = byGuia.get(code) ?? byManual.get(code);
    if (!p) return { code, matched: false };
    return {
      code, matched: true, pkgId: p.id, guia: p.tracking_number,
      customerCode: p.customer_code, customerName: p.customer_name,
      status: p.status, currentConduceId: p.conduce_id ?? null,
    };
  });
}

/**
 * Lye package ki matche yo ak yon Conduce (met conduce_id). JANM kreye Package.
 * Ak audit log. Package ki deja lye ak yon LÒT conduce yo skip (san ekrase).
 */
export async function linkPackagesToConduce(
  conduceId: string, conduceNumber: string, matches: ConduceMatch[], who = ""
): Promise<{ linked: number; alreadyElsewhere: number }> {
  const cibles = matches.filter((m) => m.matched && m.pkgId && m.currentConduceId !== conduceId);
  let linked = 0, alreadyElsewhere = 0, promus = 0;
  for (const m of cibles) {
    if (m.currentConduceId) { alreadyElsewhere++; continue; }   // deja nan yon lòt conduce — pa touche
    // STATUT OTOMATIK: nimewo conduce nan men nou = lo a rive an Ayiti.
    const patch: Record<string, unknown> = { conduce_id: conduceId };
    if (shouldPromoteOnConduce(m.status)) { patch.status = CONDUCE_ARRIVAL_STATUS; promus++; }
    await supabase.from("packages").update(patch).eq("id", m.pkgId!);
    linked++;
  }
  if (linked > 0) {
    await supabase.from("conduces").update({ updated_at: new Date().toISOString() }).eq("id", conduceId);
    await logAction("Import Conduce",
      `Conduce ${conduceNumber} : ${linked} colis liés, ${promus} passés en "${CONDUCE_ARRIVAL_STATUS}"`, "", "");
  }
  // Bon de remise pou chak vil touswit apre koli yo antre nan Conduce a.
  if (linked > 0) await createBonsForConduce(conduceId).catch((error) => console.error("[bons conduce]", error));
  return { linked, alreadyElsewhere };
}

/**
 * Import Excel espesifik CONDUCE (soti nan "Exportar XLS" sou paj MCPACK Conduce a).
 * Menm règ ak /api/ingest-conduce (Extension): si koli a egziste deja (pa Guía),
 * li lye ak Conduce a; si li pa egziste, li KREYE l (sous se yon Excel estriktire
 * MCPACK, done fyab — pa yon devinèt). Office Conduce a mete ajou ak "Oficina".
 * JANM doublon Package (Single Source of Truth).
 */
export async function importConduceExcelRows(
  conduceId: string, conduceNumber: string,
  rows: { guia: string; tracking_number: string; customer_code: string; customer_name: string;
           office: string; weight: number; content: string; quantity: number; is_special?: boolean; special_reason?: string }[],
  who = ""
): Promise<{ created: number; updated: number; linked: number; special: number; totalWeight: number; skipped: number; conflicts: Record<string, number>; bons: { destination: string; package_count: number }[] }> {
  // UN SEUL appel : la base importe TOUTES les lignes dans une seule transaction
  // (supabase/20261023_import_conduce_rows.sql). Avant, chaque colis partait
  // séparément depuis le navigateur ; une coupure arrêtait l'import à mi-chemin
  // (Conduce 15640 : 22 colis sur 58).
  const rpc = await supabase.rpc("import_conduce_rows", { p_conduce_id: conduceId, p_rows: rows, p_who: who });
  if (!rpc.error) {
    const r = rpc.data as { created: number; updated: number; linked: number; special: number; total_weight: number; rows: number; skipped?: number; conflicts?: Record<string, number> };
    // Contrôle : la base doit avoir traité autant de lignes que le fichier.
    if (Number(r.rows) !== rows.length) throw new Error(`Import incomplet : ${r.rows} lignes traitées sur ${rows.length}.`);
    const skipped = Number(r.skipped) || 0;
    const bons = await createBonsForConduce(conduceId).catch((error) => { console.error("[bons conduce]", error); return []; });
    return { created: r.created, updated: r.updated, linked: r.linked, special: r.special, totalWeight: Number(r.total_weight) || 0,
      skipped, conflicts: r.conflicts ?? {}, bons };
  }
  // Fonction absente (ancienne base) : on garde l'ancien chemin. Toute autre erreur est remontée,
  // rien n'a été modifié (transaction annulée).
  if (!/import_conduce_rows|function|schema cache/i.test(rpc.error.message ?? "")) throw new Error(rpc.error.message);

  let created = 0, updated = 0, linked = 0, skipped = 0;
  const conflicts: Record<string, number> = {};
  const special = rows.filter((row) => row.is_special).length;
  let officeSeen = "";
  const now = new Date().toISOString();

  for (const r of rows) {
    if (!r.guia) continue;
    if (r.office && !officeSeen) officeSeen = r.office;

    const { data: existing } = await supabase.from("packages")
      .select("id, conduce_id, tracking_manual, status, invoice_id, mcpack_data").eq("tracking_number", r.guia).maybeSingle();

    if (existing && existing.conduce_id && existing.conduce_id !== conduceId) {
      // Déjà manifesté dans une autre Conduce : il y reste (incident 18002 / 18327).
      const other = await getConduceById(existing.conduce_id).catch(() => null);
      const key = other?.conduce_number ?? "?";
      conflicts[key] = (conflicts[key] ?? 0) + 1;
      skipped++;
      continue;
    }
    if (existing) {
      const patch: Record<string, unknown> = {};
      const existingMetadata = (existing.mcpack_data ?? {}) as Record<string, string>;
      const isManualSpecial = existingMetadata[SPECIAL_PACKAGE_SOURCE] === "manual";
      if (existing.conduce_id !== conduceId) { patch.conduce_id = conduceId; linked++; }
      // STATUT OTOMATIK -> CONDUCE_ARRIVAL_STATUS (jamè an aryè)
      if (shouldPromoteOnConduce(existing.status, existing.invoice_id)) {
        patch.status = CONDUCE_ARRIVAL_STATUS;
      }
      if (r.tracking_number && !existing.tracking_manual) patch.tracking_manual = r.tracking_number;
      if (r.weight) patch.weight = r.weight;
      if (r.content) patch.content = r.content;
      if (r.is_special && !isManualSpecial) {
        patch.mcpack_data = {
          ...existingMetadata,
          [SPECIAL_PACKAGE_FLAG]: "true",
          [SPECIAL_PACKAGE_REASON]: r.special_reason || "Note ADIC. signalée dans la ligne Excel.",
          [SPECIAL_PACKAGE_SOURCE]: "mcpack",
        };
      } else if (!r.is_special && !isManualSpecial && existingMetadata[SPECIAL_PACKAGE_FLAG] === "true") {
        // Yon re-enpòtasyon Conduce se referans lan: si ADIC. vin vid/`--`,
        // retire ansyen drapo a olye li kontinye bay yon fo colis spécial.
        const metadata = { ...((existing.mcpack_data ?? {}) as Record<string, string>) };
        delete metadata[SPECIAL_PACKAGE_FLAG];
        delete metadata[SPECIAL_PACKAGE_REASON];
        delete metadata[SPECIAL_PACKAGE_SOURCE];
        patch.mcpack_data = metadata;
      }
      if (Object.keys(patch).length) await supabase.from("packages").update(patch).eq("id", existing.id);
      updated++;
    } else {
      await supabase.from("packages").insert({
        tracking_number: r.guia, tracking_manual: r.tracking_number || "",
        customer_code: r.customer_code, customer_name: r.customer_name || r.customer_code,
        weight: r.weight || 0, content: r.content || "", quantity: r.quantity || 1,
        status: CONDUCE_ARRIVAL_STATUS, conduce_id: conduceId,
        received_at: now, received_method: "Import Conduce Excel", src_extension: true,
        mcpack_data: r.is_special ? {
          [SPECIAL_PACKAGE_FLAG]: "true",
          [SPECIAL_PACKAGE_REASON]: r.special_reason || "Note ADIC. signalée dans la ligne Excel.",
          [SPECIAL_PACKAGE_SOURCE]: "mcpack",
        } : {}
      });
      created++; linked++;
    }
  }

  const patchConduce: Record<string, unknown> = { updated_at: now };
  if (officeSeen) patchConduce.office = officeSeen;
  await supabase.from("conduces").update(patchConduce).eq("id", conduceId);

  const totalWeight = rows.reduce((s, r) => s + (r.weight || 0), 0);
  await logAction("Import Conduce · Excel",
    `Conduce ${conduceNumber} : ${created} créés, ${updated} mis à jour/liés, ${rows.length} colis dont ${special} spécial(aux), ${totalWeight.toFixed(2)} lb · par ${who}`,
    "", "");
  // Bon de remise pou chak vil, touswit apre koli yo antre nan Conduce a.
  // Kanal apa: yon echèk isit la pa anile enpòtasyon an (pwogram 10 minit la ap pran l).
  const bons = await createBonsForConduce(conduceId).catch((error) => { console.error("[bons conduce]", error); return []; });
  return { created, updated, linked, special, totalWeight, skipped, conflicts, bons };
}

export interface FactureMatch {
  tracking: string;
  weight?: number;
  source: "pdf" | "image" | "text";
  matched: boolean;
  pkgId?: string;
  guia?: string;            // Tracking ID (tracking_number) koli matche a
  customerCode?: string;
  customerName?: string;
  status?: string;
  pkgWeight?: number;       // pou imèl
  content?: string;         // pou imèl
  alreadyDisponible?: boolean;
}

/**
 * Match Tracking Number fakti yo ak koli yo (pa tracking_manual).
 * READ-ONLY — pa chanje anyen. Retounen matched + non identifiés (pwen #6a, #9).
 */
export async function matchFactureTrackings(
  items: { value: string; weight?: number; source: "pdf" | "image" | "text" }[]
): Promise<FactureMatch[]> {
  const data = await fetchAllRows<any>(() => supabase.from("packages")
    .select("id, tracking_number, tracking_manual, customer_code, customer_name, status, archived, weight, content").order("id", { ascending: true }));
  const index = new Map<string, any>();
  for (const p of (data ?? [])) {
    if (p.archived) continue;
    const key = cleanTracking(p.tracking_manual);
    if (key) index.set(key, p);
  }
  return items.map((it) => {
    const key = cleanTracking(it.value);
    const p = key ? index.get(key) : null;
    if (!p) return { tracking: it.value, weight: it.weight, source: it.source, matched: false };
    return {
      tracking: it.value, weight: it.weight, source: it.source, matched: true,
      pkgId: p.id, guia: p.tracking_number, customerCode: p.customer_code,
      customerName: p.customer_name, status: p.status,
      pkgWeight: Number(p.weight) || 0, content: p.content || "",
      alreadyDisponible: p.status === "Disponible" || p.status === "Facturé"
    };
  });
}

/**
 * VALIDE import facture (pwen #6b) — mete koli matche yo "Disponible".
 * SAN imèl (imèl se etap #6c apa). Sèlman koli ki PA deja Disponible/Facturé.
 * Ak audit log + pwen restorasyon (undo).
 */
export async function commitFactureDisponible(
  matches: { pkgId?: string; matched: boolean; alreadyDisponible?: boolean; tracking: string; guia?: string; customerCode?: string }[]
): Promise<{ batchId: string; updated: number; skipped: number }> {
  const now = new Date().toISOString();
  const batchId = "FACT-" + Date.now().toString(36).toUpperCase();
  const cibles = matches.filter((m) => m.matched && m.pkgId && !m.alreadyDisponible);
  let updated = 0; const undo: any[] = [];

  for (const m of cibles) {
    const { data: before } = await supabase.from("packages")
      .select("id, status, received_method, received_at").eq("id", m.pkgId!).maybeSingle();
    if (!before) continue;
    // pa fè yon Livré rekile
    if (before.status === "Livré" || before.status === "Facturé" || before.status === "Disponible") continue;
    await supabase.from("packages").update({
      status: "Disponible",
      received_method: "Import Facture",
      src_facture: true,
      received_at: before.received_at ?? new Date().toISOString()
    }).eq("id", m.pkgId!);
    updated++;
    undo.push({ id: before.id, status: before.status,
      received_method: before.received_method ?? "", received_at: before.received_at ?? null });
    await logAction("Import Facture → Disponible",
      `${m.guia || "·"} | Tracking:${m.tracking} | "${before.status}" → "Disponible"`,
      m.guia || "", m.customerCode || "");
  }

  if (undo.length) await closeBonsForPackages(undo.map((row) => row.id));
  await supabase.from("import_batches").insert({
    batch_id: batchId, kind: "Import Facture", items_count: updated, undo_data: undo
  });
  await logAction("Import Facture",
    `Lot ${batchId} : ${updated} colis → Disponible`, batchId, "");

  return { batchId, updated, skipped: matches.filter((m) => m.matched).length - updated };
}

/** Archive yon koli (pwen #4 — koli pa janm efase, done rete nan baz la) */
export async function archivePackage(id: string, by = ""): Promise<void> {
  const { error } = await supabase.from("packages")
    .update({ archived: true, archived_at: new Date().toISOString(), archived_by: by })
    .eq("id", id);
  if (error) throw error;
}
export async function unarchivePackage(id: string): Promise<void> {
  const { error } = await supabase.from("packages")
    .update({ archived: false, archived_at: null })
    .eq("id", id);
  if (error) throw error;
}

/** Foto de Preuve (Faz 3) — sove foto koli a, lye pèmanan ak koli a + audit. */
export async function savePackageProofPhoto(
  pkgId: string, file: File, who = ""
): Promise<{ ok: boolean; url: string }> {
  const url = await uploadScanPhoto(file);
  if (!url) return { ok: false, url: "" };
  const now = new Date().toISOString();
  const { data: before } = await supabase.from("packages")
    .select("tracking_number, customer_code").eq("id", pkgId).maybeSingle();
  const { error } = await supabase.from("packages")
    .update({ proof_photo_url: url, proof_photo_at: now, proof_photo_by: who }).eq("id", pkgId);
  if (error) return { ok: false, url: "" };
  await logAction("Photo Preuve",
    `Photo de réception enregistrée${before?.tracking_number ? "" + before.tracking_number : ""} | photo:${url}`,
    before?.tracking_number ?? "", before?.customer_code ?? "");
  return { ok: true, url };
}

/** Anrejistre yon sesyon Réception (Mode Entrepôt) nan Journal — pwen: rapò/audit. */
export async function logReceptionSession(r: {
  scanned: number; found: number; validated: number; already: number; notfound: number;
  seconds: number; who: string;
}): Promise<void> {
  const avg = r.scanned ? (r.seconds / r.scanned).toFixed(2) : "0";
  await logAction("Réception Entrepôt",
    `${r.validated} validés / ${r.scanned} scannés | trouvés:${r.found} déjà:${r.already} introuvables:${r.notfound} | ` +
    `durée:${Math.round(r.seconds)}s | moy:${avg}s/colis`, "", "");
}

// ============ SCANNER DE RÉCEPTION MCPACK (Faz 1) ============

export type ScanOutcome = "found" | "already" | "not_found";
export interface ScanResult {
  outcome: ScanOutcome;
  code: string;           // sa scanner a li
  pkg?: Pkg;
}

/**
 * Chèche yon koli depi yon kòd scanne (Barcode/QR/WR/Tracking Number).
 * READ-ONLY — pa modifye anyen. Chèche pa Guía (tracking_number) OSWA tracking_manual.
 */
export async function findPackageByScan(rawCode: string): Promise<ScanResult> {
  const code = cleanTracking(rawCode);
  if (!code) return { outcome: "not_found", code: rawCode };

  // 1) Chèche pa Guía (Tracking ID WR) — kle prensipal
  let { data } = await supabase.from("packages").select("*")
    .ilike("tracking_number", code).limit(1);
  // 2) Si pa jwenn, chèche pa Tracking Number transpòtè
  if (!data || !data.length) {
    const r = await supabase.from("packages").select("*").ilike("tracking_manual", code).limit(1);
    data = r.data;
  }
  if (!data || !data.length) return { outcome: "not_found", code: rawCode };

  const pkg = asNum(data[0], ["weight", "fob", "price_usd", "tax_usd", "total_usd", "price_htg", "tax_htg", "total_htg"]) as Pkg;
  if (pkg.verified) return { outcome: "already", code: rawCode, pkg };
  return { outcome: "found", code: rawCode, pkg };
}

/**
 * VERIFYE yon koli nan resepsyon (apre CONFIRMER).
 * SEKIRITE: modifye SÈLMAN statut + verified + badge. JANM pri/pwa/tracking/kliyan.
 * Statut -> "En route vers agence" (si pa deja pi lwen). Ak audit log.
 */
export async function verifyPackageReception(
  pkgId: string, scannerLabel = "Caméra", who = ""
): Promise<{ ok: boolean; status: string }> {
  const { data: before } = await supabase.from("packages")
    .select("id, status, tracking_number, customer_code, verified, received_at").eq("id", pkgId).maybeSingle();
  if (!before) return { ok: false, status: "" };
  if (before.verified) return { ok: false, status: before.status };

  // Scan physique = arrivée en Haïti ; c'est le manifeste qui met « En route vers agence ».
  const advance = canAdvanceTo(SCAN_ARRIVAL_STATUS, before.status);
  const newStatus = advance ? SCAN_ARRIVAL_STATUS : before.status;
  const now = new Date().toISOString();

  const patch: Record<string, unknown> = {
    verified: true, verified_at: now, verified_by: who, verified_scanner: scannerLabel,
    src_caribe: true, received_method: "Scanner Réception",
    received_at: before.received_at ?? now
  };
  if (advance) patch.status = SCAN_ARRIVAL_STATUS;

  const { error } = await supabase.from("packages").update(patch).eq("id", pkgId);
  if (error) return { ok: false, status: before.status };

  await logAction("Vérification Scanner",
    `${before.tracking_number} vérifié (${scannerLabel}) | "${before.status}" → "${newStatus}"`,
    before.tracking_number, before.customer_code);
  return { ok: true, status: newStatus };
}

// ============ ARRIVÉES EN HAÏTI + ÉTIQUETTES ============

/** Colis vu par la page d'arrivée : de quoi l'afficher et imprimer son étiquette. */
export interface ArrivalRow {
  id: string; tracking_number: string; tracking_manual: string; customer_code: string; customer_name: string;
  weight: number; status: string; invoice_id: string | null; city: string;
}
const ARRIVAL_COLUMNS = "id, tracking_number, tracking_manual, customer_code, customer_name, weight, status, invoice_id, archived";

async function withClientCity(rows: Array<Record<string, any>>): Promise<ArrivalRow[]> {
  const codes = Array.from(new Set(rows.map((r) => String(r.customer_code ?? "").trim()).filter(Boolean)));
  const cityByCode = new Map<string, string>();
  if (codes.length) {
    const { data, error } = await supabase.from("clients").select("customer_code, city, ville:villes(name)").in("customer_code", codes);
    if (error) throw error;
    for (const c of (data ?? []) as Array<{ customer_code: string; city: string | null; ville: { name: string } | { name: string }[] | null }>) {
      const ville = Array.isArray(c.ville) ? c.ville[0] : c.ville;
      cityByCode.set(String(c.customer_code).trim(), String(ville?.name || c.city || "").trim());
    }
  }
  return rows.map((r) => ({
    id: String(r.id), tracking_number: String(r.tracking_number ?? ""), tracking_manual: String(r.tracking_manual ?? ""),
    customer_code: String(r.customer_code ?? ""), customer_name: String(r.customer_name ?? ""),
    weight: Number(r.weight) || 0, status: String(r.status ?? ""), invoice_id: r.invoice_id ?? null,
    city: cityByCode.get(String(r.customer_code ?? "").trim()) ?? "",
  }));
}

/** Recherche par code scanné : n° WR (Guía), puis n° de suivi du transporteur. */
export async function findArrivalByScan(rawCode: string): Promise<ArrivalRow | null> {
  const code = cleanTracking(rawCode);
  if (!code) return null;
  let { data, error } = await supabase.from("packages").select(ARRIVAL_COLUMNS).ilike("tracking_number", code).limit(1);
  if (error) throw error;
  if (!data?.length) {
    ({ data, error } = await supabase.from("packages").select(ARRIVAL_COLUMNS).ilike("tracking_manual", code).limit(1));
    if (error) throw error;
  }
  if (!data?.length) return null;
  return (await withClientCity(data as Array<Record<string, any>>))[0];
}

/** Colis à réimprimer (étiquette) par identifiant. */
export async function getArrivalRows(ids: string[]): Promise<ArrivalRow[]> {
  if (!ids.length) return [];
  const { data, error } = await supabase.from("packages").select(ARRIVAL_COLUMNS).in("id", ids);
  if (error) throw error;
  return withClientCity((data ?? []) as Array<Record<string, any>>);
}

/**
 * Scan d'arrivée validé : les colis passent « Arrivé en Haïti ».
 * Un colis déjà plus loin (en route, disponible, facturé, livré) n'est jamais touché.
 */
export async function markArrivedInHaiti(ids: string[], who = ""): Promise<{ updated: number; skipped: number }> {
  const unique = Array.from(new Set(ids.filter(Boolean)));
  if (!unique.length) return { updated: 0, skipped: 0 };
  const { data, error } = await supabase.from("packages").select("id, status, invoice_id, received_at").in("id", unique);
  if (error) throw error;
  const now = new Date().toISOString();
  const targets = (data ?? []).filter((p: any) => canAdvanceTo(SCAN_ARRIVAL_STATUS, p.status, p.invoice_id));
  let updated = 0;
  for (const p of targets as Array<{ id: string; received_at: string | null }>) {
    const { data: rows, error: upError } = await supabase.from("packages").update({
      status: SCAN_ARRIVAL_STATUS, verified: true, verified_at: now, verified_by: who,
      src_caribe: true, received_at: p.received_at ?? now,
    }).eq("id", p.id).select("id");
    if (upError) throw upError;
    if (rows?.length) updated++;
  }
  await logAction("Arrivée en Haïti (scan)",
    `${updated} colis passés en "${SCAN_ARRIVAL_STATUS}", ${unique.length - updated} déjà plus loin · par ${who || "staff"}`, "", "");
  return { updated, skipped: unique.length - updated };
}

export async function getClientPackages(code: string): Promise<Pkg[]> {
  const { data, error } = await supabase
    .from("packages").select("*").eq("customer_code", code)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map((p) =>
    asNum(p, ["weight", "price_usd", "tax_usd", "total_usd", "price_htg", "tax_htg", "total_htg"]))
    .filter((p: Pkg) => !p.archived) as Pkg[];
}
/** Anrejistre pri a an USD epi kalkile ekivalan HTG ak taux aktyèl la */
export async function updatePackagePrice(id: string, priceUsd: number, taxUsd: number, rate: number): Promise<void> {
  const { error } = await supabase.from("packages").update({
    price_usd: priceUsd, tax_usd: taxUsd,
    price_htg: round2(priceUsd * rate), tax_htg: round2(taxUsd * rate)
  }).eq("id", id);
  if (error) throw error;
}

/**
 * PRIX D'UN COLIS SPÉCIAL fixé par l'administrateur (fiche client). Le prix est
 * gardé dans mcpack_data et recopié dans price_usd : le client le voit tout de
 * suite, l'agence peut remettre le colis, la facture le reprend. null = retirer.
 * Un colis déjà facturé n'est jamais modifié.
 */
export async function setSpecialPackagePrice(ids: string[], price: number | null): Promise<number> {
  if (price !== null && (!Number.isFinite(price) || price < 0)) throw new Error("Prix invalide.");
  const { data, error } = await supabase.from("packages")
    .select("id, tracking_number, customer_code, invoice_id, status, content, mcpack_data").in("id", ids);
  if (error) throw error;
  const rate = await getUsdRate();
  let n = 0;
  for (const pkg of (data ?? []) as Array<{ id: string; tracking_number: string; customer_code: string; invoice_id: string | null; status: string; content: string | null; mcpack_data: Record<string, string> | null }>) {
    if (pkg.invoice_id || pkg.status === "Livré" || !specialPackageInfo(pkg).isSpecial) continue;
    const metadata = withSpecialPrice(pkg.mcpack_data, price);
    const priceUsd = price === null ? 0 : round2(price);
    const res = await supabase.from("packages")
      .update({ mcpack_data: metadata, price_usd: priceUsd, price_htg: round2(priceUsd * rate) }).eq("id", pkg.id);
    if (res.error) throw res.error;
    n++;
  }
  const first = (data ?? [])[0] as { tracking_number?: string; customer_code?: string } | undefined;
  await logAction("Prix colis spécial", `${price === null ? "Prix retiré" : `Prix ${round2(price).toFixed(2)} USD`} · ${n} colis`, String(first?.tracking_number ?? ""), String(first?.customer_code ?? ""));
  return n;
}

/**
 * Marquage manuel d'un colis spécial. Les métadonnées restent dans `mcpack_data`
 * afin que le signe, la raison et le prix de facture restent synchronisés dans
 * les vues admin, employé, client et point de retrait.
 */
export async function markPackageSpecial(
  id: string,
  kind: ManualSpecialPackageKind,
  note: string,
  who = ""
): Promise<Record<string, string>> {
  const { data: pkg, error: readError } = await supabase.from("packages")
    .select("id, tracking_number, customer_code, invoice_id, status, mcpack_data").eq("id", id).maybeSingle();
  if (readError) throw readError;
  if (!pkg) throw new Error("Colis introuvable.");
  if (pkg.invoice_id) throw new Error("Colis déjà facturé : annulez d'abord la facture.");
  if (pkg.status === "Livré") throw new Error("Colis déjà remis : il ne se modifie plus.");
  const metadata = withManualSpecialPackageMetadata(
    (pkg.mcpack_data ?? {}) as Record<string, string>, kind, note
  );
  // Un colis devenu spécial perd son prix au poids : son prix est celui fixé par l'administrateur.
  const priceUsd = specialPriceOf({ mcpack_data: metadata }) ?? 0;
  const rate = await getUsdRate();
  // Garde dans la mise à jour elle-même : un colis facturé ou remis entre-temps n'est pas touché.
  const { data: changed, error } = await supabase.from("packages")
    .update({ mcpack_data: metadata, price_usd: priceUsd, price_htg: round2(priceUsd * rate) })
    .eq("id", id).is("invoice_id", null).neq("status", "Livré").select("id");
  if (error) throw error;
  if (!changed?.length) throw new Error("Colis déjà facturé ou remis : il ne se modifie plus.");
  await logAction(
    "Colis spécial",
    `${kind}${String(note ?? "").trim() ? ` · ${String(note).trim()}` : ""}`,
    String(pkg.tracking_number ?? ""), String(pkg.customer_code ?? "")
  );
  return metadata;
}

export async function setPackageStatus(id: string, status: string): Promise<void> {
  const { error } = await supabase.from("packages").update({ status }).eq("id", id);
  if (error) throw error;
}
/** Admin SÈLMAN: mete menm statut entèn nan sou plizyè koli alafwa */
/**
 * Chanje statut koli yo. Pou « Livré », nou make tou dat remiz la ak moun ki
 * remèt yo (delivered_at / delivered_by): koli yo remèt ansanm fòme yon sèl
 * TICKET DE REMISE. Retounen `delivered_at` la (oswa null) pou louvri ticket la.
 * Kolòn yo soti nan migrasyon apa: si youn manke, operasyon an kontinye san li.
 */
const BEFORE_AVAILABLE_STATUSES = ["Reçu à Miami", "En préparation", "En transit", "Arrivé en Haïti", "En route vers agence"];

/**
 * Rouvre les Bons de remise « reçus » dont des colis viennent d'être remis en
 * arrière. Sans cela le Bon restait marqué reçu : il disparaissait de la liste
 * « Disponible » et l'agence ne pouvait plus le confirmer → colis introuvables.
 */
async function reopenBonsForPackages(ids: string[]): Promise<void> {
  const { data: rows, error } = await supabase.from("packages").select("bon_remise_id").in("id", ids).not("bon_remise_id", "is", null);
  if (error) throw error;
  const bonIds = Array.from(new Set((rows ?? []).map((r: { bon_remise_id: string | null }) => String(r.bon_remise_id)).filter(Boolean)));
  if (!bonIds.length) return;
  const { data: reopened, error: reopenError } = await supabase.from("bons_remise")
    .update({ received_at: null, received_by: null }).in("id", bonIds).not("received_at", "is", null).select("bon_number");
  if (reopenError) throw new Error(`Statut corrigé, mais le Bon de remise n'a pas pu être rouvert : ${reopenError.message}`);
  if (reopened?.length) {
    await logAction("Bon de remise rouvert",
      `${reopened.map((b: { bon_number: string }) => b.bon_number).join(", ")} · colis remis avant « Disponible » (correction)`, "", "");
  }
}

/** Statuts « déjà à l'agence ou plus loin » : un colis ainsi n'est plus à pointer. */
const AT_AGENCY_STATUSES = ["Disponible", "Facturé", "Livré"];

/**
 * Quand l'administration rend des colis « Disponible » (ou plus loin), le
 * Bordereau de livraison qui les contient est fermé dès que TOUS ses colis
 * sont à l'agence : l'agent ne le voit plus « à pointer ». S'il reste des
 * colis à recevoir, le bordereau reste ouvert pour ceux-là seulement.
 * Une erreur ici ne doit jamais annuler le changement de statut déjà fait.
 */
async function closeBonsForPackages(ids: string[]): Promise<void> {
  try {
    const { data: rows } = await supabase.from("packages").select("bon_remise_id").in("id", ids).not("bon_remise_id", "is", null);
    const bonIds = Array.from(new Set((rows ?? []).map((r: { bon_remise_id: string | null }) => String(r.bon_remise_id)).filter(Boolean)));
    if (!bonIds.length) return;
    const { data: open } = await supabase.from("bons_remise").select("id, bon_number").in("id", bonIds).is("received_at", null);
    const closed: string[] = [];
    for (const bon of (open ?? []) as Array<{ id: string; bon_number: string }>) {
      const { data: parcels, error } = await supabase.from("packages").select("status").eq("bon_remise_id", bon.id);
      if (error || !parcels?.length) continue;
      if (!parcels.every((p: { status: string }) => AT_AGENCY_STATUSES.includes(p.status))) continue;
      const { error: closeError } = await supabase.from("bons_remise")
        .update({ received_at: new Date().toISOString(), received_by: "Administration" }).eq("id", bon.id).is("received_at", null);
      if (!closeError) closed.push(bon.bon_number);
    }
    if (closed.length) await logAction("Bordereau fermé par l'administration", `${closed.join(", ")} · tous les colis sont à l'agence`, "", "");
  } catch (error) {
    console.error("[closeBonsForPackages]", error);
  }
}

export async function setPackagesStatus(ids: string[], status: string): Promise<string | null> {
  if (!ids.length) return null;
  const result = await applyPackagesStatus(ids, status);
  if (AT_AGENCY_STATUSES.includes(status)) await closeBonsForPackages(ids);
  return result;
}

async function applyPackagesStatus(ids: string[], status: string): Promise<string | null> {
  if (status !== "Livré") {
    const { data, error } = await supabase.from("packages")
      .update({ status }).in("id", ids).select("id");
    if (error) throw error;
    // Yon update ki pa afekte okenn liy (filtre perimé, RLS ki bloke an silans…)
    // pa dwe parèt kòm siksè: san sa, ekran an montre "fini" pandan baz la pa chanje.
    if ((data ?? []).length !== ids.length) {
      throw new Error(`Statut non mis à jour pour ${ids.length - (data ?? []).length} colis sur ${ids.length}.`);
    }
    // Un colis qui redevient « avant Disponible » (correction d'erreur) ne doit
    // jamais rester coincé : son Bon de remise est rouvert pour que l'agence
    // (ou le bouton « Disponible ») puisse le traiter à nouveau.
    if (BEFORE_AVAILABLE_STATUSES.includes(status)) await reopenBonsForPackages(ids);
    return null;
  }
  const deliveredAt = new Date().toISOString();
  let deliveredBy = "";
  try {
    const { data } = await supabase.auth.getUser();
    if (data.user) {
      const { data: s } = await supabase.from("staff")
        .select("prenom, nom, username, role").eq("auth_user_id", data.user.id).maybeSingle();
      if (s) deliveredBy = `${[s.prenom, s.nom].filter(Boolean).join(" ") || s.username || "STANDA"} · ${s.role === "admin" ? "Administration" : "Employé"}`;
    }
  } catch { /* nom facultatif : la remise reste enregistrée */ }
  const missing = (error: { message?: string } | null, column: string) =>
    Boolean(error?.message?.toLowerCase().includes(column));
  const patches: Record<string, string>[] = [
    { status, delivered_at: deliveredAt, delivered_by: deliveredBy },
    { status, delivered_at: deliveredAt },
    { status }
  ];
  for (const patch of patches) {
    const { data, error } = await supabase.from("packages").update(patch).in("id", ids).select("id");
    if (!error) {
      // Menm gad ki anwo a: 0 liy afekte pa dwe parèt kòm yon remiz reyisi.
      if ((data ?? []).length !== ids.length) {
        throw new Error(`Statut "Livré" non appliqué à ${ids.length - (data ?? []).length} colis sur ${ids.length}.`);
      }
      return "delivered_at" in patch ? deliveredAt : null;
    }
    if (!missing(error, "delivered_by") && !missing(error, "delivered_at")) throw error;
  }
  return null;
}
/** Konpatibilite: rakousi pou "Disponible" */
export async function markDisponible(ids: string[]): Promise<void> {
  await setPackagesStatus(ids, "Disponible");
}
/** Tracking Number (transpòtè) — admin antre l manyèlman; sync pa janm ranplase l */
export async function saveTrackingManual(id: string, tracking_manual: string): Promise<void> {
  const { error } = await supabase.from("packages")
    .update({ tracking_manual: tracking_manual.trim() }).eq("id", id);
  if (error) throw error;
}

export async function deletePackage(id: string): Promise<void> {
  const { error } = await supabase.from("packages").delete().eq("id", id);
  if (error) throw error;
}

// ================= SYNC MCPACK =================
export interface SyncPreview {
  /** Koli ki deja nan sistèm nan: sync mete ajou statut MCPACK yo SÈLMAN
      (li pa manyen statut entèn, pri, ni Tracking Number manyèl la). */
  existingStatusRows: { tracking_number: string; status_raw: string }[];
  totalRows: number;
  newRows: McpackRow[];
  existing: number;
  newClientCodes: string[];
  errors: number;
}

/** Konpare fichye a ak bazdone a SAN anrejistre anyen (preview) */
export async function previewSync(rows: McpackRow[]): Promise<SyncPreview> {
  const trackings = rows.map((r) => r.tracking_number);
  const { data: exist, error } = await supabase
    .from("packages").select("tracking_number").in("tracking_number", trackings);
  if (error) throw error;
  const existSet = new Set((exist ?? []).map((e) => e.tracking_number));

  const seen = new Set<string>();
  const newRows: McpackRow[] = [];
  let existing = 0;
  const existingStatusRows: { tracking_number: string; status_raw: string }[] = [];
  for (const r of rows) {
    if (existSet.has(r.tracking_number) || seen.has(r.tracking_number)) {
      existing++;
      if (existSet.has(r.tracking_number) && r.status_raw?.trim())
        existingStatusRows.push({ tracking_number: r.tracking_number, status_raw: r.status_raw.trim() });
      continue;
    }
    seen.add(r.tracking_number);
    newRows.push(r);
  }

  const codes = Array.from(new Set(newRows.map((r) => r.customer_code).filter(Boolean)));
  let newClientCodes: string[] = [];
  if (codes.length) {
    const { data: cs } = await supabase.from("clients").select("customer_code").in("customer_code", codes);
    const have = new Set((cs ?? []).map((c) => c.customer_code));
    newClientCodes = codes.filter((c) => !have.has(c));
  }

  return { totalRows: rows.length, newRows, existing, existingStatusRows, newClientCodes, errors: 0 };
}

/** Valide importation: kreye kliyan ki manke yo + antre nouvo koli yo + log */
export async function commitSync(
  preview: SyncPreview, filename: string, autoPricing: boolean
): Promise<ImportLog> {
  // Enfo tarif chak kliyan (vil + tip kont). Nouvo kliyan poko gen vil.
  const tarifMap = autoPricing ? await getClientTarifMap() : new Map<string, ClientTarifInfo>();
  const rate = autoPricing ? await getUsdRate() : 0;
  // 1) Nouvo kliyan (stub — w ap konplete WhatsApp/pickup nan meni Clients)
  if (preview.newClientCodes.length) {
    const byCode = new Map(preview.newRows.map((r) => [r.customer_code, r.customer_name]));
    const stubs = preview.newClientCodes.map((code) => ({
      customer_code: code, fullname: byCode.get(code) || code,
      import_new: true   // ti boul wouj + "Nouveau client" sou paj akèy la
    }));
    const opts = { onConflict: "customer_code", ignoreDuplicates: true };
    let { error } = await supabase.from("clients").upsert(stubs, opts);
    // Migrasyon import_new poko aplike: enpòtasyon an pa dwe janm bloke pou sa.
    if (error && /import_new/.test(error.message ?? "")) {
      ({ error } = await supabase.from("clients").upsert(stubs.map(({ import_new: _x, ...s }) => s), opts));
    }
    if (error) throw error;
  }

  // 2) Nouvo koli
  if (preview.newRows.length) {
    const { error } = await supabase.from("packages").upsert(
      preview.newRows.map((r) => {
        const info = tarifMap.get(r.customer_code);
        const metadata = withSpecialPackageMetadata(r.content, r.extra ?? {});
        // Colis spécial : aucun prix au poids, l'administrateur fixe son prix.
        const p = autoPricing && info && !specialPackageInfo({ content: r.content, mcpack_data: metadata }).isSpecial
          ? computePrice(r.weight, info.account_type, info.ville)
          : null;
        return {
          tracking_number: r.tracking_number,
          customer_code: r.customer_code,
          customer_name: r.customer_name,
          weight: r.weight,
          quantity: r.quantity,
          content: r.content,
          created_date: r.created_date,
          mcpack_data: metadata,
          fob: r.fob || 0,
          tracking_manual: "",                       // admin antre l manyèlman — sync pa janm efase l
          status_mcpack: r.status_raw?.trim() || "", // statut MCPACK orijinal (enfòmatif)
          // Statut ENTÈN: se admin sèlman ki chanje l apre. Nouvo koli antre "Reçu à Miami".
          status: "Reçu à Miami",
          price_usd: p?.price ?? 0,
          tax_usd: p?.tax ?? 0,
          price_htg: p ? round2(p.price * rate) : 0,
          tax_htg: p ? round2(p.tax * rate) : 0
        };
      }),
      { onConflict: "tracking_number", ignoreDuplicates: true }
    );
    if (error) throw error;
  }

  // 2b) Koli ki egziste deja: mete ajou statut MCPACK orijinal la SÈLMAN.
  //     (Statut entèn, pri, tax, Tracking Number manyèl — sync PA manyen yo.)
  if (preview.existingStatusRows.length) {
    const byStatus = new Map<string, string[]>();
    for (const r of preview.existingStatusRows) {
      const list = byStatus.get(r.status_raw) ?? [];
      list.push(r.tracking_number);
      byStatus.set(r.status_raw, list);
    }
    for (const [statusRaw, trackings] of byStatus) {
      const { error } = await supabase.from("packages")
        .update({ status_mcpack: statusRaw })
        .in("tracking_number", trackings);
      if (error) throw error;
    }
  }

  // 3) Log importation an
  const log: ImportLog = {
    filename,
    total_rows: preview.totalRows,
    new_packages: preview.newRows.length,
    existing_packages: preview.existing,
    new_clients: preview.newClientCodes.length,
    errors: preview.errors
  };
  const { data, error } = await supabase.from("imports").insert(log).select().single();
  if (error) throw error;
  return data as ImportLog;
}

// ================= INVOICES =================
/** Opsyon fakti (montan admin chwazi yo + mòd). */
export interface InvoiceOptions {
  taxeFixe?: number;
  fraisDga?: number;
  discount?: number;
  mode?: "addition" | "small_control";
}

/** Une base mise à jour progressivement peut ne pas encore avoir une colonne récente.
 * On ne bloque jamais une facture correcte uniquement pour une date de traçabilité. */
function schemaIsMissingColumn(error: unknown, column: string): boolean {
  const issue = error as { message?: unknown; details?: unknown; hint?: unknown; code?: unknown } | null;
  const text = [issue?.message, issue?.details, issue?.hint, issue?.code]
    .map((value) => String(value ?? "").toLowerCase()).join(" ");
  return text.includes(column.toLowerCase()) && (
    text.includes("schema cache") || text.includes("column") || text.includes("does not exist") || text.includes("pgrst204")
  );
}

function databaseReason(error: unknown): string {
  const issue = error as { message?: unknown; details?: unknown; hint?: unknown } | null;
  return String(issue?.message ?? issue?.details ?? issue?.hint ?? "Erreur de base de données.")
    .replace(/\s+/g, " ").trim().slice(0, 220);
}

/**
 * Kreye fakti a APATI yon rezilta moteur finansye a (deja verifye).
 * Sa garanti pri/lb ak montan yo se EGZAKteman sa moteur la kalkile —
 * okenn rekalkil endepandan, okenn ansyen valè.
 */
export async function createInvoiceFromComputation(
  client: Client, comp: InvoiceComputation, rate: number,
  mode: "addition" | "small_control"
): Promise<Invoice> {
  const { inv, invoice_number } = await insertInvoiceRecord(supabase, client, comp, rate, mode);

  // JOURNAL FINANCIER (§9) + tras ARCHIVAGE
  const journalOrder = (comp.kind === "service_order")
    ? `Commande:${comp.orderPurchase} | FraisService:${comp.orderServiceFee} (${comp.orderFeeLabel}) | ` +
      `Acompte:${comp.orderDeposit} | BALANCE:${comp.balanceDue} USD | `
    : "";
  await logAction("Facturation",
    `${invoice_number} | Ville:${comp.ville} | Zone:${comp.zone} | Prix/LB:${comp.perLb} | ` +
    `Poids:${comp.totalWeight} | Total partiel:${comp.subtotal} | Taxe:${comp.taxeFixe} | ` +
    `DGA:${comp.fraisDga} | Discount:${comp.discount} | Mode:${mode} | ` + journalOrder +
    `TOTAL:${comp.totalUsd} USD | ` +
    `${comp.lines.length} colis "Disponible" → "Facturé" | Réf:${inv.id}`,
    invoice_number, client.customer_code);

  return asNum(inv, ["subtotal", "tax", "grand_total", "exchange_rate_used", "total_usd", "total_htg", "total_weight",
                     "order_purchase", "order_service_fee", "order_deposit", "balance_due"]) as Invoice;
}

/**
 * ANNULER une facture (koreksyon erè) — ADMIN sèlman (ak bouton « Annuler cette
 * facture » nan InvoiceDialog, anvan PDF la voye bay kliyan an).
 * Defèt TOUT sa fakti a te fè:
 *   • koli yo retounen "Disponible" (yo ka refakture)
 *   • invoice_id retire + pri/taks remete a zewo
 *   • liy fakti yo (invoice_items) efase
 *   • fakti a efase
 * Ak audit log konplè (montan, kliyan, konbyen koli).
 * Koli yo PA JANM efase — yo jis vin disponib ankò. Sèl eksepsyon: yon koli ki
 * deja « Livré » kenbe statut li (li pèdi sèlman lyen fakti a).
 */
export async function cancelInvoice(invoiceId: string): Promise<{ ok: boolean; restored: number; reason?: string }> {
  const { data: inv } = await supabase.from("invoices")
    .select("id, invoice_number, customer_code, customer_name, total_usd, pdf_path, pdf_url").eq("id", invoiceId).maybeSingle();
  if (!inv) return { ok: false, restored: 0, reason: "Facture introuvable." };

  // 1) Koli yo -> Disponible, san fakti, pri remete a zewo.
  //    EKSEPSYON: koli ki deja "Livré" kenbe statut yo (yo pa dwe rekile) —
  //    yo jis pèdi lyen fakti a pou yo ka refakture.
  const { data: pkgs } = await supabase.from("packages").select("id, status").eq("invoice_id", invoiceId);
  const list = pkgs ?? [];
  const restored = list.length;
  const zero = { invoice_id: null, price_usd: 0, tax_usd: 0, price_htg: 0, tax_htg: 0 };

  const livres = list.filter((p: any) => p.status === "Livré").map((p: any) => p.id);
  const autres = list.filter((p: any) => p.status !== "Livré").map((p: any) => p.id);

  if (autres.length) {
    const { error } = await supabase.from("packages")
      .update({ ...zero, status: "Disponible" }).in("id", autres);
    if (error) return { ok: false, restored: 0, reason: error.message };
  }
  if (livres.length) {
    const { error } = await supabase.from("packages").update(zero).in("id", livres);
    if (error) return { ok: false, restored: 0, reason: error.message };
  }

  // 2) Liy fakti + fakti a
  await supabase.from("invoice_items").delete().eq("invoice_id", invoiceId);
  const { error: e2 } = await supabase.from("invoices").delete().eq("id", invoiceId);
  if (e2) return { ok: false, restored, reason: e2.message };

  // 3) PDF ki nan Storage (pou pa kite lyen mouri)
  if (inv.pdf_path || inv.pdf_url) {
    try {
      const path = String(inv.pdf_path || inv.pdf_url).split("/invoices/").pop();
      if (path) await supabase.storage.from("invoices").remove([decodeURIComponent(path)]);
    } catch { /* PDF opsyonèl — pa bloke anilasyon an */ }
  }

  await logAction("Annulation Facture",
    `${inv.invoice_number} annulée | Client:${inv.customer_code} | Montant:${inv.total_usd} USD | ` +
    `${autres.length} colis remis en "Disponible"` +
    (livres.length ? ` | ${livres.length} colis déjà livrés, statut conservé` : ""),
    inv.invoice_number, inv.customer_code);

  return { ok: true, restored };
}

/**
 * MODIFIER une facture (ADMIN) — étape 1 : supprimer l'ancienne, avec les mêmes
 * gardes que l'espace Dokasav, vérifiées AU MOMENT de la suppression :
 *   • refus si paiement enregistré, commission d'affiliation déjà versée,
 *     colis déjà remis, facture de commande (Service Order) ou facture sans colis ;
 *   • les colis quittent la facture seulement s'ils sont encore au comptoir ;
 *   • la facture n'est supprimée que si elle est toujours à 0 payé ; sinon tout est remis.
 * Les colis gardent leur prix et leur taxe (sauf la taxe des colis spéciaux, à
 * ressaisir dans la fenêtre de facturation pour ne pas la compter deux fois).
 * Retourne l'ancienne facture (réduction, taxe fixe, DGA… reprises dans la nouvelle).
 */
export async function deleteInvoiceForEdit(invoiceId: string): Promise<
  { ok: true; invoice: Invoice; parcelIds: string[]; specialTaxCleared: number } | { ok: false; reason: string }
> {
  const fail = (reason: string) => ({ ok: false as const, reason });
  const { data: inv, error } = await supabase.from("invoices").select("*").eq("id", invoiceId).maybeSingle();
  if (error) return fail(error.message);
  if (!inv) return fail("Facture introuvable. Actualisez la liste.");
  const invoice = inv as Invoice;
  if (invoice.invoice_kind === "service_order" || (Number(invoice.order_deposit) || 0) > 0) {
    return fail("Facture de commande (Service Order) : elle ne se modifie pas. Supprimez-la puis refaites-la.");
  }
  if ((Number(invoice.payment_paid_usd) || 0) > 0.009 || (Number(invoice.payment_paid_htg) || 0) > 0.009) {
    return fail(`La facture ${invoice.invoice_number} a déjà des paiements : elle ne peut pas être modifiée.`);
  }
  const [payments, commissions, parcels] = await Promise.all([
    supabase.from("invoice_payments").select("id", { count: "exact", head: true }).eq("invoice_id", invoiceId),
    supabase.from("affiliate_commissions").select("id", { count: "exact", head: true }).eq("invoice_id", invoiceId).eq("status", "paid"),
    supabase.from("packages").select("id, status, content, mcpack_data, archived, tax_usd").eq("invoice_id", invoiceId),
  ]);
  if (payments.error) return fail(payments.error.message);
  if (commissions.error) return fail(commissions.error.message);
  if (parcels.error) return fail(parcels.error.message);
  if ((payments.count ?? 0) > 0) return fail(`La facture ${invoice.invoice_number} a déjà des paiements : elle ne peut pas être modifiée.`);
  if ((commissions.count ?? 0) > 0) return fail("La commission d'affiliation de cette facture est déjà versée : elle ne peut pas être modifiée.");
  const list = (parcels.data ?? []) as Array<{ id: string; status: string; content: string; mcpack_data: Record<string, string> | null; archived: boolean | null; tax_usd: number | null }>;
  if (!list.length) return fail("Cette facture n'a aucun colis : supprimez-la plutôt.");
  if (list.some((p) => p.status === "Livré")) return fail("Des colis de cette facture sont déjà remis au client : elle ne peut pas être modifiée.");
  if (list.some((p) => p.archived)) return fail("Un colis de cette facture est archivé : désarchivez-le avant de modifier la facture.");

  const statusById = new Map(list.map((p) => [p.id, p.status]));
  const ids = list.map((p) => p.id);
  const restore = async (moved: string[]) => {
    for (const status of new Set(moved.map((id) => statusById.get(id) ?? "Facturé"))) {
      const group = moved.filter((id) => (statusById.get(id) ?? "Facturé") === status);
      const back = await supabase.from("packages").update({ invoice_id: invoiceId, status }).in("id", group).is("invoice_id", null).eq("status", "Disponible");
      if (back.error) console.error("[deleteInvoiceForEdit:rollback]", back.error);
    }
  };
  // 1) Colis au comptoir seulement : une remise lancée en même temps ne passe pas.
  const detach = await supabase.from("packages").update({ invoice_id: null, status: "Disponible" })
    .in("id", ids).eq("invoice_id", invoiceId).in("status", ["Disponible", "Facturé"]).select("id");
  if (detach.error) return fail(detach.error.message);
  const moved = ((detach.data ?? []) as Array<{ id: string }>).map((p) => p.id);
  if (moved.length !== ids.length) {
    await restore(moved);
    return fail("Un colis de cette facture vient de changer (remis ou modifié). Actualisez la liste.");
  }
  // 2) Suppression gardée : un paiement arrivé entre-temps l'empêche.
  const removed = await supabase.from("invoices").delete().eq("id", invoiceId)
    .eq("payment_paid_usd", 0).eq("payment_paid_htg", 0).select("id");
  if (removed.error || !(removed.data ?? []).length) {
    await restore(moved);
    return fail(removed.error?.message ?? "Un paiement vient d'être enregistré sur cette facture. Actualisez la liste.");
  }
  // 3) Taxe des colis spéciaux remise à zéro (elle se ressaisit avec le mode de prix du colis).
  const special = list.filter((p) => specialPackageInfo(p as never).isSpecial && (Number(p.tax_usd) || 0) > 0).map((p) => p.id);
  if (special.length) {
    const cleared = await supabase.from("packages").update({ tax_usd: 0, tax_htg: 0 }).in("id", special);
    if (cleared.error) console.error("[deleteInvoiceForEdit:special-tax]", cleared.error);
  }
  if (invoice.pdf_path || invoice.pdf_url) {
    try {
      const path = String(invoice.pdf_path || invoice.pdf_url).split("/invoices/").pop();
      if (path) await supabase.storage.from("invoices").remove([decodeURIComponent(path)]);
    } catch { /* PDF opsyonèl */ }
  }
  await logAction("Modification Facture",
    `${invoice.invoice_number} supprimée pour être refaite | Client:${invoice.customer_code} | Montant:${invoice.total_usd} USD | ${ids.length} colis remis en "Disponible"`,
    invoice.invoice_number, invoice.customer_code);
  return { ok: true, invoice, parcelIds: ids, specialTaxCleared: special.length };
}

const PAYMENT_METHODS = new Set(["Espèces", "MonCash", "NatCash", "Zelle", "Virement bancaire"]);

export interface RecordInvoicePaymentInput {
  invoiceId: string;
  amount: number;
  currency: "USD" | "HTG";
  paymentMethod: string;
  paymentReference?: string;
  who?: string;
}
export interface RecordInvoicePaymentResult {
  paymentStatus: InvoicePaymentStatus; paidUsd: number; paidHtg: number; overpaymentAmount: number;
}

/**
 * ADMIN sèlman (RLS: invoice_payments_insert_admin) — anrejistre yon peman
 * kliyan sou yon fakti. Menm règ ak /api/pickup-agent (record_payment):
 * fakti a dwe deja gen PDF, montan an pa ka depase rès la (yon ti tolerans
 * pou awondisman), epi ekriti a "optimis" (eq payment_paid_usd ansyen an)
 * anpeche de moun aplike menm peman an de fwa an menm tan.
 */
export async function recordInvoicePayment(input: RecordInvoicePaymentInput): Promise<RecordInvoicePaymentResult> {
  const amount = parsePaymentAmount(input.amount);
  if (amount === null || amount <= 0) throw new Error("Montant invalide.");
  if (!["USD", "HTG"].includes(input.currency)) throw new Error("Devise invalide.");
  const method = input.paymentMethod || "Espèces";
  if (!PAYMENT_METHODS.has(method)) throw new Error("Méthode de paiement invalide.");
  const currencyError = methodCurrencyError(method, input.currency);
  if (currencyError) throw new Error(currencyError);

  const { data: invoice, error } = await supabase.from("invoices")
    .select("id, invoice_number, customer_code, grand_total, total_usd, total_htg, exchange_rate_used, order_deposit, balance_due, has_pdf, payment_paid_usd, payment_paid_htg")
    .eq("id", input.invoiceId).maybeSingle();
  if (error) throw error;
  if (!invoice) throw new Error("Facture introuvable.");
  if (!invoice.has_pdf) throw new Error("La facture doit être générée avant tout encaissement.");

  const payable = invoicePayableAmounts(invoice);
  const rate = Number(invoice.exchange_rate_used) > 0 ? Number(invoice.exchange_rate_used) : payable.payableHtg / Math.max(payable.payableUsd, 1);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error("Taux de la facture introuvable.");
  const amountUsd = input.currency === "USD" ? amount : round2(amount / rate);
  const amountHtg = input.currency === "HTG" ? amount : round2(amount * rate);
  const priorUsd = round2(Number(invoice.payment_paid_usd) || 0);
  const priorHtg = round2(Number(invoice.payment_paid_htg) || 0);
  const remainingUsd = Math.max(0, round2(payable.payableUsd - priorUsd));
  const remainingHtg = Math.max(0, round2(payable.payableHtg - priorHtg));
  if (!paymentIsWithinRoundingMargin(amountHtg, remainingHtg)) {
    throw new Error(`Le montant dépasse le reste à payer : ${remainingUsd.toFixed(2)} USD.`);
  }
  const appliedUsd = Math.min(amountUsd, remainingUsd);
  const appliedHtg = Math.min(amountHtg, remainingHtg);
  const overpaymentAmount = round2(input.currency === "HTG" ? amount - appliedHtg : amount - appliedUsd);
  const newUsd = round2(priorUsd + appliedUsd);
  const newHtg = round2(priorHtg + appliedHtg);
  const status: InvoicePaymentStatus = paymentStatusFromAmounts({ ...invoice, payment_paid_usd: newUsd, payment_paid_htg: newHtg });

  const payment = await supabase.from("invoice_payments").insert({
    invoice_id: invoice.id, amount, currency: input.currency, amount_usd: amountUsd, amount_htg: amountHtg,
    applied_usd: appliedUsd, applied_htg: appliedHtg, overpayment_amount: overpaymentAmount,
    payment_method: method, payment_reference: (input.paymentReference ?? "").trim().slice(0, 120),
    exchange_rate_used: rate, received_by_name: (input.who ?? "").trim(), recorded_by_role: "admin"
  }).select("id").single();
  if (payment.error || !payment.data?.id) throw payment.error ?? new Error("Paiement non enregistré.");

  const update = await supabase.from("invoices").update({
    payment_status: status, payment_paid_usd: newUsd, payment_paid_htg: newHtg,
    payment_paid_at: status === "Payé" ? new Date().toISOString() : null,
    payment_paid_by: status === "Payé" ? (input.who ?? "").trim() : null
  }).eq("id", invoice.id).eq("payment_paid_usd", priorUsd).select("id").maybeSingle();
  if (update.error || !update.data) {
    // Wonn: yon lòt ekriti te chanje balans lan antre chèk la ak isit la —
    // pa kite yon peman "flote" san li reflete sou fakti a.
    await supabase.from("invoice_payments").delete().eq("id", payment.data.id);
    if (update.error) throw update.error;
    throw new Error("Le solde vient de changer. Actualisez avant d'enregistrer ce paiement.");
  }

  await logAction("Paiement client reçu",
    `${invoice.invoice_number} · ${amount} ${input.currency} · ${method}${overpaymentAmount > 0.009 ? ` · arrondi ${overpaymentAmount.toFixed(2)}` : ""}`,
    "", invoice.customer_code);
  return { paymentStatus: status, paidUsd: newUsd, paidHtg: newHtg, overpaymentAmount };
}

/**
 * Peman ajan ki poko clôturé, gwoupe pa fakti — pou bouton "Clôturer" nan
 * /invoices. ADMIN sèlman (RLS invoice_payments) ; anplwaye resevwa yon
 * Map vid san erè vizib (li pa bezwen done sa a, bouton an pa parèt pou li).
 */
export async function getUnsettledAgentPaymentIdsByInvoice(invoiceIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (!invoiceIds.length) return map;
  const { data, error } = await supabase.from("invoice_payments")
    .select("id, invoice_id")
    .in("invoice_id", invoiceIds)
    .eq("recorded_by_role", "agent_retrait")
    .is("settled_at", null);
  if (error) return map;
  for (const row of (data ?? []) as { id: string; invoice_id: string }[]) {
    map.set(row.invoice_id, [...(map.get(row.invoice_id) ?? []), row.id]);
  }
  return map;
}

/**
 * CLÔTURER une facture payée — même mécanisme que "Clôturer le rapport"
 * (/rapports-financiers, /api/admin-settle-report) mais ciblé sur les
 * paiements agent d'UNE SEULE facture : ils sortent de la caisse à
 * remettre de l'agent et passent dans l'historique ("Inclure les paiements
 * clôturés"). Rien n'est jamais supprimé — paiement, reçu et solde client
 * restent intacts.
 */
export async function closeInvoicePayments(invoiceNumber: string, paymentIds: string[]): Promise<{ settled: number; totalUsd: number; totalHtg: number }> {
  if (!paymentIds.length) throw new Error("Aucun paiement à clôturer sur cette facture.");
  const { data: sessionData } = await supabase.auth.getSession();
  const response = await fetch("/api/admin-settle-report", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionData.session?.access_token ?? ""}` },
    body: JSON.stringify({ payment_ids: paymentIds, ville_name: invoiceNumber })
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.reason || "Clôture impossible.");
  return { settled: result.settled, totalUsd: result.total_usd, totalHtg: result.total_htg };
}

/**
 * Detache koli yo de fakti yo epi remete yo "Disponible" (koreksyon erè, ADMIN).
 * Diferan de cancelInvoice: isit ou korije KÈK koli, pa tout fakti a.
 * • Retire invoice_id + remete pri/taks a zewo (kalkil refèt pwòp)
 * • Mete ajou fakti a (total, kantite) — oswa efase l si li vin vid
 * • Audit log konplè
 */
export async function detachPackagesFromInvoice(
  pkgIds: string[]
): Promise<{ ok: boolean; detached: number; invoicesDeleted: number; reason?: string }> {
  if (!pkgIds.length) return { ok: true, detached: 0, invoicesDeleted: 0 };

  const { data: pkgs } = await supabase.from("packages")
    .select("id, tracking_number, customer_code, invoice_id, total_usd").in("id", pkgIds);
  const list = (pkgs ?? []).filter((p: any) => p.invoice_id);
  if (!list.length) return { ok: true, detached: 0, invoicesDeleted: 0 };

  const invoiceIds = Array.from(new Set(list.map((p: any) => p.invoice_id)));

  // 1) Detache koli yo
  const { error } = await supabase.from("packages").update({
    status: "Disponible", invoice_id: null,
    price_usd: 0, tax_usd: 0, price_htg: 0, tax_htg: 0
  }).in("id", list.map((p: any) => p.id));
  if (error) return { ok: false, detached: 0, invoicesDeleted: 0, reason: error.message };

  // 2) Retire liy yo nan fakti a
  const trackings = list.map((p: any) => p.tracking_number);
  for (const invId of invoiceIds) {
    await supabase.from("invoice_items").delete().eq("invoice_id", invId).in("tracking_number", trackings);
  }

  // 3) Fakti ki vin vid -> efase; sinon rekalkile total li
  let invoicesDeleted = 0;
  for (const invId of invoiceIds) {
    const { data: items } = await supabase.from("invoice_items").select("total, weight").eq("invoice_id", invId);
    const rest = items ?? [];
    if (!rest.length) {
      await supabase.from("invoices").delete().eq("id", invId);
      invoicesDeleted++;
    } else {
      const subtotal = rest.reduce((s: number, r: any) => s + (Number(r.total) || 0), 0);
      const weight = rest.reduce((s: number, r: any) => s + (Number(r.weight) || 0), 0);
      const { data: inv } = await supabase.from("invoices")
        .select("tax, frais_dga, discount, exchange_rate_used").eq("id", invId).maybeSingle();
      const total = round2(subtotal + Number(inv?.tax ?? 0) + Number(inv?.frais_dga ?? 0) - Number(inv?.discount ?? 0));
      await supabase.from("invoices").update({
        subtotal: round2(subtotal), grand_total: total, total_usd: total,
        total_htg: round2(total * Number(inv?.exchange_rate_used ?? 0)),
        package_count: rest.length, total_weight: round2(weight)
      }).eq("id", invId);
    }
  }

  await logAction("Retrait Facture",
    `${list.length} colis retiré(s) de facture et remis en "Disponible"` +
    (invoicesDeleted ? ` | ${invoicesDeleted} facture(s) vide(s) supprimée(s)` : ""),
    trackings.slice(0, 3).join(", "), list[0]?.customer_code ?? "");

  return { ok: true, detached: list.length, invoicesDeleted };
}

/**
 * EFASE NÈT yon koli nan TOUT sistèm nan (koreksyon erè ki bloke — ADMIN sèlman).
 * ⚠️ IREVERSIB. Itilize sèlman lè done a kraze e ou pral re-enpòte koli a
 *    (Extension MCPACK / Import Conduce) pou l antre pwòp.
 * Li netwaye:
 *   • liy fakti a (invoice_items)
 *   • fakti a: rekalkile, oswa efase si li vin vid
 *   • koli a menm (packages) — li soti Packages, Historique, Conduce, dosye kliyan
 * Audit log ANVAN efasman (pou tras la rete menm apre koli a disparèt).
 */
export async function hardDeletePackage(
  pkgId: string
): Promise<{ ok: boolean; invoiceDeleted: boolean; reason?: string }> {
  const { data: p } = await supabase.from("packages")
    .select("id, tracking_number, tracking_manual, customer_code, customer_name, status, invoice_id, weight, content")
    .eq("id", pkgId).maybeSingle();
  if (!p) return { ok: false, invoiceDeleted: false, reason: "Colis introuvable." };

  // 1) Tras nan audit ANVAN nou efase (done a p ap egziste apre)
  await logAction("Suppression Colis",
    `${p.tracking_number} | Tracking:${p.tracking_manual || "·"} | Client:${p.customer_code} ${p.customer_name} | ` +
    `Poids:${p.weight} | Contenu:${p.content || "·"} | Statut:${p.status}` +
    (p.invoice_id ? " | était facturé" : ""),
    p.tracking_number, p.customer_code);

  // 2) Netwaye fakti a si koli a te fakture
  let invoiceDeleted = false;
  if (p.invoice_id) {
    await supabase.from("invoice_items").delete()
      .eq("invoice_id", p.invoice_id).eq("tracking_number", p.tracking_number);

    const { data: items } = await supabase.from("invoice_items")
      .select("total, weight").eq("invoice_id", p.invoice_id);
    const rest = items ?? [];
    if (!rest.length) {
      await supabase.from("invoices").delete().eq("id", p.invoice_id);
      invoiceDeleted = true;
    } else {
      const subtotal = rest.reduce((s: number, r: any) => s + (Number(r.total) || 0), 0);
      const weight = rest.reduce((s: number, r: any) => s + (Number(r.weight) || 0), 0);
      const { data: inv } = await supabase.from("invoices")
        .select("tax, frais_dga, discount, exchange_rate_used").eq("id", p.invoice_id).maybeSingle();
      const total = round2(subtotal + Number(inv?.tax ?? 0) + Number(inv?.frais_dga ?? 0) - Number(inv?.discount ?? 0));
      await supabase.from("invoices").update({
        subtotal: round2(subtotal), grand_total: total, total_usd: total,
        total_htg: round2(total * Number(inv?.exchange_rate_used ?? 0)),
        package_count: rest.length, total_weight: round2(weight)
      }).eq("id", p.invoice_id);
    }
  }

  // 3) Efase koli a nèt
  const { error } = await supabase.from("packages").delete().eq("id", pkgId);
  if (error) return { ok: false, invoiceDeleted, reason: error.message };

  return { ok: true, invoiceDeleted };
}

export async function getInvoices(): Promise<Invoice[]> {  const { data, error } = await supabase.from("invoices").select("*")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map((i) =>
    asNum(i, ["subtotal", "tax", "grand_total", "exchange_rate_used", "total_usd", "total_htg", "total_weight",
               "order_purchase", "order_service_fee", "order_deposit", "balance_due", "payment_paid_usd", "payment_paid_htg"])) as Invoice[];
}
export async function getInvoiceItems(invoiceId: string): Promise<InvoiceItem[]> {
  const { data, error } = await supabase.from("invoice_items").select("*")
    .eq("invoice_id", invoiceId);
  if (error) throw error;
  return (data ?? []).map((i) => asNum(i, ["weight", "price", "tax", "total"])) as InvoiceItem[];
}
export async function saveInvoicePdfPath(id: string, path: string): Promise<void> {
  const { error } = await supabase.from("invoices")
    .update({ pdf_path: path, pdf_url: null, has_pdf: true }).eq("id", id);
  if (error) throw error;
}

// ================= TARIFICATION PAR VILLE =================
export async function getVilles(): Promise<Ville[]> {
  const { data, error } = await supabase.from("villes").select("*").order("name");
  if (error) throw error;
  return (data ?? []).map((v) =>
    asNum(v, ["price_personal", "price_business", "tax_personal", "tax_business", "fixed_fee"])
  ) as Ville[];
}
export async function upsertVille(v: Ville): Promise<void> {
  const { id, created_at, ...row } = v as any;
  row.name = String(row.name).trim();
  const { error } = id
    ? await supabase.from("villes").update(row).eq("id", id)
    : await supabase.from("villes").insert(row);
  if (error) throw error;
}
export async function toggleVille(id: string, active: boolean): Promise<void> {
  const { error } = await supabase.from("villes").update({ active }).eq("id", id);
  if (error) throw error;
}
export async function deleteVille(id: string): Promise<void> {
  const { error } = await supabase.from("villes").delete().eq("id", id);
  if (error) throw error;
}

// ================= TAUX DE CHANGE =================
export async function getUsdRate(): Promise<number> {
  const { data } = await supabase.from("exchange_rate").select("usd_rate").eq("id", 1).maybeSingle();
  return Number(data?.usd_rate) || 0;
}
export async function setUsdRate(rate: number): Promise<void> {
  const { error } = await supabase.from("exchange_rate")
    .upsert({ id: 1, usd_rate: rate, updated_at: new Date().toISOString() });
  if (error) throw error;
}
export async function getSmallParcelPrice(): Promise<number> {
  const { data } = await supabase.from("app_settings").select("value").eq("key", "small_parcel_price").maybeSingle();
  const n = Number(data?.value);
  return isNaN(n) || n <= 0 ? DEFAULT_SMALL_PARCEL_PRICE : n;
}

/** Konfigirasyon ti koli konplè (min / max / pri) — soti nan Paramètres. */
export async function getSmallParcelConfig(): Promise<SmallParcelConfig> {
  const s = await getSettings();
  const min = Number(s.small_parcel_min);
  const max = Number(s.small_parcel_max);
  const price = Number(s.small_parcel_price);
  return {
    min: isNaN(min) || min < 0 ? DEFAULT_SMALL_PARCEL.min : min,
    max: isNaN(max) || max <= 0 ? DEFAULT_SMALL_PARCEL.max : max,
    price: isNaN(price) || price <= 0 ? DEFAULT_SMALL_PARCEL.price : price
  };
}

// ================= API TOKENS (Extension Chrome) =================
/**
 * Fòm yon jeton jan LI ESTOKE a — jan `token_hash` (yon SHA-256), jamè jeton
 * klè a. Depi v12, `token` pa egziste ankò nan bazdone a; nou pa l mete l
 * isit la pou tip la pa mennen kòd bay yon chan ki pa la.
 */
export interface ApiToken {
  id: string; label: string; active: boolean;
  created_at: string; last_used_at: string | null;
}

export async function getApiTokens(): Promise<ApiToken[]> {
  const { data } = await supabase.from("api_tokens").select("*").order("created_at", { ascending: false });
  return (data ?? []) as ApiToken[];
}

/**
 * Kreye yon token opak (24 bytes hex, prefiks "sk_"). Retounen VALÈ KLÈ a
 * yon sèl fwa — se sèl moman kote nou wè l.
 *
 * ⚠️ KORÈKSYON — "Refize: Token invalide" sou ekstansyon Chrome lan
 * ──────────────────────────────────────────────────────────────────
 * Migrasyon v12 (supabase/migration.sql) chanje tab `api_tokens`: nou pa
 * estoke jeton an klè ankò, sèlman `token_hash` (SHA-256). /api/ingest ak
 * /api/ingest-conduce te deja mete ajou pou verifye kont `token_hash` —
 * men fonksyon sa a te rete ap ekri nan ANSYEN kolòn `token` (klè).
 *
 * Rezilta: CHAK jeton kreye depi Paramètres te ateri nan move kolòn nan
 * bazdone a. Ekstansyon an te voye jeton an, sèvè a t ap chèche l nan
 * `token_hash`, li pa t janm jwenn anyen — "Token invalide" chak fwa.
 *
 * Nou hash jeton an ISIT LA menm jan ak wout yo, epi nou ekri nan
 * `token_hash` — konsa kreyasyon an ak verifikasyon an sèvi ak MENM kolòn.
 */

/**
 * SHA-256 an tèks hex — ak Web Crypto API (`crypto.subtle`), disponib
 * TOULEDE nan navigatè a AK sou sèvè a (Node 18+, Edge). Nou EVITE
 * "node:crypto" isit la esprè: lib/db.ts bendle pou navigatè a tou (paj
 * Paramètres rele createApiToken() an "use client"), epi yon enpòtasyon
 * "node:*" kraze webpack lè l ap konstwi pou navigatè a.
 */
async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function createApiToken(label: string): Promise<string> {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const token = "sk_" + Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
  const tokenHash = await sha256Hex(token);
  const { error } = await supabase.from("api_tokens")
    .insert({ token_hash: tokenHash, label: label || "Extension Chrome", active: true });
  if (error) throw error;
  await logAction("API", `Token API kreye: ${label || "Extension Chrome"}`, "", "");
  return token;   // valè KLÈ a — sèl fwa nou ka montre kliyan an li
}

export async function setApiTokenActive(id: string, active: boolean): Promise<void> {
  await supabase.from("api_tokens").update({ active }).eq("id", id);
  await logAction("API", `Token ${active ? "aktive" : "dezaktive"}`, "", "");
}

export async function deleteApiToken(id: string): Promise<void> {
  await supabase.from("api_tokens").delete().eq("id", id);
  await logAction("API", "Token API efase", "", "");
}

// ================= SETTINGS =================
export interface InvoiceFlags { taxFix: boolean; taxDga: boolean; }

/**
 * Tax Fix ak Tax DGA PA aktive pa defo (dekonekte nan kalkil fakti a).
 * Administratè a ka aktive yo nan Paramètres lè li vle.
 */
export async function getInvoiceFlags(): Promise<InvoiceFlags> {
  const s = await getSettings();
  return {
    taxFix: s.tax_fix_enabled === "true",
    taxDga: s.tax_dga_enabled === "true"
  };
}

export async function getSettings(): Promise<Record<string, string>> {
  const { data } = await supabase.from("app_settings").select("*");
  return Object.fromEntries((data ?? []).map((s) => [s.key, s.value]));
}
/** Comme getSettings, mais lève l'erreur de lecture (écran Paramètres : ne pas enregistrer des valeurs par défaut). */
export async function getSettingsStrict(): Promise<Record<string, string>> {
  const { data, error } = await supabase.from("app_settings").select("*");
  if (error) throw error;
  return Object.fromEntries((data ?? []).map((s) => [s.key, s.value]));
}
export async function setSetting(key: string, value: string): Promise<void> {
  const { error } = await supabase.from("app_settings").upsert({ key, value });
  if (error) throw error;
}

/**
 * ARTICLES À PRIX FIXE (forfait) — telefòn, laptòp, kamera…
 * Katalòg la anrejistre kòm JSON nan `app_settings` (kle: special_articles).
 * Zewo migrasyon SQL. Si li poko konfigire, nou retounen katalòg depa a.
 */
export async function getSpecialArticles(): Promise<SpecialArticle[]> {
  const s = await getSettings();
  const list = parseSpecialArticles(s.special_articles);
  return list.length ? list : DEFAULT_SPECIAL_ARTICLES;
}

export async function saveSpecialArticles(list: SpecialArticle[]): Promise<void> {
  await setSetting("special_articles", JSON.stringify(list));
}

/**
 * TABLO FRÈ SÈVIS ACHA (Service Order) — tranch pri kòmand.
 * Anrejistre kòm JSON nan `app_settings` (kle: order_fee_tiers).
 * Zewo migrasyon SQL. Si li poko konfigire OSWA si JSON an kraze, nou
 * retounen tablo depa a — nou PA JANM retounen yon lis vid, paske sa ta
 * fè STANDA fakti $0 frè sèvis san moun pa wè l.
 */
export async function getOrderFeeTiers(): Promise<OrderFeeTier[]> {
  const s = await getSettings();
  const list = parseOrderFeeTiers(s.order_fee_tiers);
  return list.length ? list : DEFAULT_ORDER_FEE_TIERS;
}

export async function saveOrderFeeTiers(list: OrderFeeTier[]): Promise<void> {
  await setSetting("order_fee_tiers", serializeOrderFeeTiers(list));
}

// ================= DASHBOARD =================
export async function getStats(): Promise<DashboardStats> {
  const count = async (table: string, filter?: [string, string]) => {
    let q = supabase.from(table).select("*", { count: "exact", head: true });
    if (filter) q = q.eq(filter[0], filter[1]);
    const { count: c } = await q;
    return c ?? 0;
  };
  const [totalClients, disponibles, factures, revs, ergensSetting, lastReset] = await Promise.all([
    count("clients"), count("packages", ["status", "Disponible"]),
    count("packages", ["status", "Facturé"]),
    // Toutes les factures (page par page, pas seulement les 1000 premières).
    fetchAllRows<{ grand_total: number; customer_code: string; customer_name: string; created_at: string }>(() =>
      supabase.from("invoices").select("id, grand_total, customer_code, customer_name, created_at").order("id", { ascending: true })),
    supabase.from("app_settings").select("value").eq("key", "mcpack_ergens_codes").maybeSingle(),
    // Dernière remise à zéro du rapport STANDA (lisible par l'administration seulement).
    supabase.from("report_resets").select("reset_at").eq("scope", "standa").order("reset_at", { ascending: false }).limit(1),
  ]);
  // Budget STANDA : l argent des clients Ergens (Dokasav, Blic, clients Dokasav) est suivi à part.
  const isErgens = ergensMatcher((ergensSetting as { data: { value?: string } | null }).data?.value ?? "");
  // Un compte non administrateur reçoit une liste vide (RLS), pas une erreur.
  const resetRead = lastReset as { data: Array<{ reset_at: string }> | null; error: unknown };
  if (resetRead.error) throw resetRead.error;
  const periodStart = (resetRead.data ?? [])[0]?.reset_at ?? null;
  const startMs = periodStart ? Date.parse(periodStart) : 0;
  const standaInvoices = revs.filter((r) => !isErgens(r.customer_code, r.customer_name) && (!startMs || Date.parse(r.created_at) >= startMs));
  const totalInvoices = standaInvoices.length;
  const revenue = standaInvoices.reduce((s, r) => s + Number(r.grand_total), 0);
  const { data: imp } = await supabase.from("imports").select("*")
    .order("created_at", { ascending: false }).limit(1);
  return { totalClients, disponibles, factures, totalInvoices, revenue, periodStart, lastImport: imp?.[0] ?? null };
}

/** Done brut pou grafik Dashboard admin (volim koli + kwasans/estati kliyan). */
export interface ChartsData {
  /** Yon dat (ISO) pa koli — reçu si li konnen, sinon kreyasyon. Pou grafik volim. */
  packageDates: string[];
  /** Pwa (lb) chak koli, menm lòd ak `packageDates` — pou montre liv yo akote kantite koli yo. */
  packageWeights?: number[];
  /** Kòd kliyan (customer_code) chak koli ki gen yon kòd — pou konnen ki kliyan ki te voye omwen yon koli. */
  packageCustomerCodes: string[];
  clientSignups: { created_at: string; customer_code: string | null }[];
}
/** « 30/10/2026 » (Creado MCPACK) -> "2026-10-30T12:00:00", sinon null. */
export function mcpackDateIso(raw: string | null | undefined): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(String(raw ?? "").trim());
  if (!m) return null;
  const [, d, mo, y] = m;
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31) return null;
  return `${y}-${mo}-${d}T12:00:00`;
}

export async function getChartsData(): Promise<ChartsData> {
  // Lekti paj pa paj: chak koli ajoute (ekstansyon, Excel, alamen) antre nan grafik la.
  const [pkgs, cls] = await Promise.all([
    fetchAllRows<{ created_date: string | null; created_at: string; customer_code: string | null; weight: number | null }>(() =>
      supabase.from("packages").select("id, created_date, created_at, customer_code, weight").order("id", { ascending: true })),
    fetchAllRows<{ created_at: string; customer_code: string | null }>(() =>
      supabase.from("clients").select("id, created_at, customer_code").order("id", { ascending: true })),
  ]);
  // Date d'arrivée réelle à Miami = « Creado » MCPACK (jj/mm/aaaa). received_at est réécrit à
  // chaque passage de l'extension : l'utiliser gonflait le mois en cours.
  // Dat ak pwa rete ansanm (menm pozisyon) : yon koli san dat pa antre ni nan youn ni nan lòt.
  const dated = (pkgs ?? [])
    .map((p: { created_date: string | null; created_at: string; weight: number | null }) => ({ date: mcpackDateIso(p.created_date) ?? p.created_at, weight: Number(p.weight) || 0 }))
    .filter((row) => !!row.date);
  const packageDates = dated.map((row) => row.date);
  const packageWeights = dated.map((row) => row.weight);
  const packageCustomerCodes = (pkgs ?? [])
    .map((p: { customer_code: string | null }) => p.customer_code)
    .filter((c): c is string => !!c);
  const clientSignups = (cls ?? []).map((c: { created_at: string; customer_code: string | null }) => ({
    created_at: c.created_at, customer_code: c.customer_code ?? null
  }));
  return { packageDates, packageWeights, packageCustomerCodes, clientSignups };
}

export async function getImports(): Promise<ImportLog[]> {
  const { data } = await supabase.from("imports").select("*")
    .order("created_at", { ascending: false }).limit(20);
  return data ?? [];
}

// ================= ENSKRIPSYON KLIYAN (v6) =================

/** Kliyan an fin kreye kont Auth li — nou anrejistre pwofil li (En attente d'activation) */
/** Motif rédigé par notre propre serveur : sûr à montrer tel quel au client. */
export class RegistrationError extends Error {}

export async function registerClientProfile(p: {
  auth_user_id?: string | null; fullname: string; surname: string; email: string;
  phone: string; whatsapp: string; country: string; city: string;
  address: string; id_type: string; id_number: string;
  ville_id?: string | null;   // lyen otomatik ak tarification (vil kliyan an chwazi a)
  account_type?: string;      // "Personnel" | "Business" — sèvè a valide l
  website?: string;           // honeypot — dwe rete vid
}): Promise<void> {
  // SEKIRITE: dedoublonaj + ekriti fèt KOTE SÈVÈ (/api/register-client).
  // Anvan, sa te fèt nan navigatè a — sa te mande li TOUT tab kliyan an,
  // ki t ap ekspoze done tout kliyan yo. Kounye a sèvè a fè travay la.
  const { data: sess } = await supabase.auth.getSession();
  const token = sess?.session?.access_token ?? "";
  let res: Response;
  try {
    res = await fetch("/api/register-client", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, profile: p })
    });
  } catch {
    throw new RegistrationError("Connexion Internet interrompue. Vérifiez votre réseau puis réessayez.");
  }
  const j = await res.json().catch(() => ({ ok: false, reason: "" }));
  if (!j.ok) throw new RegistrationError(j.reason || "Enregistrement impossible pour le moment. Réessayez dans quelques minutes.");
}

export async function getClientByAuthId(uid: string): Promise<Client | null> {
  const { data } = await supabase.from("clients").select(CLIENT_SELECT)
    .eq("auth_user_id", uid).maybeSingle();
  if (!data) return null;
  return { ...(data as Client), customer_code: (data as any).customer_code ?? "" };
}

/**
 * Notifikasyon imèl kliyan (Reçu à Miami / Disponible).
 * SEKIRITE: /api/notify verifye sesyon staff la — nou pase jeton an kounye a
 * (anvan, wout la te louvri: nenpòt moun te ka fè sèvè a voye imèl).
 */
export async function notifyEmail(payload: {
  type: "recu_miami" | "disponible" | "facture";
  client: { name: string; code: string; ville?: string; email?: string };
  packages: Array<Record<string, unknown>>;
}): Promise<{ ok?: boolean; skipped?: boolean; reason?: string; error?: string; id?: string; pushSent?: number }> {
  const { data } = await supabase.auth.getSession();
  const res = await fetch("/api/notify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: data.session?.access_token ?? "", ...payload }),
  });
  return res.json().catch(() => ({ ok: false, reason: "Erreur réseau." }));
}

/** Admin: anrejistre kòd MC a -> kont lan vin Actif otomatikman */
export async function assignMcCode(clientId: string, code: string): Promise<void> {
  const { error } = await supabase.from("clients")
    .update({ customer_code: code.trim(), account_status: "Actif" })
    .eq("id", clientId);
  if (error) throw error;
}

/** Koli + fakti yon kliyan (pou espas kliyan an) */
export async function getClientPackagesAndInvoices(code: string) {
  if (!code) return { pkgs: [], invs: [] };
  const [p, i] = await Promise.all([
    supabase.from("packages").select("*").eq("customer_code", code).order("created_at", { ascending: false }),
    supabase.from("invoices").select("*").eq("customer_code", code).order("created_at", { ascending: false })
  ]);
  // Yon colis livré rete vizib pou kliyan an nan historique, menm si ekip la
  // te achive ansyen dosye operasyonèl la apre remise a.
  return { pkgs: (p.data ?? []).filter((x: Pkg) => !x.archived || x.status === "Livré") as Pkg[], invs: (i.data ?? []) as Invoice[] };
}

// ================= DEMANDES DE RETRAIT (v8) =================

/** Kliyan an: "Notifier mon retrait" — kreye demann lan (pa chanje statut okenn koli) */
export async function createRetrait(client: Client, pkgs: Pkg[]): Promise<void> {
  const { data, error } = await supabase.from("retraits").insert({
    customer_code: client.customer_code,
    customer_name: [client.fullname, client.surname].filter(Boolean).join(" "),
    ville: client.ville?.name || client.city || "",
    package_count: pkgs.length,
    total_weight: round2(pkgs.reduce((s, p) => s + p.weight, 0)),
    status: "En attente"
  }).select().single();
  if (error) throw error;
  const items = pkgs.map((p) => ({
    retrait_id: data.id,
    tracking_number: p.tracking_number,
    tracking_manual: p.tracking_manual ?? "",
    content: p.content,
    weight: p.weight
  }));
  const { error: e2 } = await supabase.from("retrait_items").insert(items);
  if (e2) throw e2;
}

export async function getRetraits(): Promise<Retrait[]> {
  const { data, error } = await supabase.from("retraits")
    .select("*, items:retrait_items(*)")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map((r) => ({ ...r, total_weight: Number(r.total_weight) })) as Retrait[];
}

export async function getClientRetraits(code: string): Promise<Retrait[]> {
  if (!code) return [];
  const { data, error } = await supabase.from("retraits")
    .select("*, items:retrait_items(*)")
    .eq("customer_code", code)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map((r) => ({ ...r, total_weight: Number(r.total_weight) })) as Retrait[];
}

export async function setRetraitStatus(id: string, status: RetraitStatus): Promise<void> {
  const { error } = await supabase.from("retraits").update({ status }).eq("id", id);
  if (error) throw error;
}

/** Konte sèlman ("En attente") — pou badge notifikasyon Sidebar, san chaje items yo. */
export async function getPendingRetraitsCount(): Promise<number> {
  const { count, error } = await supabase.from("retraits")
    .select("id", { count: "exact", head: true }).eq("status", "En attente");
  if (error) throw error;
  return count ?? 0;
}

// ================= FUSION KONT KLIYAN (V7.2) =================

export interface DupGroup { key: string; reason: string; clients: Client[]; }

/** Jwenn kliyan ki sanble se menm moun (Kòd -> Email -> WhatsApp -> Telefòn -> Non+Prenon) */
export async function findDuplicateGroups(): Promise<DupGroup[]> {
  const all = await getClients();
  const digits = (s?: string | null) => String(s ?? "").replace(/\D/g, "");
  const used = new Set<string>();
  const groups: DupGroup[] = [];
  const push = (key: string, reason: string, list: Client[]) => {
    const fresh = list.filter((c) => !used.has(c.id!));
    if (fresh.length >= 2) {
      fresh.forEach((c) => used.add(c.id!));
      groups.push({ key, reason, clients: fresh });
    }
  };
  const by = (fn: (c: Client) => string, reason: string) => {
    const map = new Map<string, Client[]>();
    all.forEach((c) => { const k = fn(c); if (k) { const a = map.get(k) ?? []; a.push(c); map.set(k, a); } });
    map.forEach((list, k) => push(reason + ":" + k, reason, list));
  };
  by((c) => normalizeMcCode(c.customer_code) || "", "Customer Code");
  by((c) => (c.email ?? "").trim().toLowerCase(), "Email");
  by((c) => { const d = digits(c.whatsapp); return d.length >= 7 ? d.slice(-8) : ""; }, "WhatsApp");
  by((c) => { const d = digits(c.phone); return d.length >= 7 ? d.slice(-8) : ""; }, "Téléphone");
  by((c) => {
    const n = [c.fullname, c.surname].filter(Boolean).join(" ").trim().toLowerCase().replace(/\s+/g, " ");
    return n.length >= 6 ? n : "";
  }, "Nom + Prénom");
  return groups;
}

/**
 * Fusione 2 kont: tout done sekondè a (koli, fakti, retraits, chan pwofil ki vid
 * sou prensipal la) transfere sou kont prensipal la, answit kont sekondè a efase.
 */
export async function mergeClients(primary: Client, secondary: Client): Promise<void> {
  const pCode = normalizeMcCode(primary.customer_code);
  const sCode = normalizeMcCode(secondary.customer_code);

  // 1) Transfere referans yo (packages / invoices / retraits / réclamations) sou kòd prensipal la
  if (sCode && pCode && sCode !== pCode) {
    // Yon sèl réclamation ouvè pa nimewo swivi pa kliyan (endèks inik) : si 2 kont yo
    // gen youn ouvè pou menm koli, sa kont sekondè a fèmen anvan transfè a.
    const { data: open, error: openError } = await supabase.from("claims").select("id, customer_code, tracking_number")
      .in("customer_code", [pCode, sCode]).in("status", ["En attente", "Créée"]);
    if (openError) throw openError;
    const key = (t: unknown) => String(t ?? "").trim().toUpperCase();
    const primaryOpen = new Set((open ?? []).filter((c: { customer_code: string }) => c.customer_code === pCode).map((c: { tracking_number: string }) => key(c.tracking_number)));
    const dupes = (open ?? []).filter((c: { customer_code: string; tracking_number: string }) => c.customer_code === sCode && primaryOpen.has(key(c.tracking_number))).map((c: { id: string }) => c.id);
    if (dupes.length) {
      const { error } = await supabase.from("claims").update({ status: "Résolue", staff_note: `Doublon : suivi sur le compte ${pCode}.` }).in("id", dupes);
      if (error) throw error;
    }
    for (const table of ["packages", "invoices", "retraits", "claims"]) {
      const { error } = await supabase.from(table)
        .update({ customer_code: pCode }).eq("customer_code", sCode);
      if (error) throw error;
    }
  }

  // 2) Konplete chan ki vid sou prensipal la ak done sekondè a (pa janm efase done)
  const patch: Record<string, unknown> = {};
  const fields = ["surname", "email", "phone", "whatsapp", "country", "city", "city2",
    "address", "id_type", "id_number", "ville_id", "auth_user_id", "username"] as const;
  fields.forEach((f) => {
    const pv = (primary as any)[f], sv = (secondary as any)[f];
    if ((pv === null || pv === undefined || pv === "") && sv) patch[f] = sv;
  });
  if (!pCode && sCode) patch.customer_code = sCode;
  if (primary.account_status !== "Actif" && secondary.account_status === "Actif") patch.account_status = "Actif";
  if (Object.keys(patch).length) {
    const { error } = await supabase.from("clients").update(patch).eq("id", primary.id);
    if (error) throw error;
  }

  // 3) Efase kont sekondè a — pa dwe rete okenn kliyan an doub
  const { error } = await supabase.from("clients").delete().eq("id", secondary.id);
  if (error) throw error;
}

// ================= JOURNAL (V8 Faz 1) =================
export async function logAction(action: string, details = "", packageRef = "", customerCode = "") {
  try {
    let userName = "";
    const { data } = await supabase.auth.getUser();
    if (data.user) {
      const { data: s } = await supabase.from("staff")
        .select("prenom, nom, role").eq("auth_user_id", data.user.id).maybeSingle();
      if (s) userName = (s.prenom ? s.prenom + " " : "") + (s.nom ?? "") + " (" + s.role + ")";
    }
    // Kapte IP + Navigateur kote sèvè (Audit Log Enterprise) — route dedye,
    // fallback silansye si li echwe (journal pa dwe janm bloke operasyon an)
    const { data: sess } = await supabase.auth.getSession();
    await fetch("/api/audit-log", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: sess?.session?.access_token ?? "",
        user_name: userName.trim(), action, details, package_ref: packageRef, customer_code: customerCode
      })
    });
  } catch { /* journal pa dwe janm bloke operasyon an */ }
}

export interface JournalRow {
  id: string; created_at: string; user_name: string; action: string;
  details: string; package_ref: string; customer_code: string;
  ip_address?: string; user_agent?: string;
}
export async function getJournal(limit = 300): Promise<JournalRow[]> {
  const { data } = await supabase.from("journal").select("*")
    .order("created_at", { ascending: false }).limit(limit);
  return (data ?? []) as JournalRow[];
}
export async function clearJournal(): Promise<void> {
  const { error } = await supabase.from("journal").delete().neq("id", "00000000-0000-0000-0000-000000000000");
  if (error) throw error;
}

// ================= RE-TARIFICATION OTOMATIK (V8 Faz 1) =================
/**
 * Apre admin chanje pri yon vil nan Paramètres: tout koli Disponible
 * (PA facturés) mete ajou otomatikman ak nouvo pri a. Facturés yo pa touche.
 * Retounen kantite koli ki chanje.
 */
export async function reapplyTarifDisponible(): Promise<number> {
  const [tarif, rate] = await Promise.all([getClientTarifMap(), getUsdRate()]);
  const { data } = await supabase.from("packages")
    .select("*").eq("status", "Disponible");
  const pkgs = (data ?? []) as Pkg[];
  let n = 0;
  for (const p of pkgs) {
    const info = tarif.get(p.customer_code);
    if (!info) continue;
    const r = computePrice(p.weight, info.account_type, info.ville);
    if (!r) continue;
    const priceUsd = tarifPriceFor(p, r.price);
    // Taks la se administratè a ki mete l sou koli a: tarif la pa touche l.
    if (round2(p.price_usd) !== priceUsd) {
      await supabase.from("packages").update({
        price_usd: priceUsd, price_htg: round2(priceUsd * rate),
      }).eq("id", p.id);
      n++;
    }
  }
  return n;
}

// ================= IMPORT PDF MCPACK (V8 Faz 2) =================

export interface PdfImportResult { created: number; updated: number; ignored: number; }

/**
 * Anrejistre koli ki soti nan yon PDF MCPACK, asosye ak kliyan admin chwazi a.
 * Anti-doublon pa Tracking Number: koli ki egziste PA re-kreye — enfo ki
 * manke sèlman mete ajou. Received method = "Import PDF".
 */
export async function commitPdfImport(
  rows: PdfPkgRow[], client: Client, autoPricing: boolean
): Promise<PdfImportResult> {
  const rate = autoPricing ? await getUsdRate() : 0;
  const info = autoPricing
    ? (await getClientTarifMap()).get(normalizeMcCode(client.customer_code)) ?? null : null;
  const now = new Date().toISOString();

  // V8.5: Guía (WR...) = tracking_number (idantifyan inik).
  //       Tracking transpòtè a (GFUS/TBA/1Z...) = tracking_manual.
  const guias = rows.map((r) => r.guia).filter(Boolean);
  const { data: exist } = await supabase.from("packages")
    .select("tracking_number, tracking_manual").in("tracking_number", guias);
  const existMap = new Map<string, { tracking_number: string; tracking_manual?: string }>(
    (exist ?? []).map((e: any) => [e.tracking_number as string, e]));

  let created = 0, updated = 0, ignored = 0;
  const seen = new Set<string>();

  for (const r of rows) {
    const guia = cleanTracking(r.guia);
    const carrier = cleanTracking(r.tracking_number);   // tracking transpòtè (pa Guía)
    if (!guia || seen.has(guia)) { ignored++; continue; }
    seen.add(guia);

    const hit = existMap.get(guia);
    if (hit) {
      const patch: Record<string, unknown> = { received_at: now, received_method: "Import PDF" };
      if (r.status_raw) patch.status_mcpack = r.status_raw;
      if (r.weight) patch.weight = r.weight;
      if (r.content) patch.content = r.content;
      // Ajoute Tracking Number si li poko egziste (pa ranplase l)
      if (carrier && !isGuia(carrier) && !hit.tracking_manual) patch.tracking_manual = carrier;
      await supabase.from("packages").update(patch).eq("tracking_number", guia);
      updated++;
    } else {
      const p = autoPricing && info ? computePrice(r.weight, info.account_type, info.ville) : null;
      await supabase.from("packages").insert({
        tracking_number: guia,                                   // Tracking ID (Guía)
        tracking_manual: carrier && !isGuia(carrier) ? carrier : "",  // Tracking Number
        customer_code: normalizeMcCode(client.customer_code),
        customer_name: client.fullname,
        weight: r.weight,
        content: r.content,
        created_date: r.created_date,
        status: "Reçu à Miami",
        status_mcpack: r.status_raw,
        received_at: now,
        received_method: "Import PDF",
        mcpack_data: { Guia: guia, Hora: r.heure },
        price_usd: p?.price ?? 0, tax_usd: p?.tax ?? 0,
        price_htg: p ? round2(p.price * rate) : 0, tax_htg: p ? round2(p.tax * rate) : 0
      });
      created++;
    }
  }
  await logAction("Import PDF",
    `${created} créés, ${updated} mis à jour, ${ignored} ignorés`, "", normalizeMcCode(client.customer_code));
  return { created, updated, ignored };
}

// ============================================================
// SCANNER — MODE ZÉRO RISQUE (lekti sèlman, okenn devinèt)
// ============================================================
// RÈG YO:
//  1. Scanner a PA JANM devine. Enfo ki pa sèten rete VID.
//  2. Scanner a PA JANM kreye yon koli (se Excel/PDF/Sync ki kreye).
//  3. Konfyans < 98% => okenn modifikasyon otomatik (validasyon manyèl).
//  4. Si enfo yo kontredi youn lòt => BLOKE, "Conflit détecté".
//  5. Scanner a ka modifye SÈLMAN: tracking_manual (si konfime),
//     received_at, received_method. JANM pwa/pri/tax/DGA/vil/kliyan/kòd.
//  6. Chak chanjman antre nan Historique ak ansyen + nouvo valè.

export type ScanVerdict = "validated" | "review" | "conflict" | "no_match";

export interface PhotoMatch {
  filename: string; previewUrl: string;
  guia: string; guiaSource: string;
  tracking_number: string; customer_code: string;
  confidence: number; step: string;
  matched: boolean;
  matchedPkgId?: string;
  matchedTracking?: string;
  matchedManual?: string;
  matchedCode?: string;
  matchedStatus?: string;
  verdict: ScanVerdict;
  message: string;
  conflicts: string[];
  /** Sèl chanjman scanner a pwopoze (simulation) */
  proposedTracking?: string;   // Tracking Number pou ajoute (si li konfime e chan an vid)
  canApply: boolean;           // èske modifikasyon otorize (konfyans + zewo konfli)
}

const MIN_CONFIDENCE = 98;   // RÈG N°3

/**
 * ANALIZE SÈLMAN — okenn ekriti nan bazdone.
 * Retounen egzakteman sa ki ta pral chanje (simulation).
 */
export async function analyzePhotoScans(scans: {
  filename: string; previewUrl: string; guia: string; guiaSource: string;
  tracking_number: string; customer_code: string; confidence: number; step: string;
}[]): Promise<PhotoMatch[]> {
  const pkgs = await fetchAllRows<any>(() => supabase.from("packages")
    .select("id, tracking_number, tracking_manual, customer_code, status").order("id", { ascending: true }));

  const byGuia = new Map<string, any>();
  const byManual = new Map<string, any>();
  for (const p of pkgs) {
    if (p.tracking_number) byGuia.set(cleanTracking(p.tracking_number), p);
    if (p.tracking_manual) byManual.set(cleanTracking(p.tracking_manual), p);
  }

  return scans.map((s) => {
    const guia = isGuia(s.guia) ? cleanTracking(s.guia) : "";   // RÈG: WR sèlman
    const tnum = s.tracking_number && !isGuia(s.tracking_number)
      ? cleanTracking(s.tracking_number) : "";                  // RÈG: pa WR isit la
    const conflicts: string[] = [];

    const hitByGuia = guia ? byGuia.get(guia) ?? null : null;
    const hitByTnum = tnum ? (byManual.get(tnum) ?? byGuia.get(tnum) ?? null) : null;

    // RÈG N°4 — enfo ki kontredi youn lòt
    if (hitByGuia && hitByTnum && hitByGuia.id !== hitByTnum.id) {
      conflicts.push(`Tracking ID (${guia}) et Tracking Number (${tnum}) pointent vers 2 colis différents`);
    }
    const hit = hitByGuia ?? hitByTnum;
    if (hit && s.customer_code &&
        normalizeMcCode(s.customer_code) !== normalizeMcCode(hit.customer_code ?? "")) {
      conflicts.push(`Customer Code photo (${normalizeMcCode(s.customer_code)}) ≠ base (${hit.customer_code})`);
    }
    if (hit && tnum && hit.tracking_manual && cleanTracking(hit.tracking_manual) !== tnum) {
      conflicts.push(`Tracking Number photo (${tnum}) ≠ base (${hit.tracking_manual})`);
    }

    const base = { ...s, guia, tracking_number: tnum, conflicts };

    // ── Konfli => BLOKE
    if (conflicts.length) {
      return { ...base, matched: !!hit, matchedPkgId: hit?.id,
        matchedTracking: hit?.tracking_number, matchedManual: hit?.tracking_manual,
        matchedCode: hit?.customer_code, matchedStatus: hit?.status,
        verdict: "conflict" as ScanVerdict,
        message: "Conflit détecté. Validation manuelle obligatoire.",
        canApply: false };
    }

    // ── Pa jwenn okenn koli
    if (!hit) {
      let message: string;
      if (tnum && !guia) {
        message = "Tracking Number détecté mais aucun Tracking ID correspondant n'a été trouvé.";   // RÈG 6
      } else if (guia && !tnum) {
        message = "Tracking ID détecté. Aucun Tracking Number correspondant trouvé.";               // RÈG 7
      } else if (s.customer_code) {
        message = `Nou jwenn yon package pou kliyan ${normalizeMcCode(s.customer_code)} men foto a pa pèmèt nou idantifye Tracking ID oswa Tracking Number.`;
      } else {
        message = "Aucun code détecté · étiquette illisible.";
      }
      return { ...base, matched: false, verdict: "no_match" as ScanVerdict, message, canApply: false };
    }

    // ── Jwenn: verifye konfyans (RÈG N°3)
    const lowConf = s.confidence < MIN_CONFIDENCE;
    // Tracking Number pwopoze SÈLMAN si chan an vid nan baz la e li konfime
    const proposedTracking = tnum && !hit.tracking_manual ? tnum : undefined;

    return {
      ...base, matched: true, matchedPkgId: hit.id,
      matchedTracking: hit.tracking_number, matchedManual: hit.tracking_manual,
      matchedCode: hit.customer_code, matchedStatus: hit.status,
      verdict: (lowConf ? "review" : "validated") as ScanVerdict,
      message: lowConf
        ? `Confiance ${Math.round(s.confidence)}% < ${MIN_CONFIDENCE}% · validation manuelle requise`
        : proposedTracking
          ? `Colis identifié · Tracking Number "${proposedTracking}" sera ajouté`
          : "Colis identifié · réception seulement",
      canApply: !lowConf,
      proposedTracking
    };
  });
}

/**
 * APLIKE — sèlman sa admin valide. Chan otorize SÈLMAN (RÈG N°5):
 * tracking_manual (si vid), received_at, received_method.
 * Chak chanjman anrejistre ak ansyen + nouvo valè (RÈG N°6).
 * Retounen batch_id pou "Annuler la dernière importation" (RÈG N°8).
 */
export async function applyPhotoValidations(items: PhotoMatch[]): Promise<{
  batchId: string; received: number; trackingAdded: number;
}> {
  const now = new Date().toISOString();
  const batchId = "SCAN-" + Date.now().toString(36).toUpperCase();
  let received = 0, trackingAdded = 0;
  const undo: any[] = [];

  for (const m of items) {
    if (!m.matched || !m.matchedPkgId) continue;   // RÈG N°2: pa kreye anyen

    // Eta anvan (pou backup / anilasyon)
    const { data: before } = await supabase.from("packages")
      .select("id, tracking_manual, received_at, received_method, status").eq("id", m.matchedPkgId).maybeSingle();
    if (!before) continue;

    const patch: Record<string, unknown> = { received_at: now, received_method: "Analyse Photo", src_caribe: true };
    // Pwen #5: make koli a "En route vers agence" (🔴) — men PA fè l rekile si li deja pi lwen
    const dejaPlusLoin = ["Disponible", "Livré", "Facturé"].includes(before.status);
    if (!dejaPlusLoin) patch.status = "En route vers agence";
    if (m.proposedTracking && !before.tracking_manual) {
      patch.tracking_manual = m.proposedTracking;
      trackingAdded++;
    }

    await supabase.from("packages").update(patch).eq("id", m.matchedPkgId);
    received++;
    undo.push({
      id: before.id,
      tracking_manual: before.tracking_manual ?? "",
      received_at: before.received_at,
      received_method: before.received_method ?? "",
      status: before.status
    });

    await logAction("Analyse Photo",
      `${m.filename} | Guía:${m.guia || "·"} | confiance:${Math.round(m.confidence)}% | ` +
      (patch.tracking_manual
        ? `Tracking Number: "${before.tracking_manual ?? ""}" → "${patch.tracking_manual}"`
        : "réception seulement") +
      ` | réception: "${before.received_at ?? "·"}" → "${now}"`,
      m.matchedTracking ?? "", m.matchedCode ?? "");
  }

  // Pwen restorasyon (RÈG N°9) — pou anile enpòtasyon an
  await supabase.from("import_batches").insert({
    batch_id: batchId, kind: "Analyse Photo",
    items_count: received, undo_data: undo
  });
  await logAction("Analyse Photo",
    `Lot ${batchId} : ${received} colis reçus, ${trackingAdded} Tracking Number ajoutés`, batchId, "");

  return { batchId, received, trackingAdded };
}

/** ANILE dènye enpòtasyon (RÈG N°8) — remete eta anvan an. */
export async function undoLastImport(): Promise<{ ok: boolean; batchId?: string; restored?: number; reason?: string }> {
  const { data } = await supabase.from("import_batches")
    .select("*").eq("undone", false).order("created_at", { ascending: false }).limit(1);
  const batch = (data ?? [])[0] as any;
  if (!batch) return { ok: false, reason: "Aucune importation à annuler." };

  const undo = Array.isArray(batch.undo_data) ? batch.undo_data : [];
  let restored = 0;
  for (const u of undo) {
    // Retabli SÈLMAN chan ki nan backup la (batch diferan gen chan diferan)
    const restore: Record<string, unknown> = {};
    if ("tracking_manual" in u) restore.tracking_manual = u.tracking_manual ?? "";
    if ("received_at" in u) restore.received_at = u.received_at ?? null;
    if ("received_method" in u) restore.received_method = u.received_method ?? "";
    if ("status" in u && u.status) restore.status = u.status;
    if (Object.keys(restore).length === 0) continue;
    await supabase.from("packages").update(restore).eq("id", u.id);
    restored++;
  }
  await supabase.from("import_batches").update({ undone: true }).eq("id", batch.id);
  await logAction("Annulation Import",
    `Batch ${batch.batch_id} annulé · ${restored} colis restaurés`, batch.batch_id, "");
  return { ok: true, batchId: batch.batch_id, restored };
}

/** JOURNAL OCR — chak foto analize (menm sa ki pa aplike). */
/** Telechaje yon foto scan nan Storage (pou ouvri l pita depi Journal). Retounen URL piblik. */
export async function uploadScanPhoto(file: File): Promise<string> {
  try {
    // SEKIRITE: verifye tip/gwosè vre (accept="image/*" se UX sèlman)
    const check = validateUpload(file, "image");
    if (!check.ok) return "";
    const path = storagePath(check.filename, "scan/");
    const { error } = await supabase.storage.from("scan-photos")
      .upload(path, file, { upsert: false, contentType: file.type || "image/jpeg" });
    if (error) return "";
    return supabase.storage.from("scan-photos").getPublicUrl(path).data.publicUrl || "";
  } catch { return ""; }
}

export async function logOcrScans(scans: PhotoMatch[], photoUrls?: Record<string, string>): Promise<void> {
  for (const s of scans) {
    // Foto ki PA oto-validé (no_match, review, conflict) -> "Photo non identifiée" pou ou jwenn+aranje yo
    const action = s.canApply ? "Journal OCR" : "Photo non identifiée";
    const url = photoUrls?.[s.filename];
    await logAction(action,
      `${s.filename} | barcode:${s.guiaSource === "barcode" ? "oui" : "non"} | Guía:${s.guia || "·"} | ` +
      `Tracking:${s.tracking_number || "·"} | Code:${s.customer_code || "·"} | ` +
      `confiance:${Math.round(s.confidence)}% | ${s.verdict}` +
      (url ? ` | photo:${url}` : ""),
      s.guia || s.tracking_number, s.matchedCode ?? s.customer_code);
  }
}

// ================= KOREKSYON OTOMATIK KOLÒN TRACKING (V8.5) =================
export interface TrackingFixResult { swapped: number; movedToManual: number; movedToId: number; }

/**
 * Analize tout bazdone a epi korije koli kote Tracking ID (WR...) ak
 * Tracking Number (GFUS/TBA/1Z...) nan move kolòn.
 *  - tracking_number DWE toujou se Guía a (WR...)
 *  - tracking_manual DWE toujou se tracking transpòtè a
 */
export async function fixTrackingColumns(): Promise<TrackingFixResult> {
  const { data } = await supabase.from("packages")
    .select("id, tracking_number, tracking_manual, mcpack_data");
  const pkgs = (data ?? []) as any[];
  let swapped = 0, movedToManual = 0, movedToId = 0;

  for (const p of pkgs) {
    const tn = cleanTracking(p.tracking_number);
    const tm = cleanTracking(p.tracking_manual);
    const guiaData = cleanTracking(p.mcpack_data?.Guia ?? p.mcpack_data?.["Guía"] ?? "");

    // Ka 1: de kolòn yo enveti (ID nan manual, Number nan ID)
    if (tn && tm && !isGuia(tn) && isGuia(tm)) {
      await supabase.from("packages").update({ tracking_number: tm, tracking_manual: tn }).eq("id", p.id);
      swapped++; continue;
    }
    // Ka 2: tracking_number pa yon Guía, men mcpack_data gen Guía a
    if (tn && !isGuia(tn) && isGuia(guiaData) && guiaData !== tn) {
      await supabase.from("packages").update({
        tracking_number: guiaData,
        tracking_manual: tm || tn
      }).eq("id", p.id);
      movedToId++; continue;
    }
    // Ka 3: tracking_manual gen yon Guía (doub) — retire l nan manual
    if (tm && isGuia(tm) && isGuia(tn)) {
      await supabase.from("packages").update({ tracking_manual: "" }).eq("id", p.id);
      movedToManual++; continue;
    }
  }
  await logAction("Correction Tracking",
    `${swapped} inversés, ${movedToId} corrigés, ${movedToManual} nettoyés`, "", "");
  return { swapped, movedToManual, movedToId };
}

// ═══════════════════════════════════════════════════════════════════════════
// PWOGRAM AFFILIATION — lekti admin (RLS: public.is_admin() sèlman).
// Aksyon sansib yo (apwouve, rejte, revoke, renouvle, mak peye) pase pa
// adminApi()/app/api/admin-auth (service role) — pa isit la.
// ═══════════════════════════════════════════════════════════════════════════

export async function getAffiliateApplications(): Promise<AffiliateApplication[]> {
  const { data } = await supabase.from("affiliate_applications").select("*").order("created_at", { ascending: false });
  return (data as AffiliateApplication[]) ?? [];
}

// Jamè `password_hash` — menm si se admin ki li, l pa gen rezon rive nan navigatè a.
const AFFILIATE_SELECT = "id, application_id, fullname, email, phone, whatsapp, code, username, "
  + "referral_link, contract_start, contract_end, status, commission_amount, renewed_from_affiliate_id, created_at, "
  + "signed_contract_path, signed_contract_uploaded_at, payout_method, payout_phone, payout_updated_at";

export async function getAffiliates(): Promise<Affiliate[]> {
  const { data } = await supabase.from("affiliates").select(AFFILIATE_SELECT).order("created_at", { ascending: false });
  return (data as unknown as Affiliate[]) ?? [];
}

/** Tout komisyon yo, ak non kliyan/nimewo fakti a (jwenti lekti sèlman). */
export async function getAffiliateCommissions(): Promise<AffiliateCommission[]> {
  const { data } = await supabase.from("affiliate_commissions")
    .select("*, clients(fullname), invoices(invoice_number)")
    .order("created_at", { ascending: false });
  return ((data ?? []) as any[]).map((r) => ({
    ...r, client_name: r.clients?.fullname ?? "", invoice_number: r.invoices?.invoice_number ?? ""
  })) as AffiliateCommission[];
}
