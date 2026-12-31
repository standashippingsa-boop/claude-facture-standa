export interface Ville {
  id?: string;
  name: string;
  price_personal: number; // USD / lb (Compte Personnel)
  price_business: number; // USD / lb (Compte Business)
  tax_personal: number;   // USD / lb
  tax_business: number;   // USD / lb
  fixed_fee: number;      // USD (opsyonèl)
  /** Pri/LB VIP kliyan an — PA yon kolòn vil: ajoute pa villeForClient() pou kont VIP. */
  price_vip?: number | null;
  active: boolean;
  created_at?: string;
}

export type AccountType = "Personnel" | "Business" | "VIP";

export type AccountStatus = "En attente d'activation" | "Actif";

export interface Client {
  id?: string;
  customer_code: string;          // Kòd MCPACK (MC-XXXX / 36191) — vid toutotan kont lan poko aktive
  fullname: string;
  whatsapp: string;
  pickup_location: string;
  email?: string | null;
  ville_id?: string | null;
  ville?: Ville | null;   // join lekti sèlman
  account_type: AccountType;
  /** Kont VIP: pri pa liv pwòp kliyan sa a (admin fikse l). */
  vip_price_per_lb?: number | null;
  // ---- Enskripsyon kliyan (v6) ----
  surname?: string;
  phone?: string;
  country?: string;
  city?: string;
  city2?: string;
  address?: string;
  id_type?: string;       // 'Kat Idantite Nasyonal' | 'Paspò'
  id_number?: string;
  account_status?: AccountStatus;
  auth_user_id?: string | null;
  username?: string | null;              // = kòd MC (MC-XXXXX)
  must_change_password?: boolean;
  /** Afilye ki mennen kliyan sa a (pwogram Affiliation) — jamè chanje apre enskripsyon. */
  referred_by_affiliate_id?: string | null;
  /** Kreye pa enpòtasyon koli (pa t anrejistre) — admin poko louvri dosye a. */
  import_new?: boolean;
  created_at?: string;
}

/** Statut entèn (admin sèlman) + "Facturé" (facturation) + fleksibilite pou ansyen valè. */
export type PackageStatus = (typeof INTERNAL_STATUSES)[number] | "Facturé" | (string & {});

/** Statuts entèn STANDA — se ADMIN sèlman ki chanje yo (MCPACK pa manyen yo) */
export const INTERNAL_STATUSES = [
  "Reçu à Miami", "En préparation", "En transit", "Arrivé en Haïti",
  "En route vers agence", "Disponible", "Livré"
] as const;

// ═══════════════════════════════════════════════════════════════════════════
// CONDUCE -> STATUT OTOMATIK
// ───────────────────────────────────────────────────────────────────────────
// RÈG BIZNIS (depi desanm 2026):
//   1. Scan koli yo lè yo rive (paj « Arrivées Haïti ») -> "Arrivé en Haïti".
//   2. Antre Conduce (manifeste) la                      -> "En route vers agence".
//   3. Ajans lan scanne etikèt la oswa pwente bòdwo a   -> "Disponible".
//
// GAD KRITIK — YON KOLI PA JANM RECULE:
//   Si yon koli deja pi lwen, nou PA touche l. Fè yon koli disponib retounen
//   dèyè ta twonpe kliyan an epi kase travay ajans lan.
//
// Statut la viv nan YON SÈL kote: colonn `packages.status`. Chanje l isit la
// epi li chanje PATOU otomatikman — admin, employé, app kliyan, imèl, PDF.
// ═══════════════════════════════════════════════════════════════════════════
export const CONDUCE_ARRIVAL_STATUS = "En route vers agence";
/** Statut posé par le scan d'arrivée en Haïti. */
export const SCAN_ARRIVAL_STATUS = "Arrivé en Haïti";

/** true sèlman si koli a ka AVANSE jiska `target` (pa janm fè bak, pa janm touche yon koli fakti). */
export function canAdvanceTo(target: string, current?: string | null, invoiceId?: string | null): boolean {
  if (invoiceId) return false;
  const st = String(current ?? "").trim();
  if (st === "Facturé") return false;
  const cible = INTERNAL_STATUSES.indexOf(target as never);
  const actuel = INTERNAL_STATUSES.indexOf(st as never);
  if (cible < 0) return false;
  if (actuel < 0) return true;                       // statut vid/enkoni -> nou fikse l
  return actuel < cible;                             // sèlman si l ap AVANSE
}

/** Èske Conduce a dwe fè koli sa a avanse? */
export function shouldPromoteOnConduce(current?: string | null, invoiceId?: string | null): boolean {
  return canAdvanceTo(CONDUCE_ARRIVAL_STATUS, current, invoiceId);
}

/** Fakti MCPACK la separe ak fakti kliyan yo: se peman konpayi a bay MCPACK. */
export type ConducePaymentStatus = "Non payé" | "Payé";

