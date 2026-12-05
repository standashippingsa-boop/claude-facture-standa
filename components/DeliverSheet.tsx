"use client";

import { useState, type ReactNode } from "react";
import { CheckCircle2, X } from "@/components/icons";
import { Spinner } from "@/components/Loader";
import { parsePaymentAmount } from "@/lib/invoice-payable";
import { PAYMENT_METHODS } from "@/lib/payment-allocation";
import { cn } from "@/lib/cn";

/* ═══════════════════════════════════════════════════════════════════════════
 * FENÊTRE DE REMISE — modèle « néo-banque » (choisi par la direction, modèle A).
 * Partagée par l'app du point de retrait et l'administration : même écran,
 * même règle. Montant au centre, choix Livrer / Facturer, montant reçu ; ce
 * qui n'est pas payé devient le solde du client. Aucun appel réseau ici.
 * ═══════════════════════════════════════════════════════════════════════════ */

export type DeliverMode = "livrer" | "facturer";
export type DeliverLine = { amount: number; currency: "USD" | "HTG"; method: string; reference: string };
type Amount = { usd: number; htg: number };
export type DeliverParcel = { invoice_id?: string | null; is_special?: boolean; usd: number; htg: number };
export type DeliverSummary = {
  count: number;
  normal: Amount & { count: number };
  special: Amount & { count: number };
  /** Reste à payer sur les factures déjà émises de ces colis. */
  invoiced: Amount & { count: number };
  due: Amount;
};

/** Totaux de la remise : colis sans facture (vrais prix) + reste des factures déjà émises. */
export function summarizeDelivery(parcels: DeliverParcel[], invoiceRemaining: (invoiceId: string) => Amount | null): DeliverSummary {
  const add = (a: Amount, b: Amount) => ({ usd: a.usd + b.usd, htg: a.htg + b.htg });
  let normal = { usd: 0, htg: 0, count: 0 }, special = { usd: 0, htg: 0, count: 0 };
  for (const p of parcels.filter((item) => !item.invoice_id)) {
    if (p.is_special) special = { ...add(special, p), count: special.count + 1 };
    else normal = { ...add(normal, p), count: normal.count + 1 };
  }
  const ids = Array.from(new Set(parcels.map((p) => String(p.invoice_id ?? "")).filter(Boolean)));
  let invoiced = { usd: 0, htg: 0, count: ids.length };
  for (const id of ids) { const left = invoiceRemaining(id); if (left) invoiced = { ...add(invoiced, left), count: ids.length }; }
  return { count: parcels.length, normal, special, invoiced, due: add(add(normal, special), invoiced) };
}

/** Pastille de chaque moyen de paiement (couleurs sobres, sans logo de marque). */
const METHOD_LOOK: Record<string, { mark: string; tint: string; ink: string }> = {
  "Espèces": { mark: "HTG", tint: "#dcfce7", ink: "#166534" },
  "MonCash": { mark: "MC", tint: "#fee2e2", ink: "#b91c1c" },
  "NatCash": { mark: "NC", tint: "#ffedd5", ink: "#c2410c" },
  "Zelle": { mark: "Z", tint: "#ede9fe", ink: "#6d28d9" },
  "Virement bancaire": { mark: "VB", tint: "#e0e7ff", ink: "#122B5C" },
};
const fmtUsd = (value: number) => "$" + Number(value || 0).toFixed(2);
const fmtHtg = (value: number) => new Intl.NumberFormat("fr-CA", { maximumFractionDigits: 2 }).format(Number(value || 0)) + " HTG";
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join("") || "SC";

