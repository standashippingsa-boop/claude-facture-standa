import { randomUUID } from "node:crypto";
import type { Ville } from "@/lib/types";

/**
 * TAUX DU DOLLAR ET VILLES PROPRES À DOKASAV (serveur, clé service).
 * ══════════════════════════════════════════════════════════════════
 * - app_settings.dokasav_usd_rate : taux HTG pour 1 USD utilisé UNIQUEMENT pour
 *   les clients Dokasav (factures, prix HTG des colis, ticket). Vide = taux STANDA.
 *   Le taux STANDA (exchange_rate id=1) n'est jamais modifié ici.
 * - app_settings.dokasav_villes : liste JSON [{id, name, pickup, active}] des villes
 *   de retrait Dokasav. La fiche client garde le nom (clients.city) et le lieu de
 *   retrait (clients.pickup_location) ; ville_id reste vide : les villes et les prix
 *   STANDA ne sont pas touchés.
 * Les clients Dokasav sont VIP : le prix vient de leur prix au livre, la ville ne
 * sert qu'à l'affichage. Pour le moteur de facture, une ville « Dokasav » active
 * sans tarif est donc fournie (dokasavTariffVille).
 */
type Row = Record<string, any>;
type Fail = { ok: false; reason: string; status: number };
type Audit = (action: string, details: string, ref: string, customer: string) => Promise<void>;

export const DOKASAV_RATE_KEY = "dokasav_usd_rate";
export const DOKASAV_VILLES_KEY = "dokasav_villes";
export type DokasavVille = { id: string; name: string; pickup: string; active: boolean };

const code = (value: unknown) => String(value ?? "").trim();
const fail = (reason: string, status = 400): Fail => ({ ok: false, reason, status });
const ID = /^[0-9a-f-]{36}$/i;
const MAX_VILLES = 200;

/** Taux enregistré (> 0) ou null. */
export function parseDokasavRate(raw: unknown): number | null {
  const n = Number(code(raw).replace(",", "."));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 10000) / 10000 : null;
}

export async function readDokasavRates(db: any): Promise<{ own: number | null; standa: number; rate: number }> {
  const [own, standa] = await Promise.all([
    db.from("app_settings").select("value").eq("key", DOKASAV_RATE_KEY).maybeSingle(),
    db.from("exchange_rate").select("usd_rate").eq("id", 1).maybeSingle(),
  ]);
  if (own.error) throw own.error;
  if (standa.error) throw standa.error;
  const ownRate = parseDokasavRate(own.data?.value);
  const standaRate = Number(standa.data?.usd_rate) || 0;
  return { own: ownRate, standa: standaRate, rate: ownRate ?? standaRate };
}

/** Taux appliqué aux clients Dokasav : le sien, sinon celui de STANDA. */
export async function readDokasavRate(db: any): Promise<number> {
  return (await readDokasavRates(db)).rate;
}

export async function saveDokasavRate(db: any, input: { rate: unknown; audit: Audit }): Promise<{ ok: true } | Fail> {
  const raw = code(input.rate);
  if (!raw) {
    const { error } = await db.from("app_settings").delete().eq("key", DOKASAV_RATE_KEY);
    if (error) throw error;
    await input.audit("Réglages Dokasav", "Taux du dollar : retour au taux STANDA · espace Dokasav", "", "");
    return { ok: true };
  }
  const rate = parseDokasavRate(raw);
  if (rate === null || rate < 10 || rate > 1000) return fail("Taux invalide : entre 10 et 1 000 HTG pour 1 USD (ex. 132,50).");
  const { error } = await db.from("app_settings").upsert({ key: DOKASAV_RATE_KEY, value: String(rate) }, { onConflict: "key" });
  if (error) throw error;
  await input.audit("Réglages Dokasav", `Taux du dollar : 1 USD = ${rate} HTG · espace Dokasav`, "", "");
  return { ok: true };
}

/** Liste JSON tolérante : entrées illisibles ignorées. */
export function parseDokasavVilles(raw: unknown): DokasavVille[] {
  let list: unknown;
  try { list = typeof raw === "string" ? JSON.parse(raw || "[]") : raw; } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.flatMap((v: any) => {
    const id = code(v?.id);
    const name = code(v?.name).slice(0, 80);
    return ID.test(id) && name ? [{ id, name, pickup: code(v?.pickup).slice(0, 200), active: v?.active !== false }] : [];
  });
}

async function readVillesRaw(db: any): Promise<{ raw: string | null; list: DokasavVille[] }> {
  const { data, error } = await db.from("app_settings").select("value").eq("key", DOKASAV_VILLES_KEY).maybeSingle();
  if (error) throw error;
  const raw = data ? String(data.value ?? "") : null;
  return { raw, list: parseDokasavVilles(raw).sort((a, b) => a.name.localeCompare(b.name, "fr")) };
}

export async function readDokasavVilles(db: any): Promise<DokasavVille[]> {
  return (await readVillesRaw(db)).list;
}

const sameName = (a: string, b: string) => a.localeCompare(b, "fr", { sensitivity: "base" }) === 0;

