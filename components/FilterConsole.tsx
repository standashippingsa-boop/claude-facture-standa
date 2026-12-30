"use client";

import { useId, useRef, useState } from "react";
import { CheckSquare, ChevronDown, RotateCcw, Search, SlidersHorizontal, X } from "@/components/icons";

export type FilterField = {
  key: string;
  label: string;
  type?: "select" | "text" | "date" | "number";
  value: string;
  onChange: (value: string) => void;
  options?: { value: string; label: string }[];
  placeholder?: string;
  min?: number;
  step?: number;
  /** Chwa travay la bezwen (pa yon senp filtè) : toujou vizib nan ba a, pa kache dèyè « Filtrer ». */
  pinned?: boolean;
};

/**
 * Menm kontwòl filtraj pou tout lis entèn STANDA yo. Chak paj bay kritè ki
 * gen sans pou done pa li; ba a toujou kenbe menm jan: rechèch, yon sèl bouton
 * « Filtrer » ki louvri kritè yo, efase, kantite rezilta, epi (si paj la pèmèt)
 * seleksyon tout rezilta yo. Lè panèl la fèmen, filtè aktif yo rete vizib an
 * ti etikèt (chak gen yon × pou retire l).
 */
export default function FilterConsole({
  query, onQueryChange, queryPlaceholder = "Rechercher…", fields, onClear,
  resultCount, selection,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  queryPlaceholder?: string;
  fields: FilterField[];
  onClear: () => void;
  resultCount?: number;
  selection?: {
    selectedCount: number;
    allSelected: boolean;
    onToggleAll: () => void;
    label?: string;
    disabled?: boolean;
  };
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const pinned = fields.filter((field) => field.pinned);
  const hidden = fields.filter((field) => !field.pinned);
  const active = hidden.filter((field) => field.value !== "");
  const activeCount = (query.trim() ? 1 : 0) + fields.filter((field) => field.value !== "").length;
  const valueLabel = (field: FilterField) => field.type === "select"
    ? field.options?.find((option) => option.value === field.value)?.label ?? field.value
    : field.value;
  const close = () => { setOpen(false); toggleRef.current?.focus(); };
  const control = (field: FilterField, className = "") => field.type === "select" ? (
    <select className={`input w-full !py-2 text-xs ${className}`} value={field.value} onChange={(event) => field.onChange(event.target.value)}>
      <option value="">Tous</option>
      {(field.options ?? []).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ) : (
    <input className={`input w-full !py-2 text-xs ${className}`} type={field.type ?? "text"} value={field.value}
      min={field.min} step={field.step} placeholder={field.placeholder}
      onChange={(event) => field.onChange(event.target.value)} />
  );

  return (
    <div className="card p-3 sm:p-3.5 space-y-3">
      <div className="flex flex-col lg:flex-row gap-2 lg:items-center">
        <label className="relative flex-1 min-w-0">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input className="input w-full !pl-9" value={query} onChange={(event) => onQueryChange(event.target.value)}
            placeholder={queryPlaceholder} />
        </label>
        {pinned.map((field) => (
          <label key={field.key} className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-semibold text-mute whitespace-nowrap">{field.label}</span>
            {control(field, "lg:!w-44")}
          </label>
        ))}
        <div className="flex flex-wrap gap-2 items-center">
          {hidden.length > 0 && (
            <button ref={toggleRef} type="button" onClick={() => setOpen((value) => !value)}
              aria-expanded={open} aria-controls={panelId}
              className="btn btn-ghost !py-2 !px-3.5 text-xs">
              <SlidersHorizontal size={14} /> Filtrer{active.length ? ` · ${active.length}` : ""}
              <ChevronDown size={14} className={`transition-transform ${open ? "rotate-180" : ""}`} />
            </button>
          )}
          {resultCount !== undefined && <span className="text-xs font-semibold text-mute px-1">{resultCount} résultat{resultCount > 1 ? "s" : ""}</span>}
          {activeCount > 0 && (
            <button type="button" onClick={onClear} className="btn btn-ghost !py-2 !px-2.5 text-xs" title="Effacer tous les filtres">
              <RotateCcw size={14} /> Effacer
            </button>
          )}
          {selection && (
            <button type="button" onClick={selection.onToggleAll} disabled={selection.disabled}
              className="btn btn-brand !py-2 text-xs disabled:opacity-50">
              <CheckSquare size={14} /> {selection.allSelected ? "Désélectionner" : selection.label ?? "Sélectionner les résultats"}
              {selection.selectedCount > 0 ? ` (${selection.selectedCount})` : ""}
            </button>
          )}
        </div>
      </div>

      {!open && active.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="Filtres actifs">
          {active.map((field) => (
            <li key={field.key} className="inline-flex items-center gap-1 rounded-md border border-[#c9c5bb] bg-[#f6f4ef] py-0.5 pl-2 pr-0.5 text-xs">
              <span className="text-mute">{field.label} :</span>
              <b className="max-w-[14rem] truncate font-semibold text-ink">{valueLabel(field)}</b>
              <button type="button" onClick={() => { field.onChange(""); toggleRef.current?.focus(); }} aria-label={`Retirer le filtre ${field.label}`}
                className="grid h-6 w-6 place-items-center rounded text-mute hover:bg-[#e6e3dc] hover:text-ink">
                <X size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {hidden.length > 0 && (
        <div id={panelId} hidden={!open} className="rounded-lg border border-[#dedbd3] bg-[#faf9f6] p-3"
          onKeyDown={(event) => { if (event.key === "Escape") close(); }}>
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-mute">Filtrer par</p>
            <button type="button" onClick={close} className="text-xs font-semibold text-mute underline-offset-2 hover:text-ink hover:underline">Fermer</button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-6 gap-2">
            {hidden.map((field) => (
              <label key={field.key} className="min-w-0">
                <span className="block text-[10px] uppercase tracking-wide font-bold text-mute mb-1">{field.label}</span>
                {control(field)}
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