export default function DeliverSheet({ customerName, customerCode, summary, priorBalanceUsd = 0, busy, onCancel, onConfirm, showModes = true, title = "Remise", cancelLabel = "Annuler", note, error }: {
  customerName: string; customerCode: string; summary: DeliverSummary; priorBalanceUsd?: number; busy: boolean;
  onCancel: () => void; onConfirm: (mode: DeliverMode, lines: DeliverLine[]) => void;
  /** false : facture déjà émise (pas de choix Livrer / Facturer). */
  showModes?: boolean; title?: string; cancelLabel?: string; note?: ReactNode; error?: string;
}) {
  const [mode, setMode] = useState<DeliverMode>("livrer");
  const [amountText, setAmountText] = useState("");
  const [currency, setCurrency] = useState<"USD" | "HTG">("HTG");
  const [method, setMethod] = useState<string>(PAYMENT_METHODS[0]);
  const [reference, setReference] = useState("");
  const { due } = summary;
  const rate = due.usd > 0 && due.htg > 0 ? due.htg / due.usd : 0;
  const amount = amountText.trim() ? parsePaymentAmount(amountText) : 0;
  const amountOk = amount !== null && amount >= 0;
  const value = amountOk ? amount! : 0;
  const leftUsd = Math.max(0, due.usd - (currency === "USD" ? value : rate ? value / rate : 0));
  const leftHtg = Math.max(0, due.htg - (currency === "HTG" ? value : value * rate));
  const tooMuch = currency === "USD" ? value > due.usd + 0.4 : value > due.htg + 50;
  const canConfirm = !busy && amountOk && !tooMuch;
  const submit = () => { if (canConfirm) onConfirm(mode, value > 0 ? [{ amount: value, currency, method, reference: reference.trim() }] : []); };
  const row = (label: ReactNode, val: ReactNode, tone = "") => <div className="flex items-baseline justify-between gap-3 border-b border-[#f0f1f3] py-2.5 text-[14px] last:border-b-0">
    <span className="text-[#6b7280]">{label}</span><span className={cn("text-right font-semibold tabular-nums", tone)}>{val}</span>
  </div>;
  const both = (a: Amount) => <>{fmtUsd(a.usd)}<span className="block text-[11.5px] font-normal text-[#6b7280]">{fmtHtg(a.htg)}</span></>;

  return <div role="dialog" aria-modal="true" aria-labelledby="deliver-sheet-title" className="fixed inset-0 z-[150] flex items-end justify-center bg-[rgba(10,14,25,0.55)] sm:items-center sm:p-4" onClick={() => { if (!busy) onCancel(); }}>
    <div onClick={(event) => event.stopPropagation()} className="sd-pop flex max-h-[96vh] w-full max-w-[420px] flex-col overflow-hidden rounded-t-[28px] bg-[#f4f5f7] text-[#101318] shadow-[0_30px_80px_rgba(2,6,23,0.4)] sm:rounded-[28px]">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex items-center justify-between px-5 pt-4">
          <span id="deliver-sheet-title" className="text-[15px] font-bold">{title}</span>
          <button type="button" onClick={onCancel} disabled={busy} aria-label="Fermer" className="grid h-9 w-9 place-items-center rounded-full bg-[#e6e8ec] text-[#101318] disabled:opacity-40"><X size={16} /></button>
        </div>
        <div className="px-5 pt-2 text-center">
          <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-gradient-to-br from-[#122B5C] to-[#1E4A8F] text-[19px] font-extrabold text-white">{initials(customerName)}</div>
          <p className="mt-2 font-bold">{customerName || "Client"}</p>
          <p className="text-[13px] text-[#6b7280]">{customerCode} · {summary.count} colis</p>
          <p className="mt-3 text-[44px] font-extrabold leading-none tracking-[-0.03em] tabular-nums">{fmtUsd(due.usd)}</p>
          <p className="mt-1 text-[14px] text-[#6b7280] tabular-nums">{fmtHtg(due.htg)}</p>
        </div>

        {showModes && <>
          <div className="mx-5 mt-4 grid grid-cols-2 rounded-[14px] bg-[#e6e8ec] p-1" role="radiogroup" aria-label="Type de remise">
            {(["livrer", "facturer"] as const).map((id) => <button key={id} type="button" role="radio" aria-checked={mode === id} disabled={busy} onClick={() => setMode(id)}
              className={cn("h-10 rounded-[11px] text-[14px] font-bold transition", mode === id ? "bg-white text-[#101318] shadow-[0_2px_8px_rgba(0,0,0,0.08)]" : "text-[#4b5563]")}>{id === "livrer" ? "Livrer" : "Facturer"}</button>)}
          </div>
          <p className="mx-6 mt-2 text-center text-[12.5px] text-[#6b7280]">{mode === "livrer" ? "Facture enregistrée en arrière-plan" : "La facture PDF s'ouvre pour le client"}</p>
        </>}

        <div className="mx-5 mt-3 rounded-[18px] bg-white px-4 py-1">
          {summary.normal.count > 0 && row(`Colis normaux · ${summary.normal.count}`, both(summary.normal))}
          {summary.special.count > 0 && row(`Colis spéciaux · ${summary.special.count}`, both(summary.special))}
          {summary.invoiced.count > 0 && row(`Déjà facturé · ${summary.invoiced.count}`, summary.invoiced.usd > 0.009 ? both(summary.invoiced) : <span className="text-emerald-600">payé</span>)}
          {row("Solde antérieur", fmtUsd(priorBalanceUsd), priorBalanceUsd > 0.01 ? "text-red-600" : "text-emerald-600")}
        </div>
        {note && <div className="mx-5 mt-3 rounded-[14px] bg-emerald-50 px-4 py-2.5 text-[12.5px] text-emerald-900">{note}</div>}

        {due.usd > 0.009 && <div className="px-5 pb-2">
          <div className="mt-3 flex items-center gap-2 rounded-[18px] bg-white px-4 py-3 focus-within:ring-2 focus-within:ring-[#122B5C]/30">
            <input inputMode="decimal" value={amountText} disabled={busy} onChange={(event) => setAmountText(event.target.value)} placeholder="Montant reçu" aria-label="Montant reçu"
              className="w-0 flex-1 bg-transparent text-[22px] font-bold text-[#101318] outline-none placeholder:text-[16px] placeholder:font-semibold placeholder:text-[#9ca3af]" />
            <div className="flex rounded-[10px] bg-[#f0f1f3] p-[3px]">
              {(["HTG", "USD"] as const).map((c) => <button key={c} type="button" disabled={busy} onClick={() => setCurrency(c)} className={cn("rounded-lg px-2.5 py-1.5 text-[13px] font-bold", currency === c ? "bg-[#122B5C] text-white" : "text-[#6b7280]")}>{c}</button>)}
            </div>
          </div>
          <p className="mt-4 px-1 text-[12px] font-semibold text-[#6b7280]">Moyen de paiement</p>
          <div className="mt-1.5 grid grid-cols-3 gap-2" role="radiogroup" aria-label="Moyen de paiement">
            {PAYMENT_METHODS.map((m) => {
              const look = METHOD_LOOK[m] ?? { mark: m.slice(0, 2), tint: "#e5e7eb", ink: "#374151" };
              const on = method === m;
              return <button key={m} type="button" role="radio" aria-checked={on} disabled={busy} onClick={() => setMethod(m)}
                className={cn("relative flex flex-col items-center gap-1.5 rounded-[14px] border-2 bg-white px-1 py-2.5 transition", on ? "border-[#122B5C] shadow-[0_4px_14px_-6px_rgba(18,43,92,0.45)]" : "border-transparent hover:border-[#d1d5db]")}>
                {on && <span className="absolute right-1.5 top-1.5 grid h-4 w-4 place-items-center rounded-full bg-[#122B5C] text-white"><CheckCircle2 size={11} /></span>}
                <span className="grid h-8 w-8 place-items-center rounded-full text-[11px] font-extrabold" style={{ background: look.tint, color: look.ink }}>{look.mark}</span>
                <span className={cn("text-center text-[11.5px] font-bold leading-tight", on ? "text-[#122B5C]" : "text-[#374151]")}>{m === "Virement bancaire" ? "Virement" : m}</span>
              </button>;
            })}
          </div>
          {method !== "Espèces" && <input value={reference} disabled={busy} onChange={(event) => setReference(event.target.value)} placeholder={`Référence ${method}`} aria-label="Référence du paiement"
            className="mt-2 h-11 w-full rounded-[14px] border-0 bg-white px-4 text-[14px] text-[#101318] outline-none focus:ring-2 focus:ring-[#122B5C]/30" />}
          <div className="mt-2 flex flex-wrap justify-center gap-1.5">
            <button type="button" disabled={busy} onClick={() => { setCurrency("HTG"); setAmountText(String(Math.round(due.htg * 100) / 100)); }} className="rounded-full bg-white px-3 py-1.5 text-[12px] font-bold text-[#374151]">Tout · {fmtHtg(due.htg)}</button>
            <button type="button" disabled={busy} onClick={() => { setCurrency("USD"); setAmountText(due.usd.toFixed(2)); }} className="rounded-full bg-white px-3 py-1.5 text-[12px] font-bold text-[#374151]">Tout · {fmtUsd(due.usd)}</button>
          </div>
          <p className={cn("mt-2 text-center text-[13px] font-semibold", !amountOk || tooMuch || leftUsd > 0.01 ? "text-red-600" : "text-emerald-600")}>
            {!amountOk ? "Montant invalide" : tooMuch ? "Le montant dépasse le total dû"
              : leftUsd <= 0.01 ? <span className="inline-flex items-center gap-1"><CheckCircle2 size={15} />Payé en totalité</span>
                : value > 0 ? `Reste ${fmtUsd(leftUsd)} · ${fmtHtg(leftHtg)} → solde du client` : "Rien reçu : tout ira au solde du client"}
          </p>
        </div>}
      </div>

      <div className="shrink-0 px-5 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-3">
        {error && <p role="alert" className="mb-2 rounded-[14px] bg-red-50 px-4 py-2.5 text-[13px] font-semibold text-red-700">{error}</p>}
        <button type="button" onClick={submit} disabled={!canConfirm} className="flex h-[54px] w-full items-center justify-center gap-2 rounded-2xl bg-[#122B5C] text-[16px] font-extrabold text-white shadow-[0_12px_24px_-10px_rgba(18,43,92,0.6)] transition hover:bg-[#0C1F44] disabled:cursor-not-allowed disabled:bg-[#9aa6bf] disabled:shadow-none">
          {busy && <Spinner size={18} />}{showModes && mode === "facturer" ? "Remettre et facturer" : "Confirmer la remise"}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className="mt-1.5 h-11 w-full rounded-2xl text-[14px] font-bold text-[#6b7280] hover:bg-[#e6e8ec] disabled:opacity-50">{cancelLabel}</button>
      </div>
    </div>
  </div>;
}
