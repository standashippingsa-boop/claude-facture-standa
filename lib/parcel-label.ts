/**
 * ÉTIQUETTE COLIS STANDA
 * ═══════════════════════════════════════════════════════════════════════════
 * Même disposition que l'étiquette d'entrepôt (ville, code client, code-barres,
 * numéro WR, poids, QR, date d'impression, transporteur, n° de suivi), en
 * français, avec la ville d'inscription du client à la place de l'entrepôt.
 * Rien n'est stocké : l'étiquette se reconstruit à partir du colis, elle est
 * donc prête dès que le colis existe dans le système.
 */

/** Largeurs barre/espace des 107 symboles Code 128 (valeur 0 → 106). */
const CODE128 = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232", "2331112"
];
const START_B = 104;
const START_C = 105;
const CODE_C = 99;
const STOP = 106;

/**
 * Code 128 (jeux B et C) : renvoie la suite des modules, true = barre noire.
 * Les caractères hors ASCII imprimable sont retirés.
 */
export function code128Modules(text: string): boolean[] {
  const chars = Array.from(text).filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) <= 126).join("");
  // Fin numérique (ex. « WR102600283626 ») : jeu C, deux chiffres par symbole.
  // Barres plus larges à largeur égale → lecture plus sûre sur une petite étiquette.
  const tail = /\d*$/.exec(chars)?.[0] ?? "";
  const digits = tail.length - (tail.length % 2);
  const head = chars.slice(0, chars.length - (digits >= 4 ? digits : 0));
  const pairs = digits >= 4 ? chars.slice(head.length) : "";
  const values = Array.from(head).map((ch) => ch.charCodeAt(0) - 32);
  const start = head ? START_B : START_C;
  if (head && pairs) values.push(CODE_C);
  for (let i = 0; i < pairs.length; i += 2) values.push(Number(pairs.slice(i, i + 2)));
  const checksum = values.reduce((sum, v, i) => sum + v * (i + 1), start) % 103;
  const symbols = [start, ...values, checksum, STOP];
  const modules: boolean[] = [];
  for (const symbol of symbols) {
    Array.from(CODE128[symbol]).forEach((w, i) => {
      for (let n = 0; n < Number(w); n++) modules.push(i % 2 === 0);
    });
  }
  return modules;
}

/** Chemin SVG des barres (une unité = un module), pour un viewBox `0 0 {width} 1`. */
export function code128Path(text: string): { d: string; width: number } {
  const modules = code128Modules(text);
  let d = "";
  for (let i = 0; i < modules.length;) {
    if (!modules[i]) { i++; continue; }
    let run = 0;
    while (modules[i + run]) run++;
    d += `M${i} 0h${run}v1h-${run}z`;
    i += run;
  }
  return { d, width: modules.length };
}

/** Transporteur déduit du numéro de suivi d'origine ; « Inconnu » sinon. */
export function carrierFromTracking(tracking: string | null | undefined): string {
  const t = String(tracking ?? "").replace(/\s+/g, "").toUpperCase();
  if (!t) return "Inconnu";
  if (/^1Z[0-9A-Z]{16}$/.test(t)) return "UPS";
  if (/^TBA\d+/.test(t)) return "Amazon";
  if (/^(420\d{5,9})?(9[1-5]\d{20,24})$/.test(t)) return "USPS";
  if (/^(\d{12}|\d{15}|\d{20})$/.test(t)) return "FedEx";
  return "Inconnu";
}

export interface LabelData {
  id: string;
  city: string;
  tracking: string;
  customerCode: string;
  weight: number;
  trackingManual: string;
  carrier: string;
  printedAt: string;
}

/** « 2026-12-07 14:05:22 », heure locale. */
export function labelTimestamp(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

export function toLabelData(row: {
  id: string; tracking_number: string | null; tracking_manual: string | null;
  customer_code: string | null; weight: number | string | null; city: string | null;
}, printedAt = labelTimestamp()): LabelData {
  return {
    id: row.id,
    city: String(row.city ?? "").trim().toUpperCase() || "VILLE NON RENSEIGNÉE",
    tracking: String(row.tracking_number ?? "").trim(),
    customerCode: String(row.customer_code ?? "").trim(),
    weight: Number(row.weight) || 0,
    trackingManual: String(row.tracking_manual ?? "").trim(),
    carrier: carrierFromTracking(row.tracking_manual),
    printedAt,
  };
}
