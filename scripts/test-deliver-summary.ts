/** Totaux de la fenêtre de remise (colis non facturés + reste des factures émises). */
import { summarizeDelivery } from "../components/DeliverSheet";

let failed = 0;
const eq = (label: string, got: number, want: number) => {
  const ok = Math.abs(got - want) < 0.001;
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${label} : ${got} (attendu ${want})`);
};
const left: Record<string, { usd: number; htg: number }> = { inv1: { usd: 20, htg: 2640 }, inv2: { usd: 0, htg: 0 } };
const s = summarizeDelivery([
  { usd: 10, htg: 1320 },
  { usd: 5.5, htg: 726 },
  { is_special: true, usd: 30, htg: 3960 },
  { invoice_id: "inv1", usd: 99, htg: 99 },
  { invoice_id: "inv1", usd: 99, htg: 99 },
  { invoice_id: "inv2", usd: 50, htg: 50 },
], (id) => left[id] ?? null);
eq("nombre de colis", s.count, 6);
eq("colis normaux", s.normal.count, 2);
eq("normaux USD", s.normal.usd, 15.5);
eq("spéciaux USD", s.special.usd, 30);
eq("factures émises (une fois chacune)", s.invoiced.count, 2);
eq("reste des factures USD", s.invoiced.usd, 20);
eq("total à encaisser USD", s.due.usd, 65.5);
eq("total à encaisser HTG", s.due.htg, 1320 + 726 + 3960 + 2640);
if (failed) { console.error(`${failed} échec(s)`); process.exit(1); }
console.log("Tous les tests passent");
