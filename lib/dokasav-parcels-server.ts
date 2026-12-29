import { computePrice, villeForClient } from "@/lib/pricing";
import {
  MANUAL_SPECIAL_PACKAGE_KINDS, specialPackageInfo, tarifPriceFor, withManualSpecialPackageMetadata,
  withSpecialPrice, type ManualSpecialPackageKind
} from "@/lib/special-package";
import type { AccountType, Ville } from "@/lib/types";
import { dokasavTariffVille, readDokasavRate } from "@/lib/dokasav-config-server";

/**
 * ACTIONS « COLIS » DE L'ESPACE DOKASAV (serveur uniquement, clé service).
 * ════════════════════════════════════════════════════════════════════════
 * Mêmes règles que l'administration STANDA, limitées aux clients Dokasav.
 * Le STATUT des colis reste contrôlé par STANDA (jamais modifié ici).
 * l'appelant (app/api/dokasav-portal) a déjà vérifié le rôle et fournit la
 * liste des codes autorisés. Un colis facturé ou remis n'est jamais modifié
 * ici : il faut d'abord annuler la facture.
 */
type Row = Record<string, any>;
type Fail = { ok: false; reason: string; status: number };
type Ok<T> = { ok: true } & T;
type Audit = (action: string, details: string, ref: string, customer: string) => Promise<void>;

const code = (value: unknown) => String(value ?? "").trim();
const round2 = (n: number) => Math.round(n * 100) / 100;
const fail = (reason: string, status = 400): Fail => ({ ok: false, reason, status });

const VILLE_COLUMNS = "id, name, price_personal, price_business, tax_personal, tax_business, fixed_fee, active";
const PARCEL_COLUMNS = "id, tracking_number, tracking_manual, customer_code, content, weight, quantity, status, invoice_id, archived, price_usd, tax_usd, mcpack_data, bon_remise_id";

/** Montant saisi (nombre, « 2,50 »…) → nombre ≥ 0, ou null si illisible. */
export function readMoney(value: unknown, max = 100_000): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 && value <= max ? round2(value) : null;
  const raw = code(value).replace(/[\s\u00a0\u202f]/g, "").replace(",", ".");
  if (!raw || !/^\d+(\.\d+)?$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n <= max ? round2(n) : null;
}

/** Taux HTG des clients Dokasav : celui de Dokasav (Réglages), sinon celui de STANDA. */
export async function readUsdRate(db: any): Promise<number> {
  return readDokasavRate(db);
}

/** Colis de clients Dokasav, tous trouvés, sinon refus. */
async function readParcels(db: any, ids: string[], codes: Set<string>, normalize: (c: string) => string): Promise<Ok<{ rows: Row[] }> | Fail> {
  const { data, error } = await db.from("packages").select(PARCEL_COLUMNS).in("id", ids);
  if (error) throw error;
  const rows = (data ?? []) as Row[];
  if (rows.length !== ids.length) return fail("Un colis est introuvable. Actualisez l'écran.", 404);
  if (rows.some((p) => !codes.has(normalize(code(p.customer_code))))) return fail("Ces colis ne sont pas à un client Dokasav.", 403);
  return { ok: true, rows };
}

const locked = (p: Row) => Boolean(code(p.invoice_id)) || code(p.status) === "Livré" || code(p.status) === "Facturé" || Boolean(p.archived);
const lockedReason = "Ce colis est facturé, remis ou archivé : il ne peut pas être modifié.";
const trackingOf = (p: Row) => code(p.tracking_manual || p.tracking_number);

/**
 * Tarif au poids d'un client. VIP (tous les clients Dokasav) : son prix au livre,
 * sans ville STANDA. Autre type de compte : le tarif de sa ville STANDA.
 */
