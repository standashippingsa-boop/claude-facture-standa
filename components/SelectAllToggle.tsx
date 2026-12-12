"use client";

import { useEffect, useRef } from "react";
import { cn } from "@/lib/cn";

/**
 * Case « Tout sélectionner » réutilisable au-dessus d'une liste à cocher.
 * Cochée = tout est choisi ; à moitié = une partie ; un clic coche tout ou
 * décoche tout. `total` = nombre d'éléments sélectionnables.
 */
export default function SelectAllToggle({ selected, total, onChange, disabled = false, className, label = "Tout sélectionner" }: {
  selected: number; total: number; onChange: (selectAll: boolean) => void;
  disabled?: boolean; className?: string; label?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const all = total > 0 && selected >= total;
  const some = selected > 0 && !all;
  useEffect(() => { if (ref.current) ref.current.indeterminate = some; }, [some]);
  return <label className={cn("inline-flex cursor-pointer select-none items-center gap-2 text-[13px] font-semibold text-slate-700", (disabled || !total) && "cursor-not-allowed opacity-50", className)}>
    <input ref={ref} type="checkbox" checked={all} disabled={disabled || !total} onChange={() => onChange(!all)} className="h-4 w-4 shrink-0 accent-navy" />
    <span>{all ? "Tout désélectionner" : label} <span className="font-normal text-slate-500">({selected}/{total})</span></span>
  </label>;
}
