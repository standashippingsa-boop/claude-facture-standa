"use client";
/**
 * ESPACE CLIENT — langage visuel « étiquette d'expédition ».
 * Chaque colis ressemble à une vraie étiquette : numéro en chasse fixe, trajet
 * Miami → Transit → Haïti → Agence, ligne pointillée détachable (encoches
 * découpées par un masque CSS, donc transparentes sur n'importe quel fond).
 * Présentation seulement : toutes les données et actions viennent des props.
 */
import type { ReactNode } from "react";
import { motion } from "motion/react";
import { Check } from "@/components/icons";
import { cn } from "@/lib/cn";
import type { Pkg } from "@/lib/types";

const STOPS = ["Miami", "Transit", "Haïti", "Agence"] as const;
const usd = (n: number) => "$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const lb = (n: number) => `${Number(n || 0).toFixed(2)} lb`;

/**
 * Date d'arrivée du colis dans le système STANDA = création de la ligne (premier passage de
 * l'extension ou de l'import). Elle ne change jamais, contrairement à received_at que chaque
 * nouveau passage de l'extension remet à « maintenant ». Repli : date MCPACK, puis received_at.
 */
export function arrivalDateOf(p: Pkg): Date | null {
  for (const value of [(p as Pkg & { created_at?: string }).created_at, p.created_date, p.received_at]) {
    if (!value) continue;
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? value + "T12:00:00" : value);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
}
export const arrivalLabel = (p: Pkg) => {
  const d = arrivalDateOf(p);
  return d ? d.toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" }) : "";
};

/**
 * Nombre de jours depuis l'arrivée à Miami : jusqu'à la remise si le colis est
 * déjà livré, sinon jusqu'à aujourd'hui (jours calendaires, heure locale).
 */
export function daysSinceArrival(p: Pkg): number | null {
  const start = arrivalDateOf(p);
  if (!start) return null;
  const deliveredRaw = (p as Pkg & { delivered_at?: string | null }).delivered_at;
  const end = p.status === "Livré" && deliveredRaw ? new Date(deliveredRaw) : new Date();
  if (Number.isNaN(end.getTime())) return null;
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.max(0, Math.round((day(end) - day(start)) / 86_400_000));
}
export const daysLabel = (n: number | null) =>
  n === null ? "" : n === 0 ? "Aujourd'hui" : n === 1 ? "1 jour" : `${n} jours`;

/** Position du colis sur le trajet : 0 = Miami … 3 = Agence (valeurs intermédiaires = entre deux arrêts). */
export function routePosition(status: string): number {
  switch (status) {
    case "Reçu à Miami": return 0;
    case "En préparation": return 0.45;
    case "En transit": return 1;
    case "Arrivé en Haïti": return 2;
    case "En route vers agence": return 2.5;
    case "Disponible": case "Facturé": case "Livré": return 3;
    default: return 0;
  }
}

/** Étape regroupée pour les compteurs du manifeste. */
export function stageOf(status: string): 0 | 1 | 2 | 3 {
  const pos = routePosition(status);
  return pos < 1 ? 0 : pos < 2 ? 1 : pos < 3 ? 2 : 3;
}

function stageTone(status: string) {
  if (status === "Disponible") return "bg-emerald-50 text-emerald-700";
  if (status === "En attente") return "bg-amber-50 text-amber-800";
  if (status === "Livré") return "bg-slate-100 text-slate-700";
  if (status === "Facturé") return "bg-blue-50 text-blue-700";
  if (stageOf(status) === 2) return "bg-violet-50 text-violet-700";
  return "bg-sky-50 text-sky-800";
}

