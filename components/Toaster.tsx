"use client";

import { useEffect, useRef, useState } from "react";
import { dismissToast, subscribeToasts, type ToastItem, type ToastTone } from "@/lib/notify";

/**
 * Notifications de toute l'application (monté une fois dans app/layout.tsx).
 * Une seule forme partout, la petite confirmation (celle de « Prix enregistré ») :
 * succès ou modification -> pastille verte ✓, échec -> pastille rouge ✕,
 * avis -> pastille orange !. Elle ne couvre jamais la page et se ferme seule
 * (durée : lib/notify.ts) ; un clic la ferme ; elle attend tant que la souris
 * ou le clavier est dessus, ou que l'onglet est caché.
 * Place : en bas, au-dessus des barres d'action du bas (sélection, « Remettre »,
 * navigation). Quand une fenêtre (aria-modal) est ouverte, elle passe en haut et
 * laisse passer les touchers (règle `.standa-toasts` dans app/globals.css), pour
 * ne jamais couvrir ni bloquer les boutons de cette fenêtre.
 */
const TONES: Record<ToastTone, { circle: string; shadow: string; button: string }> = {
  success: { circle: "bg-emerald-500", shadow: "shadow-[0_18px_50px_rgba(16,185,129,0.45)]", button: "bg-emerald-600 hover:bg-emerald-700" },
  error: { circle: "bg-red-600", shadow: "shadow-[0_18px_50px_rgba(220,38,38,0.40)]", button: "bg-red-600 hover:bg-red-700" },
  warning: { circle: "bg-amber-500", shadow: "shadow-[0_18px_50px_rgba(245,158,11,0.40)]", button: "bg-[#0a2b61] hover:bg-[#0c397a]" },
  info: { circle: "bg-amber-500", shadow: "shadow-[0_18px_50px_rgba(245,158,11,0.40)]", button: "bg-[#0a2b61] hover:bg-[#0c397a]" }
};

export default function Toaster() {
  const [items, setItems] = useState<ToastItem[]>([]);
  useEffect(() => subscribeToasts(setItems), []);
  // Zone toujours présente (même vide) : les lecteurs d'écran annoncent chaque nouvelle notification.
  return <div aria-live="polite" className="standa-toasts pointer-events-none fixed inset-x-0 bottom-[calc(7.5rem+env(safe-area-inset-bottom))] z-[210] flex flex-col items-center gap-2 px-4 md:bottom-24">
    {items.map((item) => <Notice key={item.id} item={item} />)}
  </div>;
}

/** Petite confirmation : ✓ vert, ✕ rouge ou ! orange. */
function Notice({ item }: { item: ToastItem }) {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [hidden, setHidden] = useState(() => document.visibilityState === "hidden");
  const left = useRef(item.duration);
  useEffect(() => {
    const onVisibility = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  const paused = hover || focus || hidden;
  useEffect(() => {
    if (paused || item.duration <= 0) return;
    const started = Date.now();
    const timer = window.setTimeout(() => dismissToast(item.id), left.current);
    // Après une pause, il reste au moins le temps de reprendre la lecture.
    return () => { window.clearTimeout(timer); left.current = Math.max(1500, left.current - (Date.now() - started)); };
  }, [paused, item.id, item.duration]);
  const error = item.tone === "error";
  return <div role={error ? "alert" : undefined} className="pointer-events-auto max-w-md">
    <button type="button" onClick={() => dismissToast(item.id)}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}
      className="flex w-full items-center gap-2.5 rounded-xl bg-slate-900 px-3.5 py-2.5 text-left text-sm font-semibold text-white shadow-[0_10px_30px_rgba(15,23,42,0.3)]">
      <span className={`grid h-6 w-6 shrink-0 place-items-center rounded-full ${TONES[item.tone].circle}`}>
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="white" strokeWidth={3.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {item.tone === "success" ? <path d="M5 12.5l4.5 4.5L19 7.5" /> : error ? <path d="M6 6l12 12M18 6 6 18" /> : <path d="M12 6.5v7M12 17.5h.01" />}
        </svg>
      </span>
      <span className="min-w-0 break-words">
        {item.title && <span className="block text-xs font-semibold text-white/75">{item.title}</span>}
        <span className="block whitespace-pre-line">{item.text}</span>
      </span>
    </button>
  </div>;
}

function ToneIcon({ tone }: { tone: ToastTone }) {
  return <svg viewBox="0 0 24 24" className="h-[4.5rem] w-[4.5rem] sm:h-20 sm:w-20" fill="none" stroke="white" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {tone === "success" && <path className="sd-check" d="M5 12.5l4.5 4.5L19 7.5" />}
    {tone === "error" && <><path className="sd-check" d="M7 7l10 10" /><path className="sd-check sd-check-late" d="M17 7L7 17" /></>}
    {(tone === "warning" || tone === "info") && <><path className="sd-check" d="M12 6.5v7" /><path d="M12 17.5h.01" strokeWidth={3.6} /></>}
  </svg>;
}

/**
 * Message DANS la page (pas une notification) : pour un écran qui ne peut pas
 * s'afficher du tout (reçu introuvable, espace indisponible…) — il n'y a rien derrière.
 */
export function MessageScreen({ tone, title, text, actionLabel, onAction, fullPage = false }: {
  tone: ToastTone; title: string; text: string; actionLabel?: string; onAction?: () => void; fullPage?: boolean;
}) {
  const style = TONES[tone];
  return <div role={tone === "error" ? "alert" : "status"} className={`flex flex-col items-center justify-center bg-white px-6 py-12 text-center ${fullPage ? "min-h-screen" : "min-h-[60vh] rounded-3xl"}`}>
    <div className={`sd-pop grid h-32 w-32 place-items-center rounded-full sm:h-36 sm:w-36 ${style.circle} ${style.shadow}`}><ToneIcon tone={tone} /></div>
    <h2 className="mt-7 text-balance text-2xl font-black tracking-tight text-[#0a2b61] sm:text-3xl">{title}</h2>
    <p className="mx-auto mt-3 max-w-md whitespace-pre-line break-words text-base font-semibold leading-relaxed text-slate-600">{text}</p>
    {actionLabel && onAction && <button type="button" onClick={onAction} className={`mt-8 flex min-h-12 w-full max-w-xs items-center justify-center rounded-2xl px-6 text-base font-black text-white shadow-sm outline-none transition focus-visible:ring-4 focus-visible:ring-slate-300 ${style.button}`}>{actionLabel}</button>}
  </div>;
}
