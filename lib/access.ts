import { StaffRole } from "./types";

/**
 * CONTRÔLE D'ACCÈS CENTRALISÉ (RBAC) — Standa Commercial
 * ══════════════════════════════════════════════════════════
 * Yon SÈL sous verite pou "ki wòl ka al ki paj". Shell la ak Sidebar la
 * tou de sèvi ak li — konsa pa gen 2 lojik diferan (prensip: yon sèl moteur).
 *
 * Wòl yo:
 *   - "admin"  : Administrateur — aksè konplè
 *   - "employe": Employé — zouti travay (koli, kliyan, fakti, sync, scanner)
 *                MEN pa Paramètres/Tarification/Taxes/Utilisateurs/API/Sécurité
 *   - "client" : Kliyan — sèlman espas pèsonèl li (/espace-client)
 *   - "agent_retrait": ajan pwen rekiperasyon — sèlman /espace-remise
 *   - "agent_reception": ajan resepsyon (antre Conduce + chèche kliyan) — sèlman /reception
 *
 * ⚠️ Sekirite reyèl la se sou SÈVÈ a (admin-auth valide wòl la). Gad sa a se
 * pou eksperyans + bloke navigasyon dirèk. Nou pa retire okenn gad ki egziste.
 */

export type AppRole = StaffRole | "client";

/**
 * Paj piblik (pa mande koneksyon)
 *
 * ⚠️ RÈG SEKIRITE ABSOLI — PA JANM AJOUTE "/" NAN LIS SA A.
 *    isPublicPath() sèvi ak startsWith(). Kòm TOUT chemen kòmanse ak "/",
 *    ajoute "/" ta rann sit la NÈT piblik: /clients, /invoices, /settings,
 *    /packages... tout ta louvri san koneksyon. Se yon katastwòf sekirite.
 *    Lè n ap mete Accueil la sou adrès prensipal la, n ap sèvi ak yon
 *    match EGZAK (path === "/"), pa ak yon prefiks.
 */
export const PUBLIC_PREFIXES = [
  // 3 LYEN OFISYÈL YO: /admin-login (admin) · /login (kliyan) · /employe (anplwaye)
  "/login", "/admin-login", "/employe", "/setup", "/reception-login", "/comptable-login", "/dokasav-login",
  "/inscription",                       // ansyen lyen -> redirije sou /login?tab=signup
  "/reset-password", "/nouveau-mot-de-passe", "/confidentialite",
  "/espace-client/connexion",            // koneksyon APLIKASYON an (anndan scope PWA)

  // ── SIT WÈB PIBLIK Standa Commercial ──
  // Vizitè yo (moun ki poko kliyan) dwe ka wè paj sa yo san konekte.
  // Yo pa li okenn done kliyan: tracking piblik la pase pa /api/track.
  "/accueil",                           // paj akèy piblik la
  "/contact",                           // fòm kontak + WhatsApp
  "/agences",                           // lis ajans yo an Ayiti
  "/app",                               // telechaje APK Android kliyan an
  "/guide-adresse",                     // gid adrès SHEIN/Amazon (paj kache, lyen nan Paramètres)
  "/guide-aide",                        // Guide et aide: adrès + fonksyònman + pri pa vil (lyen nan Paramètres)

  // ── PWOGRAM AFFILIATION ──
  // /affiliation: lyen PRIVE (pa nan menu sit la) — kandida yo ranpli fòm nan.
  // /espace-affilie: pòtay afilye yo — jere pa /api/affiliate-portal (cookie
  // apa, PA Supabase Auth), donk li dwe rete "piblik" pou Shell la la kite l
  // jere pwòp aksè li san eseye rezoud yon wòl staff/kliyan.
  "/affiliation",
  "/espace-affilie"
];

/** Paj kliyan (wòl "client" sèlman) */
export const CLIENT_PREFIXES = ["/espace-client"];

/** Paj travay ajan remiz yo. Pa mete paj koneksyon an isit la: li piblik. */
export const PICKUP_AGENT_PREFIXES = ["/espace-remise"];

/** Paj travay ajan resepsyon an (Conduce + chèche kliyan). Pòt koneksyon an piblik. */
export const RECEPTION_AGENT_PREFIXES = ["/reception"];

/** Comptabilité : le comptable n'a accès qu'à cet espace ; l'administrateur aussi. */
export const ACCOUNTING_PREFIXES = ["/comptabilite"];

/** Espace partenaire Dokasav : ses clients seulement, via /api/dokasav-portal. */
export const DOKASAV_PREFIXES = ["/espace-dokasav"];

/**
 * Paj ADMIN sèlman (Employé bloke). Tout lòt paj staff yo louvri pou
 * admin + employé (koli, kliyan, fakti, sync, historique, journal, retraits).
 */
export const ADMIN_ONLY_PREFIXES = ["/annonces", "/challenge", "/settings", "/reviews", "/points-retrait", "/rapports-financiers", "/recu-paiement", "/affiliates", "/comptabilite"];

/**
 * Match yon prefiks ak yon fwontyè segman: "/login" matche "/login" ak
 * "/login/xxx" MEN PA "/login-secret". Yon `startsWith(p)` tou senp ta
 * louvri nenpòt chemen ki jis KÒMANSE ak tèks la — yon fwit aksè.
 */
function underPrefix(path: string, prefixes: string[]): boolean {
  return prefixes.some((p) => path === p || path.startsWith(p + "/"));
}

