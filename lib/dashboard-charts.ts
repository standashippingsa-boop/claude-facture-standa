/**
 * Standa Commercial — Agregasyon done pou grafik Dashboard admin.
 * Fonksyon PUR (san React, san rezo, san Supabase) — fasil pou verifye,
 * reyitilize kote nou vle. `app/dashboard/page.tsx` rele yo ak done
 * `getChartsData()` (lib/db.ts) voye.
 */

export interface SeriesPoint {
  /** Kle estab pou React (ex: "2026-03" oswa "2026-03-14"). */
  key: string;
  /** Tèks pou afiche (ex: "Mar 2026" oswa "14 mar"). */
  label: string;
  value: number;
  /** Total liv (lb) koli ki nan peryòd la — sèlman lè yo bay pwa yo. */
  weight?: number;
}

const MOIS_FR = ["Jan", "Fév", "Mar", "Avr", "Mai", "Jun", "Jul", "Aoû", "Sep", "Oct", "Nov", "Déc"];

function ymKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function ymdKey(d: Date): string {
  return `${ymKey(d)}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Dat valab (string ISO/nenpòt fòma `Date` konprann) -> `Date`, sinon null. */
function parseDate(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const t = new Date(raw);
  return Number.isNaN(t.getTime()) ? null : t;
}

/** Liv (lb) arondi a 0,01 — pou total pwa nan yon peryòd. */
const round2 = (n: number) => Math.round(n * 100) / 100;
/** Pwa valab nan pozisyon `i` (0 si li manke oswa li pa yon nonb pozitif). */
const weightAt = (weights: (number | null | undefined)[] | undefined, i: number) => {
  const w = Number(weights?.[i] ?? 0);
  return Number.isFinite(w) && w > 0 ? w : 0;
};

/**
 * Konte evenman yo pa MWA, sou `months` dènye mwa (jodi a enkli, pi ansyen an premye).
 * `weights` (opsyonèl, menm lòd ak `dates`) : total liv chak mwa nan `weight`.
 */
export function bucketByMonth(dates: (string | null | undefined)[], months = 12, weights?: (number | null | undefined)[]): SeriesPoint[] {
  const now = new Date();
  const buckets = new Map<string, SeriesPoint>();
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = ymKey(d);
    buckets.set(key, { key, label: `${MOIS_FR[d.getMonth()]} ${d.getFullYear()}`, value: 0, ...(weights ? { weight: 0 } : {}) });
  }
  dates.forEach((raw, i) => {
    const d = parseDate(raw);
    if (!d) return;
    const b = buckets.get(ymKey(d));
    if (!b) return;
    b.value++;
    if (weights) b.weight = round2((b.weight ?? 0) + weightAt(weights, i));
  });
  return Array.from(buckets.values());
}

/** Konte evenman yo pa JOU, sou `days` dènye jou (jodi a enkli, pi ansyen an premye). `weights` : menm jan ak bucketByMonth. */
export function bucketByDay(dates: (string | null | undefined)[], days = 30, weights?: (number | null | undefined)[]): SeriesPoint[] {
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const buckets = new Map<string, SeriesPoint>();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    buckets.set(ymdKey(d), { key: ymdKey(d), label: `${d.getDate()} ${MOIS_FR[d.getMonth()]}`, value: 0, ...(weights ? { weight: 0 } : {}) });
  }
  dates.forEach((raw, i) => {
    const d = parseDate(raw);
    if (!d) return;
    d.setHours(0, 0, 0, 0);
    const b = buckets.get(ymdKey(d));
    if (!b) return;
    b.value++;
    if (weights) b.weight = round2((b.weight ?? 0) + weightAt(weights, i));
  });
  return Array.from(buckets.values());
}

/** Endis pwen ki gen pi gwo valè a (pou make "pic" la). -1 si tout bagay vid. */
export function peakIndex(series: SeriesPoint[]): number {
  let best = -1;
  for (let i = 0; i < series.length; i++) {
    if (series[i].value > 0 && (best < 0 || series[i].value > series[best].value)) best = i;
  }
  return best;
}

export interface StatusSlice {
  label: string;
  value: number;
  /** Koulè egzak (hex) — pa yon klas Tailwind, pou nou ka sèvi l tankou SVG/style fill. */
  color: string;
}

/**
 * Separe kliyan yo an "Actif" / "Inactif" dapre si yo te voye omwen YON koli.
 * Règ: "Actif" = `customer_code` kliyan an parèt nan omwen yon koli ;
 * "Inactif" = kliyan an enskri men poko janm voye okenn koli.
 */
export function splitClientActivity(
  clients: { customer_code?: string | null }[],
  packageCustomerCodes: (string | null | undefined)[]
): StatusSlice[] {
  const avecColis = new Set(
    packageCustomerCodes.filter((c): c is string => !!c).map((c) => c.trim().toUpperCase())
  );
  let actif = 0, inactif = 0;
  for (const c of clients) {
    const code = String(c.customer_code ?? "").trim().toUpperCase();
    if (code && avecColis.has(code)) actif++;
    else inactif++;
  }
  return [
    { label: "Actif", value: actif, color: "#10B981" },
    { label: "Inactif", value: inactif, color: "#94A3B8" },
  ];
}