/** Eta yon fakti MCPACK entèn — li pa gen okenn lyen ak fakti kliyan yo. */
export type McpackInvoiceStatus = "Facturée" | "Payée";

/** État du règlement d'une facture client dans un point de retrait. */
export type InvoicePaymentStatus = "Non payé" | "Payé partiel" | "Payé";

export interface Conduce {
  id: string;
  conduce_number: string;
  office: string;
  conduce_date?: string | null;
  status: string;               // En cours | Complète | Facturée
  /** Peman fakti MCPACK pou lo sa a — pa gen rapò ak fakti kliyan yo. */
  payment_status?: ConducePaymentStatus;
  payment_paid_at?: string | null;
  payment_paid_by?: string | null;
  imported_by: string;
  imported_at?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Yon dokiman MCPACK analize pa STANDA. Dokiman an gen plizyè Conduce;
 * chak liy nan `conduces` montre konbyen colis fakti a jwenn pou Conduce sa a.
 */
export interface McpackInvoiceConduce {
  invoice_id: string;
  conduce_id: string;
  package_count: number;
  conduce?: Conduce;
}

export interface McpackInvoice {
  id: string;
  file_name: string;
  extracted_tracking_count: number;
  matched_package_count: number;
  unmatched_tracking_count: number;
  unlinked_package_count: number;
  status: McpackInvoiceStatus;
  created_by: string;
  created_at: string;
  paid_by?: string | null;
  paid_at?: string | null;
  /** Totaux imprimés sur la facture MCPACK (contrôle). */
  invoice_total_lbs?: number | null;
  invoice_total_usd?: number | null;
  conduces: McpackInvoiceConduce[];
}

/** Yon Bon de remise entèn. PDF a rete telechaje sou aparèy la; registre a
 * sonje sèlman Conduce yo pou yon menm lo pa antre de fwa. */
export interface BonRemiseRecord {
  id: string;
  bon_number: string;
  destination: string;
  package_count: number;
  conduce_count: number;
  created_by: string;
  created_at: string;
  /** Chemin privé Storage. Jamais renvoyé directement à un agent. */
  pdf_path?: string | null;
  pdf_created_at?: string | null;
  /** Réception confirmée par le point de retrait, si le Bon est arrivé. */
  received_at?: string | null;
  received_by?: string | null;
}

export interface Pkg {
  id: string;
  tracking_number: string;   // Tracking ID (Guía) — idantifyan inik la
  tracking_manual: string;   // Tracking Number (transpòtè) — admin antre l manyèlman, sync pa janm efase l
  status_mcpack: string;     // statut MCPACK orijinal (enfòmatif — mete ajou pa sync)
  fob: number;               // valè FOB Excel la (chan apa — li pa kole sou dat la)
  customer_code: string;
  customer_name: string;
  weight: number;
  quantity: number;
  content: string;
  created_date: string;
  created_at?: string | null;       // jou koli a antre nan sistèm nan (≠ created_date = arive Miami)
  status: PackageStatus;
  price_usd: number;
  tax_usd: number;
  total_usd: number;
  price_htg: number;
  tax_htg: number;
  total_htg: number;
  invoice_id?: string | null;
  mcpack_data?: Record<string, string>; // TOUT kolòn Excel MCPACK la
  received_at?: string | null;      // dat/lè resepsyon MCPACK (otomatik sèlman)
  received_method?: string;         // Synchronisation MCPACK | Import PDF | Analyse Photo | Extension Chrome
  archived?: boolean;               // pwen #4 — koli pa janm efase, jis archived
  src_extension?: boolean;          // sous miltip — koli pase pa Extension
  src_caribe?: boolean;             // sous miltip — koli scanne (Caribe Tours)
  src_facture?: boolean;            // sous miltip — koli nan yon Facture
  verified?: boolean;               // Scanner de Réception — koli verifye fizikman
  verified_at?: string | null;
  verified_by?: string;
  proof_photo_url?: string;         // Faz 3 — foto de preuve resepsyon
  proof_photo_at?: string | null;
  invoiced_at?: string | null;      // Archivage otomatik apre fakti
  conduce_id?: string | null;       // Modil Conduces — Single Source of Truth (filtè, pa dwaplikaj)
  bon_remise_id?: string | null;    // Bon de remise ki deja gen koli sa a — blokaj se PA KOLI, pa pa Conduce
  selected?: boolean; // UI sèlman
}

/**
 * Kalite fakti a.
 *  - "shipping"      : fakti transpò klasik (defo — konpòtman istorik la).
 *  - "service_order" : fakti ki gen ANPLIS pri acha yon kòmand + frè sèvis.
 * Yon fakti "service_order" gen TOUDE: pati kòmand lan AK pati transpò a.
 */
export type InvoiceKind = "shipping" | "service_order";

export interface Invoice {
  id: string;
  invoice_number: string;
  customer_code: string;
  customer_name: string;
  whatsapp: string;
  pickup_location: string;
  ville: string;             // vil kliyan an (fikse lè fakti a kreye)
  subtotal: number;       // USD
  tax: number;            // USD
  grand_total: number;
  frais_dga?: number;    // USD (Tax DGA — manyèl, si aktive)
  discount?: number;     // USD (rabè — si > 0)
  calc_mode?: string;    // "addition" | "small_control"
  per_lb_used?: number;  // Prix/LB ki te itilize (jounal finansye)
  exchange_rate_used: number;
  total_usd: number;
  total_htg: number;
  package_count: number;
  total_weight: number;