async function tariffFor(db: any, customerCode: string): Promise<Ok<{ price: (p: Row) => number | null }> | Fail> {
  const { data: client, error } = await db.from("clients").select("account_type, vip_price_per_lb, ville_id, city").eq("customer_code", customerCode).maybeSingle();
  if (error) throw error;
  if (!client) return fail("Créez d'abord la fiche de ce client.", 409);
  const accountType = (code(client.account_type) || "Personnel") as AccountType;
  let ville: Ville | null;
  if (accountType === "VIP") {
    if (!(Number(client.vip_price_per_lb) > 0)) return fail("Fixez d'abord le prix par livre de ce client.", 409);
    ville = dokasavTariffVille({ account_type: accountType, city: client.city });
  } else {
    if (!code(client.ville_id)) return fail("Passez ce client en VIP avec son prix par livre (Modifier la fiche).", 409);
    const { data, error: villeError } = await db.from("villes").select(VILLE_COLUMNS).eq("id", client.ville_id).maybeSingle();
    if (villeError) throw villeError;
    if (!data || !data.active) return fail("La ville du client est désactivée. Passez ce client en VIP (Modifier la fiche).", 409);
    ville = data as Ville;
  }
  const tarif = villeForClient({ account_type: accountType, vip_price_per_lb: client.vip_price_per_lb, ville });
  return {
    ok: true,
    price: (p: Row) => {
      const result = computePrice(Number(p.weight) || 0, accountType, tarif);
      return result ? tarifPriceFor(p as never, result.price) : null;
    },
  };
}

/* ─────────────────────────── Actions ─────────────────────────── */

/** Prix VIP au livre d'un client ; option : recalcule ses colis disponibles non facturés. */
export async function setVipPrice(db: any, input: { customerCode: string; price: unknown; reprice: boolean; audit: Audit }): Promise<Ok<{ repriced: number }> | Fail> {
  const price = readMoney(input.price, 1000);
  if (price === null || price <= 0) return fail("Prix par livre invalide (ex. 2,50).");
  const update = await db.from("clients").update({ account_type: "VIP", vip_price_per_lb: price }).eq("customer_code", input.customerCode).select("id");
  if (update.error) throw update.error;
  if (!(update.data ?? []).length) return fail("Créez d'abord la fiche de ce client.", 409);
  let repriced = 0;
  if (input.reprice) {
    const tariff = await tariffFor(db, input.customerCode);
    if (!tariff.ok) return tariff;
    const rate = await readUsdRate(db);
    const { data, error } = await db.from("packages").select(PARCEL_COLUMNS)
      .eq("customer_code", input.customerCode).eq("status", "Disponible").is("invoice_id", null).eq("archived", false);
    if (error) throw error;
    for (const p of (data ?? []) as Row[]) {
      if (specialPackageInfo(p as never).isSpecial) continue;
      const next = tariff.price(p);
      if (next === null) continue;
      const res = await db.from("packages").update({ price_usd: next, price_htg: round2(next * rate) }).eq("id", p.id).is("invoice_id", null);
      if (res.error) throw res.error;
      repriced++;
    }
  }
  await input.audit("Prix VIP client", `${price.toFixed(2)} USD/lb${input.reprice ? ` · ${repriced} colis recalculés` : ""} · espace Dokasav`, "", input.customerCode);
  return { ok: true, repriced };
}

/**
 * Tarif automatique des colis Dokasav sans prix (non facturés, non archivés, non remis,
 * pas spéciaux, avec un poids) : prix au livre du client, montant HTG au taux Dokasav.
 * Remplace, pour les clients sur une ville Dokasav, le tarif que la synchronisation
 * STANDA applique seulement aux clients liés à une ville STANDA. Silencieux si le
 * client n'a pas encore de prix au livre.
 */
