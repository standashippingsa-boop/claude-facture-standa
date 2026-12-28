"use client";
import { useState } from "react";
import { AlertTriangle } from "@/components/icons";
import { BusyButton } from "@/components/Loader";
import { setSpecialPackagePrice } from "@/lib/db";
import { specialPackageInfo, specialPriceOf, withSpecialPrice } from "@/lib/special-package";
import { notify } from "@/lib/notify";
import { usd } from "@/lib/utils";
import type { Pkg } from "@/lib/types";

/** Un colis spécial dont le prix peut encore changer (ni facturé, ni remis). */
export const specialPriceEditable = (p: Pick<Pkg, "invoice_id" | "status">) => !p.invoice_id && p.status !== "Livré";

/** Colis après enregistrement du prix (même calcul que setSpecialPackagePrice) — pour mettre l'écran à jour sans tout recharger. */
export function withSavedSpecialPrice<T extends Pkg>(p: T, price: number | null, rate?: number): T {
  const priceUsd = price === null ? 0 : Math.round(price * 100) / 100;
  return {
    ...p, mcpack_data: withSpecialPrice(p.mcpack_data as Record<string, string> | null, price), price_usd: priceUsd,
    ...(rate ? { price_htg: Math.round(priceUsd * rate * 100) / 100 } : {}),
  };
}

/**
 * Badge « * Spécial » cliquable : montre le prix (ou « prix ? ») et ouvre la
 * fenêtre de prix. Sans `onOpen` (pas administrateur), simple badge.
 */
export function SpecialBadge({ pkg, onOpen, className = "" }: { pkg: Pkg; onOpen?: (pkg: Pkg) => void; className?: string }) {
  const info = specialPackageInfo(pkg);
  if (!info.isSpecial) return null;
  const price = specialPriceOf(pkg);
  const label = <>* Spécial{price !== null ? ` · ${usd(price)}` : specialPriceEditable(pkg) ? " · prix ?" : ""}</>;
  const tone = price === null && specialPriceEditable(pkg) ? "bg-amber-200 text-amber-900 ring-1 ring-amber-400" : "bg-amber-100 text-amber-800";
  const base = `shrink-0 w-fit rounded-full px-1.5 py-0.5 font-sans text-[9px] font-bold ${tone} ${className}`;
  if (!onOpen) return <span className={base} title={`Raison : ${info.reason}`}>{label}</span>;
  return (
    <button type="button" className={`${base} hover:bg-amber-300 focus:outline-none focus:ring-2 focus:ring-amber-500`}
      title={specialPriceEditable(pkg) ? "Cliquer pour enregistrer le prix de ce colis spécial" : `Raison : ${info.reason}`}
      onClick={(event) => { event.stopPropagation(); onOpen(pkg); }}>
      {label}
    </button>
  );
}

/**
 * PRIX D'UN COLIS SPÉCIAL — même enregistrement que la carte « Colis spéciaux ·
 * prix » de la fiche client (setSpecialPackagePrice) : le client le voit tout
 * de suite, l'agence peut remettre le colis, la facture le reprend.
 * Un colis déjà facturé ou remis s'affiche en lecture seule.
 */
export default function SpecialPriceDialog({ pkg, onClose, onSaved }: {
  pkg: Pkg; onClose: () => void; onSaved: (pkg: Pkg, price: number | null) => void | Promise<void>;
}) {
  const info = specialPackageInfo(pkg);
  const current = specialPriceOf(pkg);
  const editable = specialPriceEditable(pkg);
  const [value, setValue] = useState(current !== null ? current.toFixed(2) : "");
  const [busy, setBusy] = useState(false);

  const save = async (clear = false) => {
    const raw = value.trim().replace(",", ".");
    const price = clear ? null : Number(raw);
    if (!clear && (!raw || !Number.isFinite(price) || (price as number) <= 0)) { notify.error("Entrez un prix supérieur à 0.", { title: "Colis spécial" }); return; }
    setBusy(true);
    try {
      const n = await setSpecialPackagePrice([pkg.id], price);
      if (!n) throw new Error("Ce colis ne peut plus changer de prix (déjà facturé ou remis).");
      notify.success(clear ? "Prix retiré." : `Prix enregistré : ${usd(price as number)}`, { title: pkg.tracking_number, small: true });
      await onSaved(pkg, price);
      onClose();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Prix non enregistré.", { title: "Colis spécial" });
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-[160] flex items-center justify-center bg-black/40 p-4" onClick={(event) => { event.stopPropagation(); if (!busy) onClose(); }}>
      <form className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl" onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => { event.preventDefault(); if (editable) void save(); }}>
        <div className="flex items-start gap-3">
          <span className="rounded-xl bg-amber-100 p-2 text-amber-800"><AlertTriangle size={19} /></span>
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-extrabold text-navy">Prix du colis spécial</h2>
            <p className="mt-0.5 break-all font-mono text-xs font-bold text-slate-600">{pkg.tracking_number}</p>
            <p className="mt-0.5 truncate text-[11px] text-mute">{[pkg.customer_code, info.kind, info.reason].filter(Boolean).join(" · ")} · {Number(pkg.weight || 0).toFixed(2)} lb</p>
          </div>
          <button type="button" className="text-sm font-semibold text-slate-500 hover:text-slate-800" onClick={onClose} disabled={busy}>Fermer</button>
        </div>

        <p className="mt-4 flex items-baseline justify-between rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm">
          <span className="text-amber-900">Prix actuel</span>
          <b className={current === null ? "text-amber-700" : "text-emerald-700"}>{current === null ? "En attente" : usd(current)}</b>
        </p>

        {editable ? <>
          <label className="mt-4 block text-sm font-bold text-navy">
            Prix (USD)
            <input type="text" inputMode="decimal" autoFocus className="input mt-1.5 w-full text-lg font-bold" placeholder="Ex. 120"
              value={value} onChange={(event) => setValue(event.target.value)} disabled={busy} aria-label={`Prix du colis ${pkg.tracking_number}`} />
          </label>
          <p className="mt-1.5 text-[11px] text-mute">Le poids ne compte pas : ce prix est celui que le client voit et que la facture reprend.</p>
          <div className="mt-5 flex flex-wrap gap-2">
            <BusyButton type="submit" className="btn btn-brand flex-1" busy={busy} disabled={!value.trim()}>Enregistrer le prix</BusyButton>
            {current !== null && <button type="button" className="btn btn-ghost border border-line text-red-700" disabled={busy} onClick={() => void save(true)}>Retirer</button>}
          </div>
        </> : <p className="mt-4 text-xs text-slate-600">Ce colis est déjà {pkg.status === "Livré" ? "remis" : "facturé"} : son prix ne peut plus changer.</p>}
      </form>
    </div>
  );
}
