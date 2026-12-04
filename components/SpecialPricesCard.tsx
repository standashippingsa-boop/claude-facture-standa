"use client";
import { useState } from "react";
import { Sparkles } from "@/components/icons";
import { BusyButton } from "@/components/Loader";
import { setSpecialPackagePrice } from "@/lib/db";
import { specialPackageInfo, specialPriceOf } from "@/lib/special-package";
import { notify } from "@/lib/notify";
import { usd } from "@/lib/utils";
import type { Pkg } from "@/lib/types";

/**
 * COLIS SPÉCIAUX DU CLIENT — l'administrateur fixe ici leur prix.
 * Le prix apparaît aussitôt dans l'app du client et à l'agence de retrait ;
 * la facture le reprend d'office. Le poids d'un colis spécial ne compte pas.
 */
export default function SpecialPricesCard({ pkgs, onSaved }: { pkgs: Pkg[]; onSaved: () => void | Promise<void> }) {
  const list = pkgs.filter((p) => !p.invoice_id && p.status !== "Livré" && specialPackageInfo(p).isSpecial);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  if (!list.length) return null;
  const pending = list.filter((p) => specialPriceOf(p) === null).length;

  const save = async (p: Pkg, clear = false) => {
    const raw = String(values[p.id] ?? "").trim().replace(",", ".");
    const price = clear ? null : Number(raw);
    if (!clear && (!raw || !Number.isFinite(price) || (price as number) <= 0)) { notify.error("Entrez un prix supérieur à 0.", { title: "Colis spécial" }); return; }
    setBusyId(p.id);
    try {
      await setSpecialPackagePrice([p.id], price);
      setValues((v) => { const next = { ...v }; delete next[p.id]; return next; });
      await onSaved();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Prix non enregistré.", { title: "Colis spécial" });
    } finally { setBusyId(null); }
  };

  return (
    <section className="card p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Sparkles size={16} className="text-amber-600" />
        <h2 className="text-sm font-bold text-ink">Colis spéciaux · prix</h2>
        <span className={`pill ${pending ? "pill-amber" : "pill-green"}`}>{pending ? `${pending} sans prix` : "Tous tarifés"}</span>
      </div>
      <p className="text-xs text-mute">Le prix fixé ici s&apos;affiche tout de suite chez le client et à l&apos;agence, et la facture le reprend. Le poids de ces colis n&apos;entre pas dans le poids total.</p>
      <div className="divide-y divide-line">
        {list.map((p) => {
          const info = specialPackageInfo(p);
          const current = specialPriceOf(p);
          return (
            <div key={p.id} className="flex flex-wrap items-center gap-2 py-2">
              <div className="min-w-0 flex-1">
                <p className="font-mono text-xs font-bold text-navy">{p.tracking_number}</p>
                <p className="truncate text-[11px] text-mute">{[info.kind, info.reason, p.content].filter(Boolean).join(" · ")} · {Number(p.weight || 0).toFixed(2)} lb · {p.status}</p>
              </div>
              <span className={`text-xs font-bold tabular-nums ${current === null ? "text-amber-700" : "text-emerald-700"}`}>{current === null ? "Prix en attente" : usd(current)}</span>
              <input type="text" inputMode="decimal" className="input !w-24 !py-1.5 !text-xs" placeholder="Prix $"
                aria-label={`Prix du colis ${p.tracking_number}`} value={values[p.id] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [p.id]: e.target.value }))}
                onKeyDown={(e) => { if (e.key === "Enter") void save(p); }} />
              <BusyButton className="btn btn-brand !px-3 !py-1.5 text-xs" onClick={() => save(p)} busy={busyId === p.id} disabled={!String(values[p.id] ?? "").trim()}>
                Enregistrer
              </BusyButton>
              {current !== null && (
                <button type="button" className="text-[11px] text-mute hover:text-red-600" onClick={() => save(p, true)} disabled={busyId === p.id}>Retirer</button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