/** Èske chemen sa a piblik? */
export function isPublicPath(path: string): boolean {
  // Match EGZAK sèlman: /point-retrait se pòt koneksyon an. Nou pa vle yon
  // paj fiti tankou /point-retrait/xxx vin piblik pa erè.
  return path === "/point-retrait" || underPrefix(path, PUBLIC_PREFIXES);
}

/** Èske chemen sa a se yon paj kliyan? */
export function isClientPath(path: string): boolean {
  return underPrefix(path, CLIENT_PREFIXES);
}

/** Èske se espas ki rezève pou ajan ki remèt koli yo? */
export function isPickupAgentPath(path: string): boolean {
  return underPrefix(path, PICKUP_AGENT_PREFIXES);
}

/** Èske se espas ki rezève pou ajan resepsyon an? */
export function isReceptionAgentPath(path: string): boolean {
  return underPrefix(path, RECEPTION_AGENT_PREFIXES);
}

/** Espace comptabilité (comptable + administrateur). */
export function isAccountingPath(path: string): boolean {
  return underPrefix(path, ACCOUNTING_PREFIXES);
}

/** Espace partenaire Dokasav (compte « dokasav » seulement). */
export function isDokasavPath(path: string): boolean {
  return underPrefix(path, DOKASAV_PREFIXES);
}

/** Èske chemen sa a admin-sèlman? */
export function isAdminOnlyPath(path: string): boolean {
  return underPrefix(path, ADMIN_ONLY_PREFIXES);
}

/**
 * Deside si yon wòl gen dwa sou yon chemen (paj staff yo).
 * Retounen { allowed, redirect } — redirect se kote pou voye si refize.
 */
export function resolveAccess(path: string, role: AppRole | null): {
  allowed: boolean; redirect: string | null;
} {
  // Paj piblik: tout moun
  if (isPublicPath(path)) return { allowed: true, redirect: null };

  // Pa gen wòl (pa konekte) -> login apwopriye
  if (!role) {
    if (isClientPath(path)) return { allowed: false, redirect: "/login" };
    if (isPickupAgentPath(path)) return { allowed: false, redirect: "/point-retrait" };
    if (isReceptionAgentPath(path)) return { allowed: false, redirect: "/reception-login" };
    if (isAccountingPath(path)) return { allowed: false, redirect: "/comptable-login" };
    if (isDokasavPath(path)) return { allowed: false, redirect: "/dokasav-login" };
    // Jamais la porte administrateur pour un visiteur : seule l'URL /admin-login tapée à la main y mène.
    return { allowed: false, redirect: "/login" };
  }

  // Kliyan
  if (role === "client") {
    // Kliyan ka al SÈLMAN nan espas kliyan an
    if (isClientPath(path)) return { allowed: true, redirect: null };
    // Si kliyan an tape lyen ajan an, pa fè l retounen nan app kliyan an.
    // Nou voye l sou pòt koneksyon ajan an, ki rete deyò PWA kliyan an.
    if (isPickupAgentPath(path)) return { allowed: false, redirect: "/point-retrait" };
    if (isReceptionAgentPath(path)) return { allowed: false, redirect: "/reception-login" };
    return { allowed: false, redirect: "/espace-client" };
  }

  // Ajan remiz la pa yon employé jeneral: li pa gen dwa sou okenn ekran
  // lojistik/finans, menm si li tape URL yo dirèkteman.
  if (role === "agent_retrait") {
    if (isPickupAgentPath(path)) return { allowed: true, redirect: null };
    if (isClientPath(path)) return { allowed: false, redirect: "/login" };
    return { allowed: false, redirect: "/espace-remise" };
  }

  // Ajan resepsyon an: sèlman /reception, menm rezònman ak ajan remiz la.
  if (role === "agent_reception") {
    if (isReceptionAgentPath(path)) return { allowed: true, redirect: null };
    if (isClientPath(path)) return { allowed: false, redirect: "/login" };
    return { allowed: false, redirect: "/reception" };
  }

  // Comptable : seulement /comptabilite (chiffres), rien d'autre.
  if (role === "comptable") {
    if (isAccountingPath(path)) return { allowed: true, redirect: null };
    if (isClientPath(path)) return { allowed: false, redirect: "/login" };
    return { allowed: false, redirect: "/comptabilite" };
  }

  // Partenaire Dokasav : seulement son espace, aucune page de l'administration.
  if (role === "dokasav") {
    if (isDokasavPath(path)) return { allowed: true, redirect: null };
    if (isClientPath(path)) return { allowed: false, redirect: "/login" };
    return { allowed: false, redirect: "/espace-dokasav" };
  }

  // L'espace Dokasav n'est pas un écran du personnel Standa.
  if (isDokasavPath(path)) return { allowed: false, redirect: "/dokasav-login" };

  // Staff (admin/employe) pa gen dwa nan espas kliyan an
  if (isClientPath(path)) return { allowed: false, redirect: "/login" };

  // Espas remiz la se ekran ajan an sèlman.
  if (isPickupAgentPath(path)) return { allowed: false, redirect: "/point-retrait" };

  // Espas resepsyon an se ekran ajan resepsyon an sèlman.
  if (isReceptionAgentPath(path)) return { allowed: false, redirect: "/reception-login" };

  // Admin: tout paj staff
  if (role === "admin") return { allowed: true, redirect: null };

  // Employé: tout paj staff SÒF admin-only yo
  if (isAdminOnlyPath(path)) return { allowed: false, redirect: "/dashboard" };
  return { allowed: true, redirect: null };
}
