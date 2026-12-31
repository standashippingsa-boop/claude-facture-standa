"use client";
import type { ReactNode } from "react";
import Link from "next/link";
import { ChevronRight } from "@/components/icons";

/**
 * Briques de l'écran Paramètres : groupes titrés de lignes compactes sur carte blanche,
 * icône dans un petit carré, trait de séparation aligné sur le texte, flèche ou interrupteur.
 */

export function Switch({ checked, onChange, label, disabled = false }: {
  checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean;
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors duration-200 disabled:opacity-40 ${checked ? "bg-navy" : "bg-slate-300"}`}>
      <span className={`switch-knob h-5 w-5 rounded-full bg-white shadow transition-transform duration-200 ${checked ? "translate-x-6" : "translate-x-1"}`} />
    </button>
  );
}

export function SettingsGroup({ title, children, footer }: { title?: string; children: ReactNode; footer?: ReactNode }) {
  return (
    <section>
      {title && <h2 className="px-1 pb-2 text-[13.5px] font-bold text-ink">{title}</h2>}
      <div className="overflow-hidden rounded-2xl border border-line bg-white">{children}</div>
      {footer && <p className="px-1 pt-1.5 text-[12px] leading-snug text-mute">{footer}</p>}
    </section>
  );
}

function RowInner({ icon, title, sub, right }: { icon?: ReactNode; title: ReactNode; sub?: ReactNode; right?: ReactNode }) {
  return <>
    {icon && <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-navy/[.07] text-navy">{icon}</span>}
    <span className="min-w-0 flex-1">
      <span className="block text-[15px] font-medium text-ink">{title}</span>
      {sub && <span className="mt-0.5 block text-[12.5px] leading-snug text-mute">{sub}</span>}
    </span>
    {right}
  </>;
}

/** `set-row` / `set-row-icon` : trait de séparation entre deux lignes (globals.css). */
const row = (icon: ReactNode) => `set-row ${icon ? "set-row-icon" : ""} relative flex min-h-[52px] w-full items-center gap-3 px-4 py-2.5 text-left`;

/** Ligne qui ouvre une page (lien) ou un panneau (onClick). `value` : valeur actuelle, en gris avant la flèche. */
export function SettingsRow({ icon, title, sub, value, href, onClick }: {
  icon?: ReactNode; title: ReactNode; sub?: ReactNode; value?: ReactNode; href?: string; onClick?: () => void;
}) {
  const right = <>
    {value != null && <span className="shrink-0 text-[13px] text-mute">{value}</span>}
    <ChevronRight size={17} className="shrink-0 text-slate-300" />
  </>;
  const className = `${row(icon)} transition hover:bg-mist`;
  if (href) return <Link href={href} className={className}><RowInner icon={icon} title={title} sub={sub} right={right} /></Link>;
  return <button type="button" onClick={onClick} className={className}><RowInner icon={icon} title={title} sub={sub} right={right} /></button>;
}

/** Ligne avec interrupteur on/off. */
export function SwitchRow({ icon, title, sub, checked, onChange, disabled = false }: {
  icon?: ReactNode; title: ReactNode; sub?: ReactNode; checked: boolean; onChange: (next: boolean) => void; disabled?: boolean;
}) {
  return (
    <div className={row(icon)}>
      <RowInner icon={icon} title={title} sub={sub} right={<Switch checked={checked} onChange={onChange} disabled={disabled} label={typeof title === "string" ? title : "Activer"} />} />
    </div>
  );
}

/** Ligne avec une petite case de saisie à droite (poids, prix…). */
export function InputRow({ icon, title, id, children }: { icon?: ReactNode; title: string; id: string; children: ReactNode }) {
  return (
    <div className={row(icon)}>
      <RowInner icon={icon} title={<label htmlFor={id}>{title}</label>} right={children} />
    </div>
  );
}

/** Classe de la case de saisie d'une InputRow. */
export const rowInput = "w-24 shrink-0 rounded-lg border border-line bg-mist px-2.5 py-1.5 text-right text-[14px] font-semibold text-ink outline-none transition focus:border-navy focus:bg-white";