export function RouteStrip({ status, onDark = false }: { status: string; onDark?: boolean }) {
  const pos = routePosition(status);
  const done = status === "Livré";
  const pct = (pos / 3) * 100;
  return <div className="pt-1" aria-label={`Trajet : ${status}`}>
    <div className={`relative mx-[5px] h-[3px] rounded-full ${onDark ? "" : "text-navy"}`} style={{ background: onDark ? "rgba(255,255,255,.18)" : undefined }}>
      {!onDark && <span aria-hidden="true" className="absolute inset-0 rounded-full bg-current opacity-[.12]" />}
      <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${pct}%`, background: done ? "#059669" : onDark ? "#fff" : "currentColor" }} />
      {STOPS.map((stop, i) => {
        const reached = pos >= i;
        const current = !done && Math.floor(pos) === i && (pos === i || i === 3);
        return <span key={stop} className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full" style={{
          left: `${(i / 3) * 100}%`, width: current ? 11 : 7, height: current ? 11 : 7,
          background: reached ? (done ? "#059669" : onDark ? "#fff" : "currentColor") : onDark ? "#3b5384" : "rgb(148 163 184 / .45)",
          boxShadow: current ? "0 0 0 4px rgba(228,101,10,.22)" : undefined,
          outline: current ? "2px solid #E4650A" : undefined
        }} />;
      })}
      {!Number.isInteger(pos) && !done && <span className="absolute top-1/2 h-[9px] w-[9px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#E4650A]" style={{ left: `${pct}%`, boxShadow: "0 0 0 4px rgba(228,101,10,.22)" }} />}
    </div>
    <div className="mt-2 grid grid-cols-4 text-[10px] font-medium tracking-[.06em]">
      {STOPS.map((stop, i) => <span key={stop} className={`${i === 0 ? "text-left" : i === 3 ? "text-right" : "text-center"} ${pos >= i ? (onDark ? "text-white" : "text-navy") : onDark ? "text-white/40" : "text-navy/35"}`}>{stop.toUpperCase()}</span>)}
    </div>
  </div>;
}

/** Encoches latérales à `fromBottom` px du bas (masque CSS : vraiment découpées). */
export function notchMask(fromBottom: number) {
  const m = `radial-gradient(circle 8px at 0 calc(100% - ${fromBottom}px), transparent 98%, #000 100%) left / 51% 100% no-repeat, radial-gradient(circle 8px at 100% calc(100% - ${fromBottom}px), transparent 98%, #000 100%) right / 51% 100% no-repeat`;
  return { WebkitMask: m, mask: m } as const;
}

/** Code-barres décoratif, stable pour un même texte. */
export function Barcode({ value, className = "", color = "currentColor" }: { value: string; className?: string; color?: string }) {
  const bars: number[] = [];
  for (const ch of (value || "STANDA").repeat(3).slice(0, 36)) { const c = ch.charCodeAt(0); bars.push(1 + (c % 3), 1 + ((c >> 2) % 2)); }
  let x = 0;
  const rects = bars.map((w, i) => { const r = i % 2 === 0 ? <rect key={i} x={x} y={0} width={w} height={40} fill={color} /> : null; x += w + 0.6; return r; });
  return <svg aria-hidden="true" viewBox={`0 0 ${x} 40`} preserveAspectRatio="none" className={className}>{rects}</svg>;
}

/** Équivalent en gourdes, en petit sous le prix USD. Rien si le taux n'est pas connu. */
export function Gourdes({ value, className }: { value?: number | null; className?: string }) {
  if (!(Number(value) > 0)) return null;
  return <span className={cn("block text-[10.5px] font-medium tracking-normal text-navy/50", className)}>{Number(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} HTG</span>;
}

export function ParcelCard({ p, onOpen, price, invoicedPrice, htg, special, selector, conduce }: {
  p: Pkg; onOpen: () => void; price?: number | null; invoicedPrice?: number | null; htg?: number | null; special?: boolean;
  /** Numéro de la Conduce du colis (si le colis en a déjà une). */
  conduce?: string | null;
  selector?: { selected: boolean; disabled: boolean; title?: string; onToggle: () => void };
}) {
  const weight = Number(p.weight) || 0;
  // Colis spécial : pas de tarif automatique. Tant que STANDA n'a pas fixé le prix
  // (facture), il reste « En attente » côté client, sans prix affiché.
  const pricePending = !!special && invoicedPrice == null && price == null;
  const shown = invoicedPrice ?? (pricePending ? null : price) ?? null;
  const shownStatus = pricePending && p.status === "Disponible" ? "En attente" : p.status;
  return <motion.article initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} whileTap={{ scale: 0.985 }} transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
    className={cn("parcel-card relative mb-3 overflow-hidden rounded-[22px] bg-[#c9d1dd] transition-shadow", selector?.selected ? "ring-2 ring-[#E4650A]" : "ring-1 ring-[#122B5C]/[.07]")} style={notchMask(54)}>
    <button type="button" onClick={onOpen} className="block w-full text-left">
      <div className="px-4 pb-4 pt-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[10px] font-medium tracking-[.16em] text-navy/40">N° DE SUIVI</p>
            <p className="mt-0.5 truncate font-mono text-[15px] font-semibold tracking-tight text-navy">{p.tracking_number || "·"}</p>
            {p.tracking_manual && <p className="truncate font-mono text-[11px] text-navy/45">{p.tracking_manual}</p>}
            {conduce && <p className="mt-1 inline-flex rounded-md bg-navy px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-white">CONDUCE {conduce}</p>}
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            {!selector && <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${stageTone(shownStatus)}`}>{shownStatus}</span>}
            {arrivalLabel(p) && <span className={`text-right text-[11px] leading-tight text-navy/50 ${selector ? "mr-9 mt-1" : ""}`}>
              Reçu le {arrivalLabel(p)}
              {daysSinceArrival(p) !== null && <span className="block text-[10px] text-navy/40" title="Nombre de jours depuis l'arrivée du colis à Miami">{p.status === "Livré" ? (daysSinceArrival(p) === 0 ? "Remis le jour même" : `Remis en ${daysLabel(daysSinceArrival(p))}`) : daysLabel(daysSinceArrival(p))}</span>}
            </span>}
          </div>
        </div>
        {(special || selector) && <div className="mt-2 flex flex-wrap gap-1">
          {selector && <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${stageTone(shownStatus)}`}>{shownStatus}</span>}
          {special && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800">Colis spécial</span>}
        </div>}
        <div className="mt-4"><RouteStrip status={p.status} /></div>
      </div>
      {/* Ligne détachable */}
      <div className="mx-3 border-t border-dashed border-navy/15" />
      <div className="flex h-[54px] items-center justify-between gap-3 px-4">
        <span className="min-w-0 truncate text-[12.5px] text-navy/55">{p.content || "Contenu non précisé"} · <span className="font-mono text-navy/70">{weight > 0 ? lb(weight) : "·"}</span></span>
        {shown != null
          ? <span className={`shrink-0 text-right text-[17px] font-semibold leading-tight tracking-tight ${invoicedPrice != null ? "text-navy" : "text-[#E4650A]"}`}>{usd(shown)}<Gourdes value={htg} /></span>
          : pricePending ? <span className="shrink-0 text-[11.5px] font-semibold text-amber-700">Prix en attente</span> : null}
      </div>
    </button>
    {selector && <button type="button" role="checkbox" aria-checked={selector.selected} aria-label="Choisir ce colis" disabled={selector.disabled} title={selector.title} onClick={selector.onToggle}
      className={`absolute right-3.5 top-3.5 grid h-7 w-7 place-items-center rounded-full border-2 transition disabled:opacity-30 ${selector.selected ? "border-[#E4650A] bg-[#E4650A] text-white" : "border-navy/20 bg-white text-transparent"}`}>
      <Check size={14} />
    </button>}
  </motion.article>;
}