export async function priceUnpricedParcels(db: any, customerCode: string): Promise<number> {
  const { data, error } = await db.from("packages").select(PARCEL_COLUMNS)
    .eq("customer_code", customerCode).is("invoice_id", null).or("archived.is.null,archived.eq.false").not("status", "in", "(\"Livré\",\"Facturé\")").limit(1000);
  if (error) throw error;
  const rows = ((data ?? []) as Row[]).filter((p) => !(Number(p.price_usd) > 0) && Number(p.weight) > 0 && !specialPackageInfo(p as never).isSpecial);
  if (!rows.length) return 0;
  const tariff = await tariffFor(db, customerCode);
  if (!tariff.ok) return 0;
  const rate = await readUsdRate(db);
  if (!(rate > 0)) return 0; // sans taux du dollar, pas de montant HTG faux
  let priced = 0;
  for (const p of rows) {
    const next = tariff.price(p);
    if (next === null || !(next > 0)) continue;
    // Écrit seulement si le colis est toujours sans prix et sans facture.
    const res = await db.from("packages").update({ price_usd: next, price_htg: round2(next * rate) })
      .eq("id", p.id).is("invoice_id", null).or("price_usd.is.null,price_usd.eq.0").select("id");
    if (res.error) throw res.error;
    priced += (res.data ?? []).length;
  }
  return priced;
}

/** Correction d'un colis non facturé : poids, contenu, quantité, prix, taxe. */
export async function updateParcel(db: any, input: {
  id: string; codes: Set<string>; normalize: (c: string) => string; body: Row; audit: Audit;
}): Promise<Ok<object> | Fail> {
  const found = await readParcels(db, [input.id], input.codes, input.normalize);
  if (!found.ok) return found;
  const p = found.rows[0];
  if (locked(p)) return fail(lockedReason, 409);
  const b = input.body;
  const patch: Row = {};
  const changes: string[] = [];
  if (b.weight !== undefined && code(b.weight) !== "") {
    const weight = readMoney(b.weight, 2000);
    if (weight === null) return fail("Poids invalide.");
    if (weight !== round2(Number(p.weight) || 0)) { patch.weight = weight; changes.push(`poids ${p.weight ?? 0} → ${weight} lb`); }
  }
  if (b.content !== undefined) {
    const content = code(b.content).slice(0, 300);
    if (content !== code(p.content)) { patch.content = content; changes.push("contenu"); }
  }
  if (b.quantity !== undefined) {
    const quantity = Number(b.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) return fail("Quantité invalide.");
    if (quantity !== (Number(p.quantity) || 1)) { patch.quantity = quantity; changes.push(`quantité ${quantity}`); }
  }
  const rate = await readUsdRate(db);
  const special = specialPackageInfo(p as never).isSpecial;
  const typedPrice = b.price_usd !== undefined && code(b.price_usd) !== "" ? readMoney(b.price_usd) : undefined;
  if (typedPrice === null) return fail("Prix invalide.");
  if (typedPrice !== undefined && typedPrice !== round2(Number(p.price_usd) || 0)) {
    patch.price_usd = typedPrice; patch.price_htg = round2(typedPrice * rate);
    // Colis spécial : le prix saisi devient son prix fixé.
    if (special) patch.mcpack_data = withSpecialPrice(p.mcpack_data, typedPrice);
    changes.push(`prix ${typedPrice.toFixed(2)} USD`);
  } else if (patch.weight !== undefined && !special && code(p.status) === "Disponible") {
    // Nouveau poids sur un colis déjà tarifé : on recalcule avec le tarif du client.
    const tariff = await tariffFor(db, code(p.customer_code));
    if (tariff.ok) {
      const next = tariff.price({ ...p, weight: patch.weight });
      if (next !== null) { patch.price_usd = next; patch.price_htg = round2(next * rate); changes.push(`prix recalculé ${next.toFixed(2)} USD`); }
    } else return fail(`${tariff.reason} Ou bien encodez le prix du colis.`, tariff.status);
  }
  if (b.tax_usd !== undefined && code(b.tax_usd) !== "") {
    const taxUsd = readMoney(b.tax_usd);
    if (taxUsd === null) return fail("Taxe invalide.");
    if (taxUsd !== round2(Number(p.tax_usd) || 0)) { patch.tax_usd = taxUsd; patch.tax_htg = round2(taxUsd * rate); changes.push(`taxe ${taxUsd.toFixed(2)} USD`); }
  }
  if (!changes.length) return fail("Aucun changement à enregistrer.");
  const res = await db.from("packages").update(patch).eq("id", p.id).is("invoice_id", null).select("id");
  if (res.error) throw res.error;
  if (!(res.data ?? []).length) return fail(lockedReason, 409);
  await input.audit("Colis corrigé", `${changes.join(" · ")} · espace Dokasav`, trackingOf(p), code(p.customer_code));
  return { ok: true };
}