  // ── SERVICE ORDER (acha pou kliyan) ────────────────────────────────────
  // Tout chan sa yo OPSYONÈL epi yo vo 0 sou fakti shipping òdinè.
  // Yon fakti shipping klasik kontinye mache egzakteman menm jan.
  /** "shipping" (defo) oswa "service_order". */
  invoice_kind?: InvoiceKind;
  /** Pri acha TOTAL kòmand yo (USD) — sa STANDA te peye pou kliyan an. */
  order_purchase?: number;
  /** Frè sèvis acha, kalkile ak tablo tranch nan Paramètres (USD). */
  order_service_fee?: number;
  /** Acompte kliyan an te deja bay (USD). */
  order_deposit?: number;
  /** Sa kliyan an rete dwe: total_usd − order_deposit. */
  balance_due?: number;

  /** Chemin Storage privé — jamais affiché ou utilisé directement dans le navigateur. */
  pdf_path?: string | null;
  has_pdf?: boolean;
  /** Champ historique; la migration le vide au profit de pdf_path. */
  pdf_url?: string | null;
  payment_status?: InvoicePaymentStatus;
  payment_paid_usd?: number;
  payment_paid_htg?: number;
  payment_paid_at?: string | null;
  payment_paid_by?: string | null;
  created_at: string;
}

/** Ligne immuable de paiement reçue en agence ou au point de retrait. */
export interface InvoicePayment {
  id: string;
  invoice_id: string;
  amount: number;
  currency: "USD" | "HTG";
  amount_usd: number;
  amount_htg: number;
  applied_usd?: number;
  applied_htg?: number;
  overpayment_amount?: number;
  payment_method?: "Espèces" | "MonCash" | "NatCash" | "Zelle" | "Virement bancaire";
  payment_reference?: string;
  exchange_rate_used: number;
  received_by_name: string;
  recorded_by_role?: string;
  created_at: string;
}

export interface InvoiceItem {
  id?: string;
  invoice_id: string;
  tracking_number: string;   // Tracking ID (Guía)
  tracking_manual?: string;  // Tracking Number manyèl (si admin te antre l)
  weight: number;
  content: string;
  price: number;
  tax: number;
  total: number;
  is_small?: boolean;   // koli sa a te sèvi ak tarif Petit Colis
  per_lb?: number;      // pri/lb ki te itilize (pou detay PDF)
  /** Non atik a pri fiks (fòfè) — AFICHAJ PDF SÈLMAN, pa yon kolòn bazdone. */
  fixed_label?: string;
}

export interface ImportLog {
  id?: string;
  filename: string;
  total_rows: number;
  new_packages: number;
  existing_packages: number;
  new_clients: number;
  errors: number;
  created_at?: string;
}

export interface DashboardStats {
  totalClients: number;
  disponibles: number;
  factures: number;
  totalInvoices: number;
  revenue: number;
  /** Début de la période du rapport STANDA (dernière remise à zéro), null = depuis le début. */
  periodStart: string | null;
  lastImport: ImportLog | null;
}

// ===== Demande de retrait de colis (v8) =====
export type RetraitStatus = "En attente" | "Préparé" | "Remis";

export interface Retrait {
  id: string;
  customer_code: string;
  customer_name: string;
  ville: string;
  package_count: number;
  total_weight: number;
  status: RetraitStatus;
  created_at: string;
  items?: RetraitItem[];
}

export interface RetraitItem {
  id?: string;
  retrait_id: string;
  tracking_number: string;   // Tracking ID (Guía)
  tracking_manual: string;   // Tracking Number (si disponib)
  content: string;
  weight: number;
}

// ===== v9: Authentication =====
/**
 * `agent_retrait` se moun ki remèt koli nan yon pwen rekiperasyon.
 * `agent_reception` se moun ki resevwa machandiz la lè l rive an Ayiti epi
 * ki antre nimewo Conduce yo — li bezwen jwenn non/zòn yon kliyan ak konbyen
 * koli li gen k ap soti Miami lè yon kòd kliyan parèt etranj sou yon pakè.
 * Ni youn ni lòt pa antre nan `is_staff()` nan bazdone a: yo itilize sèlman
 * yon wout sèvè ki bay yo kantite enfòmasyon ki nesesè pou travay yo.
 */
export type StaffRole = "admin" | "employe" | "agent_retrait" | "agent_reception" | "comptable" | "dokasav";
export interface Staff {
  id?: string;
  auth_user_id?: string | null;
  role: StaffRole;
  username: string;
  nom: string;
  prenom: string;
  email: string;
  phone: string;
  id_number: string;
  id_photo_url: string;
  /** Zòn operasyon ajan remiz la; vid pou admin/anplwaye nòmal. */
  pickup_ville_id?: string | null;
  created_at?: string;
}

// ═══════════════════════════════════════════════════════════════════════════
// PWOGRAM AFFILIATION (v20)
// ───────────────────────────────────────────────────────────────────────────
// Yon moun ranpli yon fòm piblik (/affiliation, lyen prive) -> admin apwouve
// -> sistèm nan jenere yon lyen inik (?ref=KÒD) + login pòtay + kontra 3 mwa
// -> chak fwa yon kliyan ki mache anba lyen sa a fè yon fakti PANDAN kontra
//    a ap kouri, yon komisyon fiks anrejistre otomatikman (trigger SQL sou
//    `invoices`, gade supabase/20260913_affiliate_program.sql).
//
// Afilye yo PA Supabase Auth: se yon ti sesyon apa (kòn/paswò + cookie),
// jere pa /api/affiliate-portal — done yo touche SÈLMAN pa wout sèvè
// (service role), jamè dirèkteman pa navigatè a (RLS pa ka idantifye yo).
// ═══════════════════════════════════════════════════════════════════════════

export type AffiliateIdType = "Carte d'identité nationale" | "Passeport" | "Permis de conduire";
export type AffiliateApplicationStatus = "pending" | "approved" | "rejected";
export type AffiliateStatus = "active" | "expired" | "revoked";
export type PayoutMethod = "Espèces" | "MonCash" | "NatCash" | "Virement bancaire" | "Zelle";

export interface AffiliateApplication {
  id?: string;
  fullname: string;
  email: string;
  phone: string;
  whatsapp?: string;
  city?: string;
  id_type: AffiliateIdType;
  id_number: string;
  motivation?: string;
  status: AffiliateApplicationStatus;
  created_at?: string;
}

export interface Affiliate {
  id?: string;
  application_id?: string | null;
  fullname: string;
  email: string;
  phone?: string;
  whatsapp?: string;
  /** Ti mo inik nan lyen an (ex: JEAN4821) — jamè chanje. */
  code: string;
  /** Login pòtay afilye a (= code, pou senplisite). */
  username: string;
  /** Lyen konplè ki gen ?ref=code la (kalkile yon fwa, anrejistre pou konfò). */
  referral_link: string;
  contract_start: string;   // date ISO (yyyy-mm-dd)
  contract_end: string;     // date ISO — contract_start + 3 mwa
  status: AffiliateStatus;
  /** Montan fiks pa fakti kalifye (USD) — kopye soti nan Paramètres lè apwouve a. */
  commission_amount: number;
  /** Si sa a se yon renouvèlman: ansyen liy afilye a (istorik, jamè efase). */
  renewed_from_affiliate_id?: string | null;
  /** Kontra siyen/eskane afilye a voye (bucket prive affiliate-contracts). */
  signed_contract_path?: string | null;
  signed_contract_uploaded_at?: string | null;
  /** Mòd peman afilye a chwazi (SÈLMAN goud): MonCash oswa NatCash + nimewo. */
  payout_method?: "MonCash" | "NatCash" | null;
  payout_phone?: string;
  /** Dènye fwa afilye a chanje mòd/nimewo peman li (admin avèti chak fwa). */
  payout_updated_at?: string | null;
  created_at?: string;
}

export interface AffiliateCommission {
  id?: string;
  affiliate_id: string;
  /** Nullable: si kliyan an efase/fusyone nan sistèm prensipal la pita, liy komisyon an rete (istorik), sèlman lyen an vin vid. */
  client_id: string | null;
  invoice_id: string;
  amount: number;
  status: "due" | "paid";
  paid_at?: string | null;
  payout_method?: PayoutMethod | null;
  /** Montan goud ki te peye a (amount × to fiks kontra a), anrejistre lè admin make l peye. */
  paid_amount_htg?: number | null;
  /** Username anplwaye ki make peman an (piste odit — menm prensip ak invoices.payment_paid_by). */
  paid_by?: string | null;
  created_at?: string;
  // ── Jwenti lekti sèlman (pou tablo admin/pòtay) ──
  client_name?: string;
  invoice_number?: string;
}
