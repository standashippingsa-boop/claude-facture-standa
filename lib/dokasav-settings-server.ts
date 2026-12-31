import { DOKASAV_BRAND_KEY, parseDokasavBrand } from "@/lib/invoice-brand";

/**
 * RÉGLAGES DE L'ESPACE DOKASAV (serveur, clé service).
 * ═════════════════════════════════════════════════════
 * - Coordonnées imprimées sur les factures, reçus et tickets Dokasav
 *   (app_settings.dokasav_brand, le même réglage que dans Paramètres STANDA).
 * - Courriels automatiques aux clients Dokasav : oui / non
 *   (app_settings.dokasav_notify = {"enabled": true|false} ; absent = oui).
 * - Comptes des employés Dokasav (rôle « dokasav », même espace). Seul le
 *   compte principal (le plus ancien) les gère : un employé ne peut pas
 *   bloquer le propriétaire. Bloquer = connexion refusée, historique gardé.
 * L'administration STANDA peut changer leur mot de passe ou les supprimer
 * (Paramètres › Personnel) ; le blocage se lève depuis ce compte principal.
 */
type Row = Record<string, any>;
type Fail = { ok: false; reason: string; status: number };
type Audit = (action: string, details: string, ref: string, customer: string) => Promise<void>;

export const DOKASAV_NOTIFY_KEY = "dokasav_notify";
const BLOCK_DURATION = "876000h"; // ~100 ans : « bloqué » jusqu'au déblocage

/** Même identifiant de connexion que lib/authx.ts (module navigateur, non importable ici). */
const staffEmail = (u: string) => `${u.trim().toLowerCase()}@staff.standacommercialsa.com`;
const code = (value: unknown) => String(value ?? "").trim();
const fail = (reason: string, status = 400): Fail => ({ ok: false, reason, status });
/** Début et fin alphanumériques, sans « .. » : un identifiant que Supabase Auth accepte comme adresse. */
const USERNAME = /^[a-z0-9](?:[a-z0-9._-]{1,38})[a-z0-9]$/i;
const validUsername = (u: string) => USERNAME.test(u) && !u.includes("..");

/** Lit {"enabled": bool} ; absent ou illisible = activé. */
export function dokasavNotifyEnabled(raw: unknown): boolean {
  try {
    const v = typeof raw === "string" ? JSON.parse(raw || "{}") : (raw ?? {});
    return v?.enabled !== false;
  } catch { return true; }
}

async function readAccounts(db: any): Promise<Row[]> {
  const { data, error } = await db.from("staff").select("id, auth_user_id, username, prenom, nom, phone, created_at")
    .eq("role", "dokasav").order("created_at", { ascending: true }).order("id");
  if (error) throw error;
  return (data ?? []) as Row[];
}

const isBlocked = (user: Row | null | undefined) => {
  const until = Date.parse(code(user?.banned_until));
  return Number.isFinite(until) && until > Date.now();
};

export async function readDokasavSettings(db: any, meId: string) {
  const [settings, accounts] = await Promise.all([
    db.from("app_settings").select("key, value").in("key", [DOKASAV_BRAND_KEY, DOKASAV_NOTIFY_KEY]),
    readAccounts(db),
  ]);
  if (settings.error) throw settings.error;
  const byKey = Object.fromEntries(((settings.data ?? []) as Row[]).map((row) => [row.key, row.value]));
  const ownerId = code(accounts[0]?.id);
  const users = await Promise.all(accounts.map((a) => a.auth_user_id
    ? db.auth.admin.getUserById(a.auth_user_id).then((r: any) => (r.error ? undefined : r.data?.user ?? null)).catch(() => undefined)
    : Promise.resolve(null)));
  return {
    brand: parseDokasavBrand(byKey[DOKASAV_BRAND_KEY]),
    notify_enabled: dokasavNotifyEnabled(byKey[DOKASAV_NOTIFY_KEY]),
    can_manage: meId === ownerId,
    accounts: accounts.map((a, i) => ({
      id: code(a.id), username: code(a.username), name: [code(a.prenom), code(a.nom)].filter(Boolean).join(" "),
      // null = état inconnu (lecture Supabase Auth impossible) : l'écran ne prétend pas « actif ».
      phone: code(a.phone), owner: code(a.id) === ownerId, me: code(a.id) === meId, blocked: users[i] === undefined ? null : isBlocked(users[i]),
    })),
  };
}

export async function saveDokasavBrand(db: any, input: { brand: unknown; audit: Audit }): Promise<{ ok: true } | Fail> {
  if (!input.brand || typeof input.brand !== "object") return fail("Coordonnées manquantes.");
  const clean = parseDokasavBrand(input.brand);
  const { error } = await db.from("app_settings").upsert({ key: DOKASAV_BRAND_KEY, value: JSON.stringify(clean) }, { onConflict: "key" });
  if (error) throw error;
  await input.audit("Réglages Dokasav", "Coordonnées des factures modifiées · espace Dokasav", "", "");
  return { ok: true };
}

