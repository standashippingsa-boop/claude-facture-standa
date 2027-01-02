"use client";
import { useState } from "react";
import { AlertTriangle } from "@/components/icons";
import { BusyButton } from "@/components/Loader";
import { MANUAL_SPECIAL_PACKAGE_KINDS, specialPackageInfo, specialPriceOf, type ManualSpecialPackageKind } from "@/lib/special-package";
import { useNoticeToast } from "@/lib/notify";
import type { Pkg } from "@/lib/types";

/**
 * Fenèt administratif pou yon signalement fait par l'équipe STANDA.
 * Li rete volontairement au niveau du colis : yon tarif manuel pa kapab
 * parèt sou yon lòt tracking lè admin an fin make li.
 */
export default function SpecialPackageEditor({
  pkg, busy, onClose, onSave, canPrice = false
}: {
  pkg: Pkg;
  busy: boolean;
  onClose: () => void;
  onSave: (kind: ManualSpecialPackageKind, note: string, price: number | null) => Promise<void>;
  /** Administrateur : le prix se saisit dans la même fenêtre. */
  canPrice?: boolean;
}) {
  const existing = specialPackageInfo(pkg);
  const initialKind = MANUAL_SPECIAL_PACKAGE_KINDS.includes(existing.kind as ManualSpecialPackageKind)
    ? existing.kind as ManualSpecialPackageKind
    : "Autre";
  const manualPrefix = `${initialKind} · `;
  const initialNote = existing.source === "manual" && existing.reason.startsWith(manualPrefix)
    ? existing.reason.slice(manualPrefix.length).trim()
    : existing.source === "manual" ? existing.reason : "";
  const detectedReason = existing.importedReason || (existing.source !== "manual" ? existing.reason : "");
  const isInvoiced = Boolean(pkg.invoice_id);
  const [kind, setKind] = useState<ManualSpecialPackageKind>(initialKind);
  const [note, setNote] = useState(initialNote);
  const savedPrice = specialPriceOf(pkg);
  const [priceText, setPriceText] = useState(savedPrice !== null ? savedPrice.toFixed(2) : "");
  const [formError, setFormError] = useState("");
  useNoticeToast(formError, setFormError, { tone: "error", title: "Colis non enregistré" });

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isInvoiced) return;
    const cleanNote = note.trim();
    if (kind === "Autre" && !cleanNote) {
      setFormError("Précisez ce qui rend ce colis spécial.");
      return;
    }
    const rawPrice = priceText.trim().replace(",", ".");
    const price = canPrice && rawPrice ? Number(rawPrice) : null;
    if (price !== null && price !== savedPrice && (!Number.isFinite(price) || price <= 0)) {
      setFormError("Entrez un prix supérieur à 0 (ou laissez vide).");
      return;
    }
    setFormError("");
    // Prix inchangé : on ne le réécrit pas.
    await onSave(kind, cleanNote, price !== null && price === savedPrice ? null : price);
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <form className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl" onSubmit={submit} onClick={(event) => event.stopPropagation()}>
        <div className="flex items-start gap-3">
          <span className="rounded-xl bg-amber-100 p-2 text-amber-800"><AlertTriangle size={19} /></span>
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-extrabold text-navy">{isInvoiced ? "Détails du colis spécial" : existing.isSpecial ? "Modifier le colis spécial" : "Marquer comme colis spécial"}</h2>
            <p className="mt-0.5 break-all font-mono text-xs font-bold text-slate-600">{pkg.tracking_number}</p>
          </div>
          <button type="button" className="text-sm font-semibold text-slate-500 hover:text-slate-800" onClick={onClose} disabled={busy}>Fermer</button>
        </div>

        <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900">
          {isInvoiced
            ? "Colis déjà facturé : il ne se modifie plus."
            : canPrice ? "Le colis n'est plus tarifé au poids : son prix est celui fixé ici." : "Le colis n'est plus tarifé au poids : un administrateur fixe son prix."}
        </p>

        {detectedReason && (
          <div className="mt-3 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs leading-relaxed text-blue-950">
            <p className="font-bold">Note MCPACK</p>
            <p className="mt-0.5 break-words">{detectedReason}</p>
          </div>
        )}

        <label className="mt-4 block text-sm font-bold text-navy">
          Type de colis
          <select className="input mt-1.5 w-full" value={kind} onChange={(event) => setKind(event.target.value as ManualSpecialPackageKind)} disabled={busy || isInvoiced}>
            {MANUAL_SPECIAL_PACKAGE_KINDS.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>

        <label className="mt-3 block text-sm font-bold text-navy">
          Note {kind === "Autre" && <span className="text-red-600">*</span>}
          <textarea className="input mt-1.5 min-h-24 w-full resize-y" value={note}
            placeholder={kind === "Téléphone" ? "Ex. iPhone 15 Pro, 256 Go" : "Imprimée sur la facture"}
            onChange={(event) => setNote(event.target.value)} disabled={busy || isInvoiced} required={kind === "Autre" && !isInvoiced} />
        </label>

        {canPrice && (
          <label className="mt-3 block text-sm font-bold text-navy">
            Prix du colis (USD) <span className="font-normal text-mute">· facultatif</span>
            <input type="text" inputMode="decimal" className="input mt-1.5 w-full" placeholder="Ex. 120" value={priceText}
              onChange={(event) => setPriceText(event.target.value)} disabled={busy || isInvoiced || pkg.status === "Livré"} aria-label="Prix du colis spécial" />
            <span className="mt-1 block text-[11px] font-normal text-mute">Visible par le client et repris sur la facture. {savedPrice !== null ? "Vide : le prix actuel reste." : "Vide : prix à fixer plus tard."}</span>
          </label>
        )}


        <div className="mt-5 flex gap-3">
          {!isInvoiced && (
            <BusyButton type="submit" className="btn flex-1 !bg-amber-600 hover:!bg-amber-700" busy={busy}
              busyLabel="Enregistrement…">
              Enregistrer
            </BusyButton>
          )}
          <button type="button" className="btn btn-ghost border border-line" onClick={onClose} disabled={busy}>{isInvoiced ? "Fermer" : "Annuler"}</button>
        </div>
      </form>
    </div>
  );
}
