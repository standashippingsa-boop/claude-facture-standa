/**
 * PRIX RÉEL D'UN COLIS (app client, agence de retrait, remise).
 * ══════════════════════════════════════════════════════════════
 *  - Colis facturé            : montant de la facture (total_usd).
 *  - Colis spécial            : prix fixé par l'administrateur + taxe ; sans prix fixé, « en attente ».
 *  - Colis normal             : prix enregistré (tarif de la ville, posé quand le colis devient
 *                               Disponible) + taxe. S'il manque, le même tarif calculé (`fallback`).
 * Le poids des colis spéciaux n'entre jamais dans le poids total.
 */
import { round2 } from "./pricing";
import { specialPackageInfo, specialPriceOf } from "./special-package";

export type PricedParcel = {
  status?: string | null;
  invoice_id?: string | null;
  weight?: number | string | null;
  price_usd?: number | string | null;
  tax_usd?: number | string | null;
  total_usd?: number | string | null;
  content?: string | null;
  mcpack_data?: Record<string, string> | null;
};

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

export type ParcelPrice = { special: boolean; invoiced: boolean; shipping: number | null; tax: number; amount: number | null };

/** `fallback(pkg)` : prix transport au tarif de la ville quand price_usd n'est pas encore enregistré. */
export function parcelPrice(pkg: PricedParcel, fallback?: (pkg: PricedParcel) => number | null): ParcelPrice {
  const special = specialPackageInfo(pkg).isSpecial;
  const tax = round2(num(pkg.tax_usd));
  if (String(pkg.invoice_id ?? "").trim()) {
    const total = round2(num(pkg.total_usd));
    return { special, invoiced: true, shipping: round2(total - tax), tax, amount: total };
  }
  if (special) {
    const sp = specialPriceOf(pkg);
    return { special, invoiced: false, shipping: sp, tax, amount: sp === null ? null : round2(sp + tax) };
  }
  const stored = num(pkg.price_usd);
  const shipping = stored > 0 ? round2(stored) : fallback?.(pkg) ?? null;
  return { special, invoiced: false, shipping, tax, amount: shipping === null ? null : round2(shipping + tax) };
}

export type ParcelSummary = {
  normal: { count: number; weight: number; shipping: number; taxes: number; total: number; unpriced: number };
  special: { count: number; priced: number; pending: number; total: number };
  /** Normal + spéciaux déjà tarifés. */
  grandTotal: number;
  /** Tous les prix sont connus (aucun colis en attente). */
  complete: boolean;
};

export function summarizeParcels(pkgs: PricedParcel[], fallback?: (pkg: PricedParcel) => number | null): ParcelSummary {
  const s: ParcelSummary = {
    normal: { count: 0, weight: 0, shipping: 0, taxes: 0, total: 0, unpriced: 0 },
    special: { count: 0, priced: 0, pending: 0, total: 0 },
    grandTotal: 0, complete: true,
  };
  for (const pkg of pkgs) {
    const p = parcelPrice(pkg, fallback);
    if (p.special) {
      s.special.count++;
      if (p.amount === null) s.special.pending++;
      else { s.special.priced++; s.special.total = round2(s.special.total + p.amount); }
      continue;
    }
    s.normal.count++;
    s.normal.weight = round2(s.normal.weight + num(pkg.weight));
    if (p.amount === null) { s.normal.unpriced++; continue; }
    s.normal.shipping = round2(s.normal.shipping + (p.shipping ?? 0));
    s.normal.taxes = round2(s.normal.taxes + p.tax);
    s.normal.total = round2(s.normal.total + p.amount);
  }
  s.grandTotal = round2(s.normal.total + s.special.total);
  s.complete = s.special.pending === 0 && s.normal.unpriced === 0;
  return s;
}