/** Écran « Miami » : manifeste façon tableau des départs, à la place des deux pastilles. */
export function ManifestCard({ list }: { list: Pkg[] }) {
  const counts = [0, 0, 0, 0];
  let weight = 0;
  for (const p of list) { counts[stageOf(p.status)]++; weight += Number(p.weight) || 0; }
  const max = Math.max(1, ...counts.slice(0, 3));
  const rows: Array<[string, number]> = [["Reçus à Miami", counts[0]], ["En transit", counts[1]], ["Arrivés en Haïti", counts[2]]];
  return <motion.section initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }} className="mb-4 overflow-hidden rounded-[26px] bg-navy text-white">
    <div className="flex items-end justify-between gap-4 px-5 pb-4 pt-5">
      <div>
        <p className="text-[10.5px] font-medium tracking-[.18em] text-[#ffb27a]">MANIFESTE · EN ROUTE VERS VOUS</p>
        <p className="mt-2 text-[44px] font-semibold leading-none tracking-[-0.04em]">{list.length}<span className="ml-2 text-[15px] font-medium tracking-normal text-white/60">colis</span></p>
      </div>
      <div className="text-right">
        <p className="text-[10.5px] tracking-[.18em] text-white/45">POIDS TOTAL</p>
        <p className="mt-1 font-mono text-[22px] font-semibold">{weight.toFixed(2)}<span className="ml-1 text-[13px] text-white/60">lb</span></p>
      </div>
    </div>
    <div className="divide-y divide-white/10 border-t border-white/10">
      {rows.map(([label, n]) => <div key={label} className="flex items-center gap-3 px-5 py-2.5">
        <span className="w-[118px] shrink-0 text-[12.5px] text-white/70">{label}</span>
        <span className="h-[6px] flex-1 overflow-hidden rounded-full bg-white/10"><motion.span className="block h-full rounded-full bg-white" initial={{ width: 0 }} animate={{ width: `${(n / max) * 100}%` }} transition={{ duration: 0.7, delay: 0.15, ease: [0.22, 1, 0.36, 1] }} style={{ opacity: n ? 1 : 0 }} /></span>
        <span className="w-7 shrink-0 text-right font-mono text-[15px] font-semibold">{String(n).padStart(2, "0")}</span>
      </div>)}
    </div>
  </motion.section>;
}