export async function saveDokasavNotify(db: any, input: { enabled: boolean; audit: Audit }): Promise<{ ok: true } | Fail> {
  const { error } = await db.from("app_settings").upsert({ key: DOKASAV_NOTIFY_KEY, value: JSON.stringify({ enabled: input.enabled }) }, { onConflict: "key" });
  if (error) throw error;
  await input.audit("Réglages Dokasav", `Courriels automatiques aux clients : ${input.enabled ? "activés" : "désactivés"} · espace Dokasav`, "", "");
  return { ok: true };
}

/** Vrai si ce compte est le compte principal Dokasav (le plus ancien). */
export async function isDokasavOwner(db: any, meId: string): Promise<boolean> {
  const accounts = await readAccounts(db);
  return !!meId && code(accounts[0]?.id) === meId;
}

/** Gestion des comptes : réservée au compte principal. */
async function ownerGuard(db: any, meId: string): Promise<Row[] | Fail> {
  const accounts = await readAccounts(db);
  if (code(accounts[0]?.id) !== meId) return fail("Seul le compte principal Dokasav gère les comptes.", 403);
  return accounts;
}

export async function manageDokasavAccount(db: any, input: { meId: string; body: Row; audit: Audit }): Promise<{ ok: true } | Fail> {
  const accounts = await ownerGuard(db, input.meId);
  if (!Array.isArray(accounts)) return accounts;
  const action = code(input.body.action);
  const password = String(input.body.password ?? "");

  if (action === "create_account") {
    const username = code(input.body.username).toLowerCase();
    const prenom = code(input.body.prenom).slice(0, 60);
    const nom = code(input.body.nom).slice(0, 60);
    const phone = code(input.body.phone).slice(0, 30);
    if (!validUsername(username)) return fail("Identifiant : 3 à 40 caractères (lettres, chiffres, point, tiret).");
    if (!prenom) return fail("Prénom obligatoire.");
    if (password.length < 10) return fail("Mot de passe : 10 caractères minimum.");
    // ilike sans jokers : « _ » et « % » sont pris au pied de la lettre.
    const taken = await db.from("staff").select("id").ilike("username", username.replace(/[\\_%]/g, "\\$&")).limit(1);
    if (taken.error) throw taken.error;
    if ((taken.data ?? []).length) return fail("Cet identifiant est déjà pris.", 409);
    const created = await db.auth.admin.createUser({ email: staffEmail(username), password, email_confirm: true });
    if (created.error || !created.data?.user) {
      return fail(/already/i.test(code(created.error?.message)) ? "Cet identifiant est déjà pris." : "Compte non créé. Réessayez.", 409);
    }
    const insert = await db.from("staff").insert({ auth_user_id: created.data.user.id, role: "dokasav", username, prenom, nom, phone, email: "", id_number: "", id_photo_url: "", pickup_ville_id: null });
    if (insert.error) {
      await db.auth.admin.deleteUser(created.data.user.id).catch(() => null);
      throw insert.error;
    }
    await input.audit("Compte Dokasav créé", `${username} (${[prenom, nom].filter(Boolean).join(" ")}) · espace Dokasav`, username, "");
    return { ok: true };
  }

  const target = accounts.find((a) => code(a.id) === code(input.body.account_id));
  if (!target?.auth_user_id) return fail("Compte introuvable. Actualisez l'écran.", 404);

  if (action === "reset_account_password") {
    if (password.length < 10) return fail("Mot de passe : 10 caractères minimum.");
    const r = await db.auth.admin.updateUserById(target.auth_user_id, { password });
    if (r.error) return fail("Mot de passe non modifié. Réessayez.", 409);
    await input.audit("Compte Dokasav", `${code(target.username)} · nouveau mot de passe · espace Dokasav`, code(target.username), "");
    return { ok: true };
  }
  if (action === "block_account") {
    const block = input.body.blocked !== false;
    if (block && code(target.id) === input.meId) return fail("Vous ne pouvez pas bloquer votre propre compte.");
    const r = await db.auth.admin.updateUserById(target.auth_user_id, { ban_duration: block ? BLOCK_DURATION : "none" });
    if (r.error) return fail("Modification impossible. Réessayez.", 409);
    await input.audit("Compte Dokasav", `${code(target.username)} · ${block ? "bloqué" : "débloqué"} · espace Dokasav`, code(target.username), "");
    return { ok: true };
  }
  return fail("Action inconnue.");
}