/** Prix d'un colis spécial (remplace un prix existant ; null = retirer). */
export async function setParcelSpecialPrice(db: any, input: {
  id: string; price: unknown; codes: Set<string>; normalize: (c: string) => string; audit: Audit;
}): Promise<Ok<{ price: number | null }> | Fail> {
  const found = await readParcels(db, [input.id], input.codes, input.normalize);
  if (!found.ok) return found;
  const p = found.rows[0];
  if (locked(p)) return fail(lockedReason, 409);
  if (!specialPackageInfo(p as never).isSpecial) return fail("Ce colis n'est pas un colis spécial.");
  const price = input.price === null || code(input.price) === "" ? null : readMoney(input.price);
  if (input.price !== null && code(input.price) !== "" && price === null) return fail("Prix invalide.");
  const rate = await readUsdRate(db);
  const priceUsd = price ?? 0;
  const res = await db.from("packages").update({ mcpack_data: withSpecialPrice(p.mcpack_data, price), price_usd: priceUsd, price_htg: round2(priceUsd * rate) })
    .eq("id", p.id).is("invoice_id", null).select("id");
  if (res.error) throw res.error;
  if (!(res.data ?? []).length) return fail(lockedReason, 409);
  await input.audit("Prix colis spécial", `${price === null ? "Prix retiré" : `Prix ${price.toFixed(2)} USD`} · espace Dokasav`, trackingOf(p), code(p.customer_code));
  return { ok: true, price };
}

/** Marquer un colis comme spécial (téléphone, laptop…) : il perd son prix au poids. */
export async function markParcelSpecial(db: any, input: {
  id: string; kind: unknown; note: unknown; codes: Set<string>; normalize: (c: string) => string; audit: Audit;
}): Promise<Ok<object> | Fail> {
  const kind = code(input.kind) as ManualSpecialPackageKind;
  if (!MANUAL_SPECIAL_PACKAGE_KINDS.includes(kind)) return fail("Type de colis spécial invalide.");
  const found = await readParcels(db, [input.id], input.codes, input.normalize);
  if (!found.ok) return found;
  const p = found.rows[0];
  if (locked(p)) return fail(lockedReason, 409);
  const note = code(input.note).slice(0, 200);
  if (kind === "Autre" && !note) return fail("Précisez pourquoi ce colis est spécial.");
  const metadata = withManualSpecialPackageMetadata((p.mcpack_data ?? {}) as Record<string, string>, kind, note);
  const priceUsd = tarifPriceFor({ ...p, mcpack_data: metadata } as never, 0);
  const rate = await readUsdRate(db);
  const res = await db.from("packages").update({ mcpack_data: metadata, price_usd: priceUsd, price_htg: round2(priceUsd * rate) })
    .eq("id", p.id).is("invoice_id", null).select("id");
  if (res.error) throw res.error;
  if (!(res.data ?? []).length) return fail(lockedReason, 409);
  await input.audit("Colis spécial", `${kind}${note ? ` · ${note}` : ""} · espace Dokasav`, trackingOf(p), code(p.customer_code));
  return { ok: true };
}

