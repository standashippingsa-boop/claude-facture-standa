"use client";

import { useEffect, useState, type ReactNode } from "react";
import { supabase } from "@/lib/supabase";
import { hasSignificantInvoiceBalance, invoiceRemainingAmounts } from "@/lib/invoice-payable";
import { PAYMENT_INVOICE_COLUMNS, type PaymentInvoice } from "@/lib/payment-allocation";
import { openSecureDocument } from "@/lib/secure-document";
import type { Pkg } from "@/lib/types";
import { specialPackageInfo, specialPriceOf } from "@/lib/special-package";
import SpecialPriceDialog, { withSavedSpecialPrice } from "@/components/SpecialPriceDialog";
import DeliverSheet, { summarizeDelivery, type DeliverLine, type DeliverMode, type DeliverSummary } from "@/components/DeliverSheet";
import Loader from "@/components/Loader";
import { DUPLICATE_CANCELLED_REMISE, sendWithDuplicateGuard } from "@/lib/duplicate-payment";

export type AdminDeliverResult = {
  mode: DeliverMode; delivered: number; package_ids: string[];
  invoice: { id: string; invoice_number: string } | null; balance_usd: number; balance_htg: number;
};

/**
 * Remise par l'administration avec la même fenêtre que le point de retrait.
 * Lit les factures concernées (session staff), puis la remise passe par
 * /api/admin-counter-deliver (facture automatique, paiement, solde).
 */
