/**
 * « MODIFIER UNE FACTURE » (administration STANDA) — passage de la page Factures
 * à la fiche du client. L'ancienne facture est déjà supprimée ; on transmet ses
 * colis et ses montants de facture (réduction, taxe fixe, DGA, mode de calcul,
 * ville et nom du client final du compte central) par sessionStorage, pas par
 * l'URL (pas de limite de longueur, rien dans l'historique). Lu une seule fois.
 */
export type RefacturationInitial = {
  taxeFixe: number; fraisDga: number; discount: number;
  calcMode: "addition" | "small_control"; villeName: string; endClientName: string;
};
export type Refacturation = {
  number: string; customerCode: string; parcelIds: string[]; specialTaxCleared: number; initial: RefacturationInitial;
};

const KEY = "standa:refacturation";

export function saveRefacturation(data: Refacturation): void {
  try { window.sessionStorage.setItem(KEY, JSON.stringify(data)); } catch { /* stockage indisponible : la fiche s'ouvre sans présélection */ }
}

/** Lit puis efface la modification en cours pour ce numéro de facture et ce client. */
export function takeRefacturation(number: string, customerCode: string): Refacturation | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as Refacturation;
    if (data?.number !== number || String(data.customerCode).toUpperCase() !== customerCode.toUpperCase()) return null;
    window.sessionStorage.removeItem(KEY);
    return Array.isArray(data.parcelIds) ? data : null;
  } catch { return null; }
}