/** Archiver / désarchiver un colis non facturé (le colis n'est jamais effacé). */
export async function archiveParcel(db: any, input: {
  id: string; archived: boolean; by: string; codes: Set<string>; normalize: (c: string) => string; audit: Audit;
}): Promise<Ok<object> | Fail> {
  const found = await readParcels(db, [input.id], input.codes, input.normalize);
  if (!found.ok) return found;
  const p = found.rows[0];
  if (input.archived && code(p.invoice_id)) return fail("Ce colis est sur une facture : annulez d'abord la facture.", 409);
  if (input.archived && code(p.status) === "Livré") return fail("Ce colis est déjà remis : il ne s'archive pas.", 409);
  const patch = input.archived
    ? { archived: true, archived_at: new Date().toISOString(), archived_by: input.by }
    : { archived: false, archived_at: null, archived_by: null };
  let query = db.from("packages").update(patch).eq("id", p.id);
  if (input.archived) query = query.is("invoice_id", null);
  const res = await query.select("id");
  if (res.error) throw res.error;
  if (!(res.data ?? []).length) return fail("Ce colis vient d'être facturé. Actualisez l'écran.", 409);
  await input.audit(input.archived ? "Colis archivé" : "Colis désarchivé", "espace Dokasav", trackingOf(p), code(p.customer_code));
  return { ok: true };
}

/**
 * Taxe sur un ou plusieurs colis non facturés d'UN client (comme « Mettre la
 * taxe » de la fiche client STANDA). 0 = retirer la taxe.
 */
export async function setParcelsTax(db: any, input: {
  ids: string[]; tax: unknown; codes: Set<string>; normalize: (c: string) => string; audit: Audit;
}): Promise<Ok<{ updated: number }> | Fail> {
  const ids = Array.from(new Set(input.ids));
  if (!ids.length || ids.length > 200) return fail("Choisissez entre 1 et 200 colis.");
  const tax = readMoney(input.tax);
  if (tax === null) return fail("Montant de taxe invalide.");
  const found = await readParcels(db, ids, input.codes, input.normalize);
  if (!found.ok) return found;
  if (found.rows.some(locked)) return fail(lockedReason, 409);
  const customers = new Set(found.rows.map((p) => input.normalize(code(p.customer_code))));
  if (customers.size !== 1) return fail("Choisissez les colis d'un seul client.");
  const rate = await readUsdRate(db);
  const res = await db.from("packages").update({ tax_usd: tax, tax_htg: round2(tax * rate) })
    .in("id", ids).is("invoice_id", null).eq("archived", false).not("status", "in", "(\"Livré\",\"Facturé\")").select("id");
  if (res.error) throw res.error;
  const updated = (res.data ?? []).length;
  if (!updated) return fail(lockedReason, 409);
  const done = new Set((res.data ?? []).map((r: Row) => code(r.id)));
  const rows = found.rows.filter((p) => done.has(code(p.id)));
  await input.audit("Taxe colis", `${tax > 0 ? `Taxe ${tax.toFixed(2)} USD` : "Taxe retirée"} · ${rows.map(trackingOf).join(", ")} · espace Dokasav`, trackingOf(rows[0]), code(rows[0].customer_code));
  return { ok: true, updated };
}

/**
 * MODIFIER UNE FACTURE (espace Dokasav) — préparation.
 * Vérifie AVANT toute suppression la nouvelle liste de colis et leurs corrections :
 * chaque colis est un colis Dokasav du même client, soit sur la facture modifiée,
 * soit au comptoir sans facture. Retourne `apply`, à appeler une fois l'ancienne
 * facture supprimée : poids, taxe et prix fixe (colis spécial) sont alors écrits,
 * le prix au poids étant recalculé au tarif du client et au taux Dokasav.
 */
