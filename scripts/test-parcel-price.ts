/**
 * Prix réels des colis (app client / agence) et prix des colis spéciaux.
 * Lancer : npx tsx scripts/test-parcel-price.ts
 */
import { parcelPrice, summarizeParcels } from "../lib/parcel-price";
import { SPECIAL_PACKAGE_FLAG, specialPriceOf, tarifPriceFor, withSpecialPrice } from "../lib/special-package";

let failed = 0;
const check = (name: string, ok: boolean) => { if (!ok) failed++; console.log(`${ok ? "OK  " : "FAIL"} ${name}`); };
const special = (extra: Record<string, string> = {}) => ({ [SPECIAL_PACKAGE_FLAG]: "true", ...extra });

const normal = { status: "Disponible", weight: 4, price_usd: 16, tax_usd: 2, total_usd: 18 };
const unpriced = { status: "Disponible", weight: 2, price_usd: 0, tax_usd: 0 };
const spPending = { status: "Disponible", weight: 9, price_usd: 0, tax_usd: 0, mcpack_data: special() };
const spPriced = { status: "Disponible", weight: 3, price_usd: 45, tax_usd: 5, mcpack_data: withSpecialPrice(special(), 45) };
const invoiced = { status: "Facturé", invoice_id: "f", weight: 1, price_usd: 4, tax_usd: 0, total_usd: 4 };
const fallback = () => 8;

check("colis normal : prix enregistré + taxe", parcelPrice(normal).amount === 18);
check("colis sans prix : tarif de la ville", parcelPrice(unpriced, fallback).amount === 8);
check("colis sans prix, sans tarif : null", parcelPrice(unpriced).amount === null);
check("spécial sans prix : en attente", parcelPrice(spPending, fallback).amount === null);
check("spécial avec prix : prix + taxe", parcelPrice(spPriced).amount === 50);
check("facturé : montant facture", parcelPrice(invoiced).amount === 4);

const s = summarizeParcels([normal, unpriced, spPending, spPriced], fallback);
check("poids total sans les spéciaux (6 lb)", s.normal.weight === 6);
check("sous-total normal 26 $", s.normal.total === 26);
check("sous-total spéciaux 50 $, 1 en attente", s.special.total === 50 && s.special.pending === 1 && s.special.count === 2);
check("grand total 76 $, incomplet", s.grandTotal === 76 && !s.complete);

check("prix spécial lu", specialPriceOf(spPriced) === 45);
check("prix spécial retiré", specialPriceOf({ mcpack_data: withSpecialPrice(spPriced.mcpack_data, null) }) === null);
check("tarif : spécial jamais au poids", tarifPriceFor(spPending, 36) === 0 && tarifPriceFor(spPriced, 12) === 45);
check("tarif : colis normal au poids", tarifPriceFor({ mcpack_data: {} }, 12) === 12);
if (failed) process.exit(1);
