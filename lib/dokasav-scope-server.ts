/**
 * DÉBUT DU SUIVI COMPTABLE DOKASAV (serveur).
 * ════════════════════════════════════════════
 * Seuls les chiffres comptables de l'onglet « Rapports » (argent reçu par
 * jour / mois, colis remis, « À recevoir ») partent des colis entrés dans une
 * conduce à partir du 29 décembre 2026 (minuit, heure d'Haïti) — plus les
 * colis arrivés depuis cette date et pas encore en conduce — et des factures
 * / paiements de ces colis. Une facture qui mélange ancien et nouveau colis
 * compte en entier. Partout ailleurs (listes, remise, encaissement, soldes),
 * les anciens colis restent normaux.
 *
 * `conduce_linked_at` est posé par le déclencheur packages_track_conduce_link
 * à chaque rattachement à une conduce : c'est la date d'entrée dans la conduce.
 */
type Row = Record<string, any>;

/** 29 décembre 2026, 00:00 à Port-au-Prince (UTC−5). */
export const DOKASAV_START_ISO = "2026-12-29T05:00:00.000Z";
export const DOKASAV_START_LABEL = "29 décembre 2026";
const START_MS = Date.parse(DOKASAV_START_ISO);
const after = (value: unknown) => {
  const t = Date.parse(String(value ?? ""));
  return Number.isFinite(t) && t >= START_MS;
};

/** Colis suivi par Dokasav : entré dans une conduce depuis le début, ou arrivé depuis et pas encore en conduce. */
export function parcelInScope(parcel: Row): boolean {
  return String(parcel.conduce_id ?? "").trim() ? after(parcel.conduce_linked_at) : after(parcel.created_at);
}

/** Même règle, côté base (PostgREST). */
const SCOPE_FILTER = `conduce_linked_at.gte."${DOKASAV_START_ISO}",and(conduce_id.is.null,created_at.gte."${DOKASAV_START_ISO}")`;

/** Colis suivis des clients donnés (tous statuts), lus par pages. */
export async function scopedParcels(db: any, codes: string[], columns: string): Promise<Row[]> {
  if (!codes.length) return [];
  const out: Row[] = [];
  for (let offset = 0; offset < 50_000; offset += 1000) {
    const { data, error } = await db.from("packages").select(columns).in("customer_code", codes)
      .or(SCOPE_FILTER).order("id").range(offset, offset + 999);
    if (error) throw error;
    // Contrôle en mémoire avec la même règle (un colis rattaché avant le début ne passe jamais).
    out.push(...((data ?? []) as Row[]).filter(parcelInScope));
    if (!data || data.length < 1000) break;
  }
  return out;
}
