"use client";

import { useState, type ReactNode } from "react";
import { AlertCircle, Banknote, CheckCircle2, FileText, Landmark, PackageCheck, Smartphone, Wallet, X } from "@/components/icons";
import Logo from "@/components/Logo";
import { Spinner } from "@/components/Loader";
import { parsePaymentAmount } from "@/lib/invoice-payable";
import { PAYMENT_METHODS, currenciesForMethod, methodAcceptsCurrency } from "@/lib/payment-allocation";
import { cn } from "@/lib/cn";

/* ═══════════════════════════════════════════════════════════════════════════
 * FENÊTRE DE REMISE — modèle « caisse » : en-tête de marque, montant à
 * encaisser, détail façon reçu, paiement avec billets rapides et barre de
 * progression, bouton qui rappelle le montant.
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

/** Moyens de paiement : icône + couleur d'accent sobre (sans logo de marque). */
const METHOD_LOOK: Record<string, { icon: typeof Banknote; accent: string; label: string }> = {
  "Espèces": { icon: Banknote, accent: "#15803d", label: "Espèces" },
  "MonCash": { icon: Smartphone, accent: "#c81e1e", label: "MonCash" },
  "NatCash": { icon: Smartphone, accent: "#d9480f", label: "NatCash" },
  "Zelle": { icon: Wallet, accent: "#6d28d9", label: "Zelle" },
  "Virement bancaire": { icon: Landmark, accent: "#122B5C", label: "Virement" },
};
/** Billets courants : un toucher ajoute le billet au montant reçu. */
const NOTES: Record<"USD" | "HTG", number[]> = { HTG: [250, 500, 1000, 5000], USD: [5, 10, 20, 100] };
const NAVY = "#0B2350";
const ORANGE = "#E85E19";
const fmtUsd = (value: number) => "$" + Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtHtg = (value: number) => new Intl.NumberFormat("fr-CA", { maximumFractionDigits: 2 }).format(Number(value || 0)) + " HTG";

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
  const paidShare = due.usd > 0.009 ? Math.min(1, Math.max(0, 1 - leftUsd / due.usd)) : 1;
  const fullyPaid = due.usd <= 0.009 || leftUsd <= 0.01;
  const addNote = (note: number) => { const next = Math.round((value + note) * 100) / 100; setAmountText(String(next)); };
  const fmtIn = (n: number) => currency === "USD" ? fmtUsd(n) : fmtHtg(n);
  /** Zelle = USD seulement ; MonCash / NatCash = HTG seulement : la devise suit le moyen choisi. */
  const pickMethod = (m: string) => {
    setMethod(m);
    if (!methodAcceptsCurrency(m, currency)) { setCurrency(currenciesForMethod(m)[0]); setAmountText(""); }
  };
  const single = currenciesForMethod(method).length === 1;

  const line = (label: ReactNode, val: ReactNode, tone = "") => <div className="flex items-baseline gap-2 py-2 text-[13.5px]">
    <span className="shrink-0 text-slate-600">{label}</span>
    <span aria-hidden className="mb-1 min-w-4 flex-1 border-b border-dotted border-slate-300" />
    <span className={cn("shrink-0 text-right font-semibold tabular-nums text-slate-900", tone)}>{val}</span>
  </div>;
  const both = (a: Amount) => <>{fmtUsd(a.usd)} <span className="font-normal text-slate-500">· {fmtHtg(a.htg)}</span></>;

  const statusTone = !amountOk || tooMuch ? "text-red-600" : fullyPaid ? "text-emerald-700" : value > 0 ? "text-amber-700" : "text-slate-600";
  const statusText = !amountOk ? "Montant invalide" : tooMuch ? "Le montant dépasse le total dû"
    : fullyPaid ? "Payé en totalité" : value > 0 ? `Reste ${fmtUsd(leftUsd)} · ${fmtHtg(leftHtg)} → solde du client` : "Rien reçu : tout ira au solde du client";

  return <div role="dialog" aria-modal="true" aria-labelledby="deliver-sheet-title" className="fixed inset-0 z-[150] flex items-end justify-center bg-[rgba(8,15,35,0.6)] backdrop-blur-[2px] sm:items-center sm:p-4" onClick={() => { if (!busy) onCancel(); }}>
    <div onClick={(event) => event.stopPropagation()} className="sd-pop flex max-h-[96dvh] w-full max-w-[460px] flex-col overflow-hidden rounded-t-[22px] bg-[#F5F6F8] text-slate-900 shadow-[0_30px_80px_rgba(2,6,23,0.45)] sm:rounded-[22px] md:max-w-[860px]">

      {/* ===== En-tête de marque ===== */}
      <div className="relative shrink-0 overflow-hidden px-5 pb-5 pt-4 text-white" style={{ background: `linear-gradient(135deg, ${NAVY} 0%, #12336F 100%)` }}>
        <span aria-hidden className="absolute inset-x-0 bottom-0 h-[3px]" style={{ background: ORANGE }} />
        <div className="flex items-center gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-white p-0.5"><Logo size={32} rounded="rounded-md" /></span>
          <div className="min-w-0 flex-1">
            <p id="deliver-sheet-title" className="text-[15px] font-extrabold leading-tight">{title}</p>
            <p className="text-[11.5px] font-medium uppercase tracking-[0.12em] text-white/60">Encaissement</p>
          </div>
          <button type="button" onClick={onCancel} disabled={busy} aria-label="Fermer" className="grid h-9 w-9 place-items-center rounded-full bg-white/10 text-white transition hover:bg-white/20 disabled:opacity-40"><X size={17} /></button>
        </div>
        <div className="mt-4 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
          <div className="min-w-0">
            <p className="truncate text-[16px] font-bold">{customerName || "Client"}</p>
            <p className="mt-1 flex items-center gap-2 text-[12.5px] text-white/70">
              <span className="rounded-md bg-white/12 px-1.5 py-0.5 font-mono text-[12px] font-semibold text-white ring-1 ring-white/20">{customerCode}</span>
              <span className="inline-flex items-center gap-1"><PackageCheck size={14} />{summary.count} colis</span>
            </p>
          </div>
          <div className="sm:text-right">
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-white/60">À encaisser</p>
            <p className="text-[34px] font-extrabold leading-none tracking-[-0.02em] tabular-nums">{fmtUsd(due.usd)}</p>
            <p className="mt-1 text-[13px] font-semibold tabular-nums text-white/80">{fmtHtg(due.htg)}{rate > 0 && <span className="font-normal text-white/50"> · 1 USD = {rate.toFixed(2)} HTG</span>}</p>
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="grid gap-4 p-4 md:grid-cols-2 md:gap-5 md:p-5">

          {/* ===== Colonne 1 : type de remise + détail ===== */}
          <div className="space-y-4">
            {showModes && <section>
              <p className="mb-2 text-[11.5px] font-bold uppercase tracking-[0.1em] text-slate-500">Type de remise</p>
              <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Type de remise">
                {(["livrer", "facturer"] as const).map((id) => {
                  const on = mode === id;
                  const Icon = id === "livrer" ? PackageCheck : FileText;
                  return <button key={id} type="button" role="radio" aria-checked={on} disabled={busy} onClick={() => setMode(id)}
                    className={cn("flex items-start gap-2.5 rounded-xl border bg-white p-3 text-left transition", on ? "border-[#0B2350] ring-1 ring-[#0B2350]" : "border-slate-200 hover:border-slate-300")}>
                    <span className={cn("grid h-8 w-8 shrink-0 place-items-center rounded-lg", on ? "bg-[#0B2350] text-white" : "bg-slate-100 text-slate-600")}><Icon size={16} /></span>
                    <span className="min-w-0">
                      <span className="block text-[14px] font-bold">{id === "livrer" ? "Livrer" : "Facturer"}</span>
                      <span className="block text-[11.5px] leading-snug text-slate-500">{id === "livrer" ? "Facture enregistrée en arrière-plan" : "La facture PDF s'ouvre pour le client"}</span>
                    </span>
                  </button>;
                })}
              </div>
            </section>}

            <section className="rounded-xl border border-slate-200 bg-white">
              <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
                <p className="text-[11.5px] font-bold uppercase tracking-[0.1em] text-slate-500">Détail</p>
                <p className="text-[11.5px] font-semibold text-slate-400">{summary.count} colis</p>
              </div>
              <div className="px-4 py-1">
                {summary.normal.count > 0 && line(`Colis normaux (${summary.normal.count})`, both(summary.normal))}
                {summary.special.count > 0 && line(`Colis spéciaux (${summary.special.count})`, both(summary.special))}
                {summary.invoiced.count > 0 && line(`Déjà facturé (${summary.invoiced.count})`, summary.invoiced.usd > 0.009 ? both(summary.invoiced) : <span className="text-emerald-700">payé</span>)}
                {line("Solde antérieur", fmtUsd(priorBalanceUsd), priorBalanceUsd > 0.01 ? "text-red-600" : "text-emerald-700")}
              </div>
              <div className="flex items-baseline justify-between rounded-b-xl border-t border-slate-200 bg-slate-50 px-4 py-2.5">
                <span className="text-[13px] font-bold text-slate-700">Total à encaisser</span>
                <span className="text-right text-[15px] font-extrabold tabular-nums" style={{ color: NAVY }}>{fmtUsd(due.usd)} <span className="text-[12px] font-semibold text-slate-500">· {fmtHtg(due.htg)}</span></span>
              </div>
            </section>
            {note && <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-[12.5px] text-emerald-900">{note}</div>}
          </div>

          {/* ===== Colonne 2 : paiement ===== */}
          {due.usd > 0.009 ? <section className="space-y-3">
            <div>
              <div className="mb-2 flex items-center justify-between">
                <p className="text-[11.5px] font-bold uppercase tracking-[0.1em] text-slate-500">Montant reçu</p>
                <div className="flex rounded-lg border border-slate-200 bg-white p-0.5" role="radiogroup" aria-label="Devise">
                  {(["HTG", "USD"] as const).map((c) => <button key={c} type="button" role="radio" aria-checked={currency === c} disabled={busy || !methodAcceptsCurrency(method, c)} onClick={() => setCurrency(c)}
                    className={cn("rounded-md px-3 py-1 text-[12.5px] font-bold transition disabled:cursor-not-allowed disabled:opacity-35", currency === c ? "text-white" : "text-slate-500 hover:text-slate-800")} style={currency === c ? { background: NAVY } : undefined}>{c}</button>)}
                </div>
              </div>
              <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 focus-within:border-[#0B2350] focus-within:ring-2 focus-within:ring-[#0B2350]/15">
                <span className="text-[15px] font-bold text-slate-400">{currency === "USD" ? "$" : "G"}</span>
                <input inputMode="decimal" value={amountText} disabled={busy} onChange={(event) => setAmountText(event.target.value)} placeholder="0" aria-label="Montant reçu"
                  className="w-0 flex-1 bg-transparent text-[26px] font-extrabold tabular-nums text-slate-900 outline-none placeholder:text-slate-300" />
                {amountText && <button type="button" disabled={busy} onClick={() => setAmountText("")} className="rounded-md px-2 py-1 text-[12px] font-bold text-slate-500 hover:bg-slate-100">Effacer</button>}
              </label>
              <div className="mt-2 grid grid-cols-4 gap-1.5">
                {NOTES[currency].map((n) => <button key={n} type="button" disabled={busy} onClick={() => addNote(n)}
                  className="h-9 rounded-lg border border-slate-200 bg-white text-[12.5px] font-bold tabular-nums text-slate-700 transition hover:border-slate-300 hover:bg-slate-50 active:scale-[0.97]">+{currency === "USD" ? "$" + n : n.toLocaleString("fr-CA")}</button>)}
              </div>
              <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                <button type="button" disabled={busy || !methodAcceptsCurrency(method, "HTG")} onClick={() => { setCurrency("HTG"); setAmountText(String(Math.round(due.htg * 100) / 100)); }} className="h-9 rounded-lg text-[12.5px] font-bold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35" style={{ background: NAVY }}>Tout · {fmtHtg(due.htg)}</button>
                <button type="button" disabled={busy || !methodAcceptsCurrency(method, "USD")} onClick={() => { setCurrency("USD"); setAmountText(due.usd.toFixed(2)); }} className="h-9 rounded-lg border text-[12.5px] font-bold transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-35" style={{ borderColor: NAVY, color: NAVY }}>Tout · {fmtUsd(due.usd)}</button>
              </div>
            </div>

            <div>
              <p className="mb-2 text-[11.5px] font-bold uppercase tracking-[0.1em] text-slate-500">Moyen de paiement</p>
              <div className="grid grid-cols-2 gap-1.5 min-[400px]:grid-cols-3" role="radiogroup" aria-label="Moyen de paiement">
                {PAYMENT_METHODS.map((m) => {
                  const look = METHOD_LOOK[m] ?? { icon: Wallet, accent: "#374151", label: m };
                  const Icon = look.icon;
                  const on = method === m;
                  return <button key={m} type="button" role="radio" aria-checked={on} disabled={busy} onClick={() => pickMethod(m)}
                    className={cn("flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition", on ? "bg-white" : "border-slate-200 bg-white hover:border-slate-300")}
                    style={on ? { borderColor: look.accent, boxShadow: `inset 3px 0 0 ${look.accent}, 0 0 0 1px ${look.accent}` } : undefined}>
                    <Icon size={16} style={{ color: look.accent }} />
                    <span className={cn("truncate text-[12.5px] font-bold", on ? "text-slate-900" : "text-slate-600")}>{look.label}</span>
                  </button>;
                })}
              </div>
              {single && <p className="mt-1.5 text-[11.5px] font-semibold text-slate-500">{method} : paiement en {method === "Zelle" ? "dollars (USD)" : "gourdes (HTG)"} seulement.</p>}
              {method !== "Espèces" && <input value={reference} disabled={busy} onChange={(event) => setReference(event.target.value)} placeholder={`Référence ${method} (n° de transaction)`} aria-label="Référence du paiement"
                className="mt-2 h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-[13.5px] text-slate-900 outline-none focus:border-[#0B2350] focus:ring-2 focus:ring-[#0B2350]/15" />}
            </div>

            {/* Suivi en direct : part payée + reste qui ira au solde. */}
            <div className="rounded-xl border border-slate-200 bg-white p-3">
              <div className="flex items-center justify-between text-[12.5px]">
                <span className="font-semibold text-slate-500">Reçu</span>
                <span className="font-extrabold tabular-nums text-slate-900">{fmtIn(value)}</span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-100" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(paidShare * 100)}>
                <div className="h-full rounded-full transition-[width] duration-500 ease-out" style={{ width: `${paidShare * 100}%`, background: tooMuch || !amountOk ? "#dc2626" : fullyPaid ? "#15803d" : ORANGE }} />
              </div>
              <p className={cn("mt-2 flex items-center gap-1.5 text-[12.5px] font-semibold", statusTone)}>
                {!amountOk || tooMuch ? <AlertCircle size={14} /> : fullyPaid ? <CheckCircle2 size={14} /> : null}{statusText}
              </p>
            </div>
          </section> : <section className="grid place-items-center rounded-xl border border-emerald-200 bg-emerald-50 p-6 text-center text-emerald-800">
            <CheckCircle2 size={28} />
            <p className="mt-2 text-[14px] font-bold">Rien à encaisser</p>
            <p className="text-[12.5px]">Ces colis sont déjà payés.</p>
          </section>}
        </div>
      </div>

      {/* ===== Pied fixe : action principale ===== */}
      <div className="shrink-0 border-t border-slate-200 bg-white px-4 pb-[calc(0.85rem+env(safe-area-inset-bottom))] pt-3 md:px-5">
        {error && <p role="alert" className="mb-2 flex items-center gap-2 rounded-lg bg-red-50 px-3 py-2 text-[13px] font-semibold text-red-700"><AlertCircle size={15} />{error}</p>}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
          <button type="button" onClick={onCancel} disabled={busy} className="h-12 rounded-xl px-5 text-[14px] font-bold text-slate-600 transition hover:bg-slate-100 disabled:opacity-50">{cancelLabel}</button>
          <button type="button" onClick={submit} disabled={!canConfirm} className="flex h-12 flex-1 items-center justify-center gap-2 rounded-xl text-[15px] font-extrabold text-white shadow-[0_10px_22px_-10px_rgba(11,35,80,0.7)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50 disabled:shadow-none" style={{ background: NAVY }}>
            {busy ? <Spinner size={18} /> : <CheckCircle2 size={18} />}
            {showModes && mode === "facturer" ? "Remettre et facturer" : "Confirmer la remise"}
            {value > 0 && amountOk && !tooMuch && <span className="rounded-md bg-white/15 px-2 py-0.5 text-[13px] font-bold tabular-nums">{fmtIn(value)}</span>}
          </button>
        </div>
      </div>
    </div>
  </div>;
}