/**
 * Ville passée au moteur de prix pour un client Dokasav VIP : active, sans tarif
 * (le prix vient du prix au livre du client). Autre type de compte : sa ville STANDA.
 */
export function dokasavTariffVille(client: { account_type?: string | null; city?: string | null; ville?: Ville | null }): Ville | null {
  if (code(client.account_type) !== "VIP") return client.ville ?? null;
  return {
    id: "", name: code(client.city) || code(client.ville?.name) || "Dokasav",
    price_personal: 0, price_business: 0, tax_personal: 0, tax_business: 0, fixed_fee: 0, active: true,
  };
}

/** Mise à jour des fiches clients Dokasav portant l'ancienne ville (par paquets de codes). */
async function retagClients(db: any, codes: string[], oldName: string, next: { city: string; pickup_location: string }): Promise<number> {
  let changed = 0;
  for (let i = 0; i < codes.length; i += 200) {
    const slice = codes.slice(i, i + 200);
    // Seulement les fiches sur une ville Dokasav (sans ville STANDA).
    const { data, error } = await db.from("clients").select("id, city").in("customer_code", slice).is("ville_id", null);
    if (error) throw error;
    const ids = ((data ?? []) as Row[]).filter((c) => sameName(code(c.city), oldName)).map((c) => code(c.id));
    if (!ids.length) continue;
    const update = await db.from("clients").update(next).in("id", ids).select("id");
    if (update.error) throw update.error;
    changed += (update.data ?? []).length;
  }
  return changed;
}

/** Ajouter, modifier, activer / désactiver une ville Dokasav. */
export async function manageDokasavVille(db: any, input: { body: Row; codes: string[]; audit: Audit }): Promise<{ ok: true; ville: DokasavVille } | Fail> {
  const action = code(input.body.action);
  const { raw, list } = await readVillesRaw(db);
  const conflict = fail("La liste des villes vient d'être modifiée par un autre compte. Actualisez l'écran.", 409);
  // Écriture conditionnelle : refusée si la liste a changé depuis la lecture (deux comptes en même temps).
  const save = async (next: DokasavVille[]): Promise<boolean> => {
    const value = JSON.stringify(next);
    if (raw === null) {
      const { error } = await db.from("app_settings").insert({ key: DOKASAV_VILLES_KEY, value });
      if (error && String(error.code) === "23505") return false;
      if (error) throw error;
      return true;
    }
    const { data, error } = await db.from("app_settings").update({ value }).eq("key", DOKASAV_VILLES_KEY).eq("value", raw).select("key");
    if (error) throw error;
    return (data ?? []).length > 0;
  };

  if (action === "toggle_ville") {
    const target = list.find((v) => v.id === code(input.body.ville_id));
    if (!target) return fail("Ville introuvable. Actualisez l'écran.", 404);
    const ville = { ...target, active: input.body.active !== false };
    if (!(await save(list.map((v) => (v.id === ville.id ? ville : v))))) return conflict;
    await input.audit("Ville Dokasav", `${ville.name} · ${ville.active ? "activée" : "désactivée"} · espace Dokasav`, "", "");
    return { ok: true, ville };
  }

  const name = code(input.body.name).replace(/\s+/g, " ").slice(0, 80);
  const pickup = code(input.body.pickup).replace(/\s+/g, " ").slice(0, 200);
  if (!name) return fail("Nom de la ville obligatoire.");

  if (action === "create_ville") {
    if (list.length >= MAX_VILLES) return fail(`${MAX_VILLES} villes au maximum.`);
    if (list.some((v) => sameName(v.name, name))) return fail("Cette ville existe déjà dans votre liste.", 409);
    const ville: DokasavVille = { id: randomUUID(), name, pickup, active: true };
    if (!(await save([...list, ville]))) return conflict;
    await input.audit("Ville Dokasav", `${name} ajoutée${pickup ? ` · retrait : ${pickup}` : ""} · espace Dokasav`, "", "");
    return { ok: true, ville };
  }

  if (action === "update_ville") {
    const target = list.find((v) => v.id === code(input.body.ville_id));
    if (!target) return fail("Ville introuvable. Actualisez l'écran.", 404);
    if (list.some((v) => v.id !== target.id && sameName(v.name, name))) return fail("Cette ville existe déjà dans votre liste.", 409);
    const ville = { ...target, name, pickup };
    if (!(await save(list.map((v) => (v.id === ville.id ? ville : v))))) return conflict;
    // Les fiches des clients de cette ville suivent le nouveau nom et le nouveau lieu de retrait.
    const moved = target.name !== name || target.pickup !== pickup
      ? await retagClients(db, input.codes, target.name, { city: name, pickup_location: pickup })
      : 0;
    await input.audit("Ville Dokasav", `${target.name} → ${name}${pickup ? ` · retrait : ${pickup}` : ""}${moved ? ` · ${moved} fiche(s) client mise(s) à jour` : ""} · espace Dokasav`, "", "");
    return { ok: true, ville };
  }
  return fail("Action inconnue.");
}