export default function AdminDeliverSheet({ customerCode, customerName, pkgs: initialPkgs, onClose, onDone, onPriceSaved, showModes = true, title, cancelLabel, note }: {
  customerCode: string; customerName: string; pkgs: Pkg[]; onClose: () => void; onDone: (result: AdminDeliverResult) => void;
  /** Un prix de colis spécial a été fixé dans la fenêtre : la liste d'origine doit se recharger (même si la remise est annulée). */
  onPriceSaved?: () => void;
  showModes?: boolean; title?: string; cancelLabel?: string; note?: ReactNode;
}) {
  // Copie locale : un prix de colis spécial saisi ici met le total à jour tout de suite.
  const [pkgs, setPkgs] = useState<Pkg[]>(initialPkgs);
  const [priceFor, setPriceFor] = useState<Pkg | null>(null);
  const pendingSpecial = pkgs.filter((p) => !p.invoice_id && specialPackageInfo(p).isSpecial && specialPriceOf(p) === null);
  const [summary, setSummary] = useState<DeliverSummary | null>(null);
  const [prior, setPrior] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    (async () => {
      const { data } = await supabase.from("invoices").select(PAYMENT_INVOICE_COLUMNS).eq("customer_code", customerCode).eq("has_pdf", true);
      const invoices = (data ?? []) as PaymentInvoice[];
      const left = (invoice: PaymentInvoice) => { const r = invoiceRemainingAmounts(invoice); return { usd: r.remainingUsd, htg: r.remainingHtg }; };
      const next = summarizeDelivery(pkgs.map((p) => ({
        invoice_id: p.invoice_id, is_special: specialPackageInfo(p).isSpecial,
        usd: Number(p.price_usd || 0) + Number(p.tax_usd || 0), htg: Number(p.price_htg || 0) + Number(p.tax_htg || 0),
      })), (id) => { const invoice = invoices.find((row) => row.id === id); return invoice ? left(invoice) : null; });
      const selectedIds = new Set(pkgs.map((p) => String(p.invoice_id ?? "")).filter(Boolean));
      const owed = invoices.filter((invoice) => !selectedIds.has(invoice.id) && hasSignificantInvoiceBalance(invoice))
        .reduce((total, invoice) => total + left(invoice).usd, 0);
      if (!alive) return;
      setSummary(next); setPrior(owed);
    })().catch(() => { if (alive) setError("Lecture des factures impossible. Réessayez."); });
    return () => { alive = false; };
  }, [customerCode, pkgs]);

  const confirm = async (mode: DeliverMode, lines: DeliverLine[]) => {
    setBusy(true); setError("");
    try {
      const { data } = await supabase.auth.getSession();
      const { response, result } = await sendWithDuplicateGuard((allowDuplicate) => fetch("/api/admin-counter-deliver", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session?.access_token ?? ""}` },
        body: JSON.stringify({ mode, package_ids: pkgs.map((p) => p.id), allow_duplicate: allowDuplicate, lines: lines.map((l) => ({ amount: l.amount, currency: l.currency, payment_method: l.method, payment_reference: l.reference })) }),
      }), "Réponse du serveur illisible. Vérifiez les colis avant de réessayer.", DUPLICATE_CANCELLED_REMISE);
      if (!response.ok || !result.ok) throw new Error(result.reason || "Remise impossible.");
      if (mode === "facturer" && result.invoice?.id) openSecureDocument("invoice", result.invoice.id).catch(() => undefined);
      onDone(result as AdminDeliverResult);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Remise impossible.");
    } finally { setBusy(false); }
  };

  if (!summary) return <div className="fixed inset-0 z-[150] grid place-items-center bg-[rgba(10,14,25,0.55)]">
    {error ? <div className="rounded-2xl bg-white p-5 text-sm font-semibold text-red-700">{error} <button type="button" className="ml-2 underline" onClick={onClose}>Fermer</button></div> : <Loader inline size={56} />}
  </div>;
  // Colis spécial encore sans prix : la remise serait refusée. On fixe le prix ici, sans quitter la fenêtre.
  if (pendingSpecial.length) return <div className="fixed inset-0 z-[150] flex items-center justify-center bg-[rgba(10,14,25,0.55)] p-4" onClick={onClose}>
    <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl" onClick={(event) => event.stopPropagation()}>
      <p className="text-base font-extrabold text-navy">Colis spécial sans prix</p>
      <p className="mt-1 text-[13px] text-slate-600">Fixez le prix avant la remise : le total à encaisser le reprendra.</p>
      <div className="mt-3 divide-y divide-line rounded-xl border border-amber-200 bg-amber-50/40">
        {pendingSpecial.map((p) => <div key={p.id} className="flex items-center gap-2 px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="font-mono text-xs font-bold text-navy">{p.tracking_number}</p>
            <p className="truncate text-[11px] text-mute">{[specialPackageInfo(p).kind, specialPackageInfo(p).reason, p.content].filter(Boolean).join(" · ")}</p>
          </div>
          <button type="button" className="btn btn-brand !px-3 !py-1.5 text-xs" onClick={() => setPriceFor(p)}>Fixer le prix</button>
        </div>)}
      </div>
      <div className="mt-4 flex justify-end"><button type="button" className="btn btn-ghost border border-line" onClick={onClose}>Annuler</button></div>
    </div>
    {priceFor && <SpecialPriceDialog pkg={priceFor} onClose={() => setPriceFor(null)}
      onSaved={async (saved, price) => {
        onPriceSaved?.();
        // Relire le colis : le prix en gourdes (taux du jour) vient de la base.
        const fresh = await supabase.from("packages").select("*").eq("id", saved.id).maybeSingle();
        setSummary(null);
        setPkgs((rows) => rows.map((row) => row.id !== saved.id ? row
          : fresh.data ? { ...row, ...(fresh.data as Partial<Pkg>), price_usd: Number(fresh.data.price_usd || 0), price_htg: Number(fresh.data.price_htg || 0), tax_usd: Number(fresh.data.tax_usd || 0), tax_htg: Number(fresh.data.tax_htg || 0) }
          : withSavedSpecialPrice(row, price)));
      }} />}
  </div>;
  return <DeliverSheet customerName={customerName} customerCode={customerCode} summary={summary} priorBalanceUsd={prior} busy={busy} error={error}
    onCancel={onClose} onConfirm={(mode, lines) => void confirm(mode, lines)} showModes={showModes} title={title} cancelLabel={cancelLabel} note={note} />;
}
