import { BitArray, Code128Reader, DecodeHintType } from "@zxing/library";
import { carrierFromTracking, code128Modules } from "../lib/parcel-label";
import { canAdvanceTo, shouldPromoteOnConduce } from "../lib/types";

let failed = 0;
const check = (ok: boolean, msg: string) => { if (!ok) { failed++; console.error("ÉCHEC:", msg); } };

for (const text of ["WR102600283626", "MC-36191", "GFUS01082235248512", "abc xyz/09-!", "102600283626", "WR1026002836261", "A12"]) {
  const modules = [...Array(20).fill(false), ...code128Modules(text), ...Array(20).fill(false)];
  const row = new BitArray(modules.length);
  modules.forEach((m, i) => { if (m) row.set(i); });
  const decoded = new Code128Reader().decodeRow(0, row, new Map<DecodeHintType, unknown>()).getText();
  check(decoded === text, `${text} décodé en ${decoded}`);
}
check(carrierFromTracking("1Z999AA10123456784") === "UPS", "UPS");
check(carrierFromTracking("TBA312345678000") === "Amazon", "Amazon");
check(carrierFromTracking("4203318219289218490425896604972485") === "USPS", "USPS 420");
check(carrierFromTracking("GFUS01082235248512") === "Inconnu", "GFUS");
// Circuit des statuts : scan -> Arrivé en Haïti ; manifeste -> En route ; jamais de recul.
check(canAdvanceTo("Arrivé en Haïti", "En transit"), "scan fait avancer un colis en transit");
check(!canAdvanceTo("Arrivé en Haïti", "En route vers agence"), "scan ne fait pas reculer");
check(!canAdvanceTo("Arrivé en Haïti", "Disponible"), "scan ne touche pas un colis disponible");
check(!canAdvanceTo("Arrivé en Haïti", "En transit", "inv-1"), "colis facturé intouchable");
check(shouldPromoteOnConduce("Arrivé en Haïti"), "manifeste après scan -> en route");
check(shouldPromoteOnConduce("En transit"), "manifeste sans scan -> en route");
check(!shouldPromoteOnConduce("Disponible"), "manifeste ne fait pas reculer");
if (failed) process.exit(1);
console.log("parcel-label : OK");
