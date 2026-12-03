/**
 * Aucune taxe automatique, quelle que soit la ville ou le poids.
 * Lancer : npx tsx scripts/test-auto-tax.ts
 */
import { computeInvoice } from "../lib/invoice-engine";
import { estimateForPackages } from "../lib/pricing";

const ville = (name: string) => ({ id: "v", name, active: true, price_personal: 4, price_business: 4, tax_personal: 0, tax_business: 0, fixed_fee: 0 });
const cfg = { min: 0.01, max: 0.99, price: 3.7 };
let failed = 0;
const check = (name: string, ok: boolean) => { if (!ok) failed++; console.log(`${ok ? "OK  " : "FAIL"} ${name}`); };
const inv = (name: string, taxeFixe: number) => computeInvoice({ client: { customer_code: "MC-1", account_type: "Personnel", ville: ville(name) } as never, pkgs: [{ id: "A", tracking_number: "A", weight: 8, content: "" }] as never, rate: 132, smallCfg: cfg, mode: "addition", taxeFixe, fraisDga: 0, discount: 0 });

for (const name of ["Port de paix", "Gonaïves", "Cap-Haïtien"]) {
  check(`${name} : estimation 8 lb = 32 $`, estimateForPackages([5, 3], "Personnel", ville(name) as never, cfg)?.total === 32);
  check(`${name} : facture 8 lb = 32 $`, inv(name, 0).totalUsd === 32);
  check(`${name} : taxe choisie par l'administrateur = 42 $`, inv(name, 10).totalUsd === 42);
}
if (failed) process.exit(1);
