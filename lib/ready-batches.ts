/**
 * COLIS DISPONIBLES ANCIENS → SOLDE DU CLIENT (point de retrait).
 *
 * Quand un client a déjà des colis « Disponible » non facturés et qu'un NOUVEAU
 * lot devient disponible pour lui, les colis des lots précédents ne sont plus
 * « à payer » : leur prix passe dans le solde dû (rouge). Le dernier lot reste
 * « à payer » (vert). Le point de retrait ne peut pas remettre de colis à ce
 * client sans y inclure ces anciens colis (ils sont alors facturés et le reste
 * non payé devient le solde habituel).
 *
 * Un lot = le jour (heure d'Haïti) où le colis est devenu Disponible
 * (`status_dates.Disponible`). Un colis sans date est rangé avec le dernier lot :
 * on ne bloque jamais un retrait sur une date inconnue.
 */
type ReadyParcel = {
  id: string;
  customer_code: string | null;
  status_dates?: Record<string, unknown> | null;
};

const HAITI_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Port-au-Prince", year: "numeric", month: "2-digit", day: "2-digit" });

/** Jour (AAAA-MM-JJ, heure d'Haïti) où le colis est devenu Disponible, ou "" si inconnu. */
export function availableDay(parcel: Pick<ReadyParcel, "status_dates">): string {
  const raw = parcel.status_dates && typeof parcel.status_dates === "object" ? parcel.status_dates.Disponible : null;
  const date = raw ? new Date(String(raw)) : null;
  return date && !Number.isNaN(date.getTime()) ? HAITI_DAY.format(date) : "";
}

/**
 * Identifiants des colis appartenant à un lot ANTÉRIEUR au dernier lot de leur client.
 * À n'appeler qu'avec des colis Disponible, non facturés et dont le prix est connu.
 */
export function staleReadyIds(parcels: ReadyParcel[]): Set<string> {
  const latestByCustomer = new Map<string, string>();
  for (const parcel of parcels) {
    const day = availableDay(parcel);
    const key = String(parcel.customer_code ?? "").trim();
    if (day && day > (latestByCustomer.get(key) ?? "")) latestByCustomer.set(key, day);
  }
  const stale = new Set<string>();
  for (const parcel of parcels) {
    const day = availableDay(parcel);
    const latest = latestByCustomer.get(String(parcel.customer_code ?? "").trim()) ?? "";
    if (day && latest && day < latest) stale.add(String(parcel.id));
  }
  return stale;
}