/** Écran « Disponible » : pass de retrait (façon carte d'embarquement). */
export function PickupPass({ agency, code, count, weight, total, totalHtg, shipping, fixedTax, normalTotal = null, specialCount, specialTotal = 0, specialPending = 0, footer }: {
  agency: string; code: string; count: number; weight: number; total: number | null; totalHtg?: number | null; shipping: number | null; fixedTax: number | null;
  /** Sous-total des colis normaux (expédition + taxe). */
  normalTotal?: number | null;
  /** Colis spéciaux : nombre, total des prix fixés, nombre encore sans prix. Leur poids n'est pas dans `weight`. */
  specialCount: number; specialTotal?: number; specialPending?: number; footer?: ReactNode;
}) {
  const Field = ({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) => <div className="min-w-0">
    <p className="text-[9.5px] font-medium tracking-[.16em] text-navy/40">{label}</p>
    <p className={`mt-1 truncate ${strong ? "text-[17px] font-semibold text-navy" : "font-mono text-[14px] font-semibold text-navy"}`}>{value}</p>
  </div>;
  return <motion.section initial={{ opacity: 0, y: 12, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }} className="mb-4 overflow-hidden rounded-[26px] bg-white ring-1 ring-[#122B5C]/[.07]" style={notchMask(118)}>
    <div className="bg-navy px-5 pb-6 pt-5 text-white">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[10.5px] font-medium tracking-[.18em] text-[#ffb27a]">PASS DE RETRAIT</p>
        <p className="font-mono text-[12px] text-white/70">{code}</p>
      </div>
      <p className="mt-3 text-[10.5px] tracking-[.16em] text-white/45">À RETIRER À</p>
      <p className="mt-1 text-[22px] font-semibold leading-tight tracking-[-0.02em]">{agency.replace(/\s+[—–]\s+/g, ", ")}</p>
    </div>
    <div className="grid grid-cols-4 gap-3 px-5 py-4">
      <Field label="COLIS" value={String(count).padStart(2, "0")} />
      <Field label="POIDS" value={`${weight.toFixed(2)}`} />
      <Field label="EXPÉDITION" value={shipping != null ? usd(shipping) : "·"} />
      <Field label="TAXE" value={fixedTax ? usd(fixedTax) : "·"} />
    </div>
    {specialCount > 0 && <div className="mx-5 mb-3 space-y-1.5 rounded-2xl bg-[#f6f8fc] px-4 py-3 text-[12.5px]">
      <div className="flex items-center justify-between"><span className="text-navy/60">Colis normaux</span><span className="font-mono font-semibold text-navy">{normalTotal != null ? usd(normalTotal) : "·"}</span></div>
      <div className="flex items-center justify-between"><span className="text-navy/60">Colis spéciaux · {specialCount}</span><span className="font-mono font-semibold text-navy">{specialTotal > 0 ? usd(specialTotal) : "·"}</span></div>
      {specialPending > 0 && <p className="text-[11.5px] font-medium text-amber-700">{specialPending} colis spécial{specialPending > 1 ? "aux" : ""} : prix en attente de STANDA</p>}
      <p className="text-[10.5px] text-navy/45">Le poids des colis spéciaux n&apos;est pas compté dans le poids total.</p>
    </div>}
    <div className="mx-3 border-t border-dashed border-navy/15" />
    <div className="flex h-[118px] items-center justify-between gap-4 px-5">
      <div>
        <p className="text-[9.5px] font-medium tracking-[.16em] text-navy/40">{specialCount > 0 ? "GRAND TOTAL" : "TOTAL À PAYER"}</p>
        <p className="mt-1 text-[34px] font-semibold leading-none tracking-[-0.04em] text-[#E4650A]">{total != null ? usd(total) : "·"}</p>
        <Gourdes value={totalHtg} className="mt-1 text-[12px]" />
      </div>
      <div className="w-[38%] shrink-0 text-right">
        <Barcode value={code} className="h-12 w-full text-navy" />
        <p className="mt-1 font-mono text-[10px] tracking-[.2em] text-navy/50">{code}</p>
      </div>
    </div>
    {footer}
  </motion.section>;
}
