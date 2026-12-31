"use client";

import { useState } from "react";
import { CheckCircle2, ChevronDown, RefreshCw } from "@/components/icons";
import { Spinner } from "@/components/Loader";
import { periodLabel, resetDate, type ReportReset, type ResetTotals } from "@/lib/report-reset";

const money = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100;
const usd = (value: unknown) => `$${money(value).toFixed(2)}`;
const htg = (value: unknown) => `${new Intl.NumberFormat("fr-HT", { maximumFractionDigits: 2 }).format(money(value))} HTG`;
const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? "s" : ""}`;

/** Résumé d'une période : seulement les chiffres connus pour ce rapport. */
export function totalsText(t: ResetTotals) {
  const parts: string[] = [];
  if (t.payments !== undefined) parts.push(plural(t.payments, "paiement"));
  if (t.cash_usd || t.cash_htg) parts.push([t.cash_usd ? usd(t.cash_usd) : "", t.cash_htg ? htg(t.cash_htg) : ""].filter(Boolean).join(" + "));
  if (t.invoices !== undefined) parts.push(`${plural(t.invoices, "facture")}${t.invoiced_usd ? ` · ${usd(t.invoiced_usd)}` : ""}`);
  return parts.join(" · ") || "Aucun mouvement";
}

/**
 * Carte « Remise à zéro » d'un rapport STANDA. L'administrateur confirme en
 * deux temps ; la période fermée part dans l'historique avec ses totaux.
 */
export default function ReportResetPanel({ label, start, current, history, onReset, onClose }: {
  label: string; start: string | null; current: ResetTotals; history: ReportReset[];
  onReset: () => Promise<void>;
  /** Fenêtre : bouton « Fermer ». */
  onClose?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  const confirm = async () => {
    setBusy(true);
    try { await onReset(); setConfirming(false); } finally { setBusy(false); }
  };

  return <section className="card p-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0"><h2 className="h-sec">Remise à zéro · {label}</h2><p className="mt-0.5 text-[13px] text-[#667085]">Période en cours {periodLabel(start)}</p></div>
      <div className="text-right"><p className="text-[13px] text-[#667085]">{current.received_usd !== undefined ? "Encaissé sur la période" : "Facturé sur la période"}</p><p className="text-lg font-semibold text-ink">{usd(current.received_usd ?? current.invoiced_usd)}</p><p className="text-xs text-slate-500">{totalsText(current)}</p></div>
    </div>
    {confirming ? <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3">
      <p className="text-sm font-bold text-amber-900">Remettre à zéro le rapport {label} ? La période en cours ({totalsText(current)}) sera gardée dans l’historique et le rapport repartira de zéro.</p>
      <p className="mt-1 text-[13px] text-amber-900">Aucun paiement, reçu, facture ni solde client n’est supprimé. La caisse des agences n’est pas touchée.</p>
      <div className="mt-3 flex flex-wrap gap-2"><button type="button" disabled={busy} onClick={() => void confirm()} className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-emerald-600 px-4 text-sm font-bold text-white disabled:opacity-60">{busy ? <Spinner size={16} /> : <CheckCircle2 size={17} />}{busy ? "Remise à zéro…" : "Confirmer la remise à zéro"}</button><button type="button" disabled={busy} onClick={() => setConfirming(false)} className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 text-sm font-bold text-slate-700">Annuler</button></div>
    </div> : <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
      <button type="button" onClick={() => setConfirming(true)} className="btn"><RefreshCw size={16} /> Remettre à zéro</button>
      {onClose && <button type="button" onClick={onClose} className="btn btn-ghost">Fermer</button>}
      {history.length > 0 && <button type="button" aria-expanded={showHistory} onClick={() => setShowHistory((v) => !v)} className="inline-flex items-center gap-1 text-sm font-bold text-navy underline-offset-2 hover:underline">Périodes précédentes ({history.length}) <ChevronDown size={16} className={showHistory ? "rotate-180" : ""} /></button>}
    </div>}
    {showHistory && history.length > 0 && <div className="mt-3 max-h-[320px] overflow-auto rounded-xl border border-line"><table className="w-full min-w-[640px] text-sm"><thead><tr>{["Période", "Encaissé", "Détail", "Par"].map((title) => <th className="th" key={title}>{title}</th>)}</tr></thead><tbody>{history.map((row, index) => <tr key={row.id} className={index % 2 ? "bg-mist" : ""}><td className="td whitespace-nowrap">{row.period_start ? resetDate(row.period_start) : "Début"}<span className="block text-xs text-slate-500">au {resetDate(row.reset_at)}</span></td><td className="td text-right font-semibold">{usd(row.totals?.received_usd)}</td><td className="td text-[13px]">{totalsText(row.totals ?? {})}</td><td className="td">{row.reset_by || "·"}</td></tr>)}</tbody></table></div>}
  </section>;
}
