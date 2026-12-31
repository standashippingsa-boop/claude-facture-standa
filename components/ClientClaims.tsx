"use client";
/* eslint-disable @next/next/no-img-element */
import { useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, Clipboard, Plus } from "@/components/icons";
import { Spinner } from "@/components/Loader";
import { CARRIERS, carrierName, claimIsOpen, claimStatusText, createClaim, type Claim } from "@/lib/claims";
import { notify } from "@/lib/notify";
import { safeMessage } from "@/lib/safeerror";
import { dateFr } from "@/lib/utils";

const PILL: Record<string, string> = { "En attente": "pill-amber", "Créée": "pill-blue", "Résolue": "pill-green", "Refusée": "pill-red" };

/**
 * RÉCLAMATIONS — espace client.
 * Même enchaînement qu'une demande de retrait : le client remplit, envoie, voit le petit avis
 * « Réclamation envoyée », puis suit le statut dans la liste (et dans ses notifications).
 */
export default function ClientClaims({ customerCode, claims, onSent }: {
  customerCode: string; claims: Claim[]; onSent: () => Promise<void>;
}) {
  const [formOpen, setFormOpen] = useState(claims.length === 0);
  const [tracking, setTracking] = useState("");
  const [description, setDescription] = useState("");
  const [carrier, setCarrier] = useState("");
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const trackingOk = tracking.trim().length >= 4;
  const descriptionOk = description.trim().length >= 3;

  const paste = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) setTracking(text.replace(/\s+/g, "").slice(0, 80));
      else notify.error("Le presse-papiers est vide. Copiez d'abord le numéro de suivi.");
    } catch {
      notify.error("Collez le numéro dans la case (appui long, puis « Coller »).");
    }
  };

  const send = async () => {
    if (!trackingOk || !descriptionOk || busy) return;
    setBusy(true);
    try {
      await createClaim({ customer_code: customerCode, tracking_number: tracking, product_description: description, carrier });
      // La réclamation est enregistrée : un échec du rechargement de la liste ne doit
      // pas faire croire qu'elle n'est pas partie.
      await onSent().catch(() => undefined);
      setTracking(""); setDescription(""); setCarrier(""); setFormOpen(false);
      notify.success("Notre équipe a été prévenue et examine votre réclamation.", { title: "Réclamation envoyée" });
    } catch (error) {
      notify.error(safeMessage(error), { title: "Réclamation non envoyée" });
    } finally {
      setBusy(false);
    }
  };

  const label = "block text-[12px] font-bold uppercase tracking-wide text-mute";
  return (
    <div className="space-y-4 tab:max-w-2xl">
      {formOpen ? (
        <section className="card p-5" aria-labelledby="claim-form-title">
          <div className="flex items-start gap-3">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-amber-50 text-amber-700"><AlertTriangle size={19} /></span>
            <div className="min-w-0">
              <h2 id="claim-form-title" className="text-[16px] font-bold text-ink">Nouvelle réclamation</h2>
              <p className="mt-0.5 text-[13px] leading-snug text-mute">Un colis perdu, abîmé ou qui n&apos;arrive pas ? Donnez-nous son numéro de suivi.</p>
            </div>
          </div>

          <label className="mt-5 block">
            <span className={label}>Numéro de suivi</span>
            <div className="mt-1.5 flex gap-2">
              <input className="input font-semibold tracking-wide placeholder:font-normal placeholder:tracking-normal" value={tracking} onChange={(event) => setTracking(event.target.value.toUpperCase().slice(0, 80))}
                placeholder="Ex. TBA123456789000" autoCapitalize="characters" autoComplete="off" spellCheck={false} inputMode="text" />
              <button type="button" onClick={paste} className="btn btn-ghost shrink-0 !px-3"><Clipboard size={16} /> Coller</button>
            </div>
          </label>

          <label className="mt-4 block">
            <span className={label}>Description du produit</span>
            <textarea className="input mt-1.5 min-h-[96px] resize-y leading-relaxed" value={description} maxLength={600}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="Ex. Paire de chaussures Nike noires, taille 42, commandée sur Amazon" />
            <span className="mt-1 block text-right text-[11px] text-mute">{description.length} / 600</span>
          </label>

          <fieldset className="mt-2">
            <legend className={label}>Transporteur qui a livré le colis <span className="font-semibold normal-case tracking-normal">(facultatif)</span></legend>
            <div role="radiogroup" className="mt-2 grid grid-cols-3 gap-2 min-[400px]:grid-cols-4 sm:grid-cols-5">
              {CARRIERS.map((item) => {
                const on = carrier === item.key;
                return (
                  <button key={item.key} type="button" role="radio" aria-checked={on} onClick={() => setCarrier(on ? "" : item.key)}
                    className={`flex h-[68px] flex-col items-center justify-center gap-1 rounded-xl border bg-white px-1.5 text-[11.5px] font-semibold transition ${on ? "border-navy ring-2 ring-navy/20 text-navy" : "border-line text-slate-600 hover:border-slate-300"}`}>
                    {item.logo
                      ? <img src={item.logo} alt="" className="h-7 w-auto max-w-[64px] object-contain" />
                      : <span className="grid h-7 place-items-center text-[18px] leading-none text-slate-400">…</span>}
                    <span className="truncate">{item.name}</span>
                  </button>
                );
              })}
            </div>
          </fieldset>

          <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
            {claims.length > 0 && <button type="button" onClick={() => setFormOpen(false)} className="btn btn-ghost">Annuler</button>}
            <button type="button" onClick={send} disabled={!trackingOk || !descriptionOk || busy} className="btn min-w-[200px]">
              {busy ? <Spinner size={16} /> : null}{busy ? "Envoi…" : "Envoyer la réclamation"}
            </button>
          </div>
        </section>
      ) : (
        <button type="button" onClick={() => setFormOpen(true)} className="client-help-link">
          <span><Plus size={19} /> Nouvelle réclamation</span><ChevronRight size={17} />
        </button>
      )}

      {claims.length > 0 && (
        <section className="space-y-2">
          <h2 className="h-sec">Vos réclamations</h2>
          {claims.map((claim) => {
            const open = openId === claim.id;
            const logo = CARRIERS.find((item) => item.key === claim.carrier)?.logo;
            return (
              <div key={claim.id} className="card overflow-hidden">
                <button type="button" className="flex w-full items-center justify-between gap-3 p-4 text-left" onClick={() => setOpenId(open ? null : claim.id)} aria-expanded={open}>
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-bold tracking-wide text-ink">{claim.tracking_number}</p>
                    <p className="mt-0.5 truncate text-xs text-mute">{dateFr(claim.created_at)}{claim.carrier ? ` · ${carrierName(claim.carrier)}` : ""}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className={`pill ${PILL[claim.status] ?? "pill-amber"}`}><span className="pill-dot" /> {claim.status}</span>
                    <ChevronDown size={15} className={`text-slate-400 transition-transform ${open ? "rotate-180" : ""}`} />
                  </div>
                </button>
                {open && (
                  <div className="space-y-2.5 border-t border-line px-4 py-3 text-[13px]">
                    <p className="text-ink">{claimStatusText(claim)}</p>
                    {claim.staff_note && <p className="rounded-xl bg-navy/5 px-3 py-2 text-ink"><b>Message de l’équipe :</b> {claim.staff_note}</p>}
                    <div className="flex items-start gap-3">
                      {logo && <img src={logo} alt={carrierName(claim.carrier)} className="mt-0.5 h-6 w-auto max-w-[56px] shrink-0 object-contain" />}
                      <p className="min-w-0 whitespace-pre-line text-mute">{claim.product_description}</p>
                    </div>
                    {!claimIsOpen(claim.status) && claim.handled_at && <p className="text-[11.5px] text-mute">Mise à jour le {dateFr(claim.handled_at)}</p>}
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}