export async function planInvoiceRevision(db: any, input: {
  invoiceId: string; customerCode: string; lines: unknown; codes: Set<string>; normalize: (c: string) => string;
}): Promise<Ok<{ ids: string[]; apply: () => Promise<void> }> | Fail> {
  const raw = Array.isArray(input.lines) ? (input.lines as Row[]) : [];
  if (!raw.length || raw.length > 100) return fail("Choisissez entre 1 et 100 colis pour la nouvelle facture.");
  const ids = Array.from(new Set(raw.map((l) => code(l?.id))));
  if (ids.length !== raw.length || ids.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) return fail("Sélection de colis invalide.");
  const { data, error } = await db.from("packages").select(PARCEL_COLUMNS).in("id", ids);
  if (error) throw error;
  const rows = (data ?? []) as Row[];
  if (rows.length !== ids.length) return fail("Un colis est introuvable. Actualisez l'écran.", 404);
  const byId = new Map(rows.map((p) => [code(p.id), p]));
  // Un colis archivé sur la facture : refus AVANT la suppression (il ne serait pas refacturable).
  const onInvoice = await db.from("packages").select("id").eq("invoice_id", input.invoiceId).eq("archived", true).limit(1);
  if (onInvoice.error) throw onInvoice.error;
  if ((onInvoice.data ?? []).length) return fail("Un colis de cette facture est archivé : désarchivez-le avant de modifier la facture.", 409);
  for (const p of rows) {
    // Code identique à celui de la facture (le moteur de facture compare le code exact).
    if (code(p.customer_code) !== code(input.customerCode)) return fail("La facture ne peut contenir que les colis de ce client.", 403);
    if (!input.codes.has(input.normalize(code(p.customer_code)))) return fail("Ces colis ne sont pas à un client Dokasav.", 403);
    const onThis = code(p.invoice_id) === input.invoiceId;
    const free = !code(p.invoice_id) && code(p.status) === "Disponible" && !p.archived;
    if (!onThis && !free) return fail(`Le colis ${trackingOf(p) || "?"} n'est pas disponible au comptoir.`, 409);
    if (p.archived) return fail(`Le colis ${trackingOf(p) || "?"} est archivé : désarchivez-le avant de modifier la facture.`, 409);
    if (onThis && code(p.status) === "Livré") return fail("Des colis de cette facture sont déjà remis : elle ne peut plus être modifiée.", 409);
  }
  // Toujours vérifié (fiche client + prix par livre) : la nouvelle facture en a besoin même sans colis au poids.
  const tariff = await tariffFor(db, input.customerCode);
  if (!tariff.ok) return tariff;
  const rate = await readUsdRate(db);
  if (!(rate > 0)) return fail("Taux du dollar introuvable. Vérifiez Réglages.", 409);

  const patches: Array<{ id: string; patch: Row }> = [];
  for (const line of raw) {
    const p = byId.get(code(line.id))!;
    const label = trackingOf(p) || "colis";
    const patch: Row = {};
    const tax = code(line.tax_usd) === "" ? 0 : readMoney(line.tax_usd);
    if (tax === null) return fail(`Taxe invalide pour ${label}.`);
    patch.tax_usd = tax; patch.tax_htg = round2(tax * rate);
    if (specialPackageInfo(p as never).isSpecial) {
      const price = readMoney(line.price_usd);
      if (price === null || price <= 0) return fail(`Fixez le prix du colis spécial ${label}.`);
      patch.price_usd = price; patch.price_htg = round2(price * rate);
      patch.mcpack_data = withSpecialPrice(p.mcpack_data, price);
    } else {
      // Poids non envoyé = poids enregistré, gardé tel quel (pas réécrit).
      const typed = code(line.weight) !== "";
      const weight = typed ? readMoney(line.weight, 2000) : Number(p.weight) || 0;
      if (weight === null || weight <= 0) return fail(`Poids invalide pour ${label}.`);
      const price = tariff.price({ ...p, weight });
      if (price === null || !(price > 0)) return fail(`Prix introuvable pour ${label} : vérifiez le prix par livre du client.`, 409);
      if (typed) patch.weight = weight;
      patch.price_usd = price; patch.price_htg = round2(price * rate);
    }
    patches.push({ id: code(p.id), patch });
  }
  return {
    ok: true, ids,
    apply: async () => {
      for (const { id, patch } of patches) {
        const res = await db.from("packages").update(patch).eq("id", id).is("invoice_id", null).select("id");
        if (res.error) throw res.error;
        if (!(res.data ?? []).length) throw new Error("colis facturé entre-temps");
      }
    },
  };
}
