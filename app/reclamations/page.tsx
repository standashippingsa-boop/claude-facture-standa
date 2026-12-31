"use client";
/*
 * Standa Commercial — RÉCLAMATIONS (ADMIN)
 * ════════════════════════════════════════
 * Les clients signalent un colis depuis leur espace (numéro de suivi, description
 * du produit, transporteur facultatif). Ici l'équipe :
 *   1) copie chaque information pour ouvrir le dossier chez le transporteur,
 *   2) marque la réclamation « Créée » (le client reçoit une notification),
 *   3) la termine « Résolue » ou « Refusée », avec un message au client si besoin.
 * Les clients Dokasav apparaissent aussi ici : STANDA et Dokasav peuvent les traiter.
 */
/* eslint-disable @next/next/no-img-element */
import PageHeader from "@/components/PageHeader";
import RefreshButton from "@/components/RefreshButton";
import FilterConsole from "@/components/FilterConsole";
import { Spinner } from "@/components/Loader";
import { Check, Copy } from "@/components/icons";
import { Fragment, useEffect, useMemo, useState } from "react";
import { CARRIERS, CLAIM_STATUSES, carrierName, getClaims, setClaimStatus, type Claim, type ClaimStatus } from "@/lib/claims";
import { dokasavCodesFrom } from "@/lib/invoice-brand";
import { supabase } from "@/lib/supabase";
import { useRole } from "@/lib/authx";
import { notify } from "@/lib/notify";
import { safeMessage } from "@/lib/safeerror";
import { dateFr } from "@/lib/utils";
import { logAction } from "@/lib/db";

const BADGE: Record<ClaimStatus, string> = {
  "En attente": "bg-amber-100 text-amber-800",
  "Créée": "bg-blue-100 text-blue-700",
  "Résolue": "bg-emerald-100 text-emerald-700",
  "Refusée": "bg-red-100 text-red-700"
};
/** Action proposée pour chaque statut d'arrivée. */
const ACTION_LABEL: Record<ClaimStatus, string> = {
  "En attente": "Remettre en attente",
  "Créée": "Créer la réclamation",
  "Résolue": "Marquer résolue",
  "Refusée": "Refuser"
};

export default function ReclamationsPage() {
  const { staff } = useRole();
  const [claims, setClaims] = useState<Claim[] | null>(null);
  const [dokasav, setDokasav] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusF, setStatusF] = useState("");
  const [carrierF, setCarrierF] = useState("");
  const [ownerF, setOwnerF] = useState("");

  const load = async () => {
    try {
      const [list, setting] = await Promise.all([
        getClaims(),
        supabase.from("app_settings").select("value").eq("key", "mcpack_ergens_codes").maybeSingle()
      ]);
      setClaims(list);
      setDokasav(dokasavCodesFrom((setting.data as { value?: string } | null)?.value ?? ""));
    } catch (error) {
      notify.error(safeMessage(error), { title: "Réclamations indisponibles" });
      setClaims((previous) => previous ?? []);
    }
  };
  useEffect(() => { void load(); }, []);

  const list = useMemo(() => (claims ?? []).filter((claim) => {
    const q = search.trim().toLowerCase();
    if (statusF && claim.status !== statusF) return false;
    if (carrierF && claim.carrier !== carrierF) return false;
    if (ownerF && (ownerF === "dokasav") !== dokasav.has(claim.customer_code)) return false;
    return !q || [claim.customer_code, claim.customer_name, claim.ville, claim.tracking_number, claim.product_description]
      .some((value) => String(value ?? "").toLowerCase().includes(q));
  }), [carrierF, claims, dokasav, ownerF, search, statusF]);
  const pending = (claims ?? []).filter((claim) => claim.status === "En attente").length;

  const staffName = staff ? ([staff.prenom, staff.nom].filter(Boolean).join(" ") || staff.username) : "STANDA";
  const update = async (claim: Claim, status: ClaimStatus, note: string) => {
    const saved = await setClaimStatus(claim.id, status, note, staffName, claim.updated_at);
    setClaims((previous) => (previous ?? []).map((row) => row.id === saved.id ? saved : row));
    void logAction("Réclamation", status === claim.status ? `${claim.tracking_number} · message modifié` : `${claim.tracking_number} → ${status}`, claim.tracking_number, claim.customer_code);
    notify.success(`${claim.customer_code} · ${claim.tracking_number}`, { title: status === claim.status ? "Message enregistré" : `Réclamation ${status === "Créée" ? "créée" : status.toLowerCase()}` });
  };

  return (
    <div className="space-y-4">
      <PageHeader title="Réclamations" count={pending > 0 ? <span className="badge align-middle bg-amber-100 text-amber-800">{pending} en attente</span> : undefined}>
        <RefreshButton onRefresh={load} />
      </PageHeader>

      <FilterConsole query={search} onQueryChange={setSearch} queryPlaceholder="Code client, nom, numéro de suivi, produit…"
        resultCount={list.length} onClear={() => { setSearch(""); setStatusF(""); setCarrierF(""); setOwnerF(""); }}
        fields={[
          { key: "status", label: "Statut", type: "select", value: statusF, onChange: setStatusF, options: CLAIM_STATUSES.map((value) => ({ value, label: value })) },
          { key: "carrier", label: "Transporteur", type: "select", value: carrierF, onChange: setCarrierF, options: CARRIERS.map((item) => ({ value: item.key, label: item.name })) },
          { key: "owner", label: "Clients", type: "select", value: ownerF, onChange: setOwnerF, options: [{ value: "standa", label: "STANDA" }, { value: "dokasav", label: "Dokasav" }] },
        ]} />

      <div className="card overflow-x-auto">
        <table className="w-full text-sm sm:min-w-[820px]">
          <thead><tr>
            {["Date", "Code client", "Nom", "Numéro de suivi", "Transporteur", "Statut", ""].map((title, i) => <th key={title} className={`th ${i > 2 ? "hidden sm:table-cell" : ""}`}>{title}</th>)}
          </tr></thead>
          <tbody>
            {claims === null ? (
              <tr><td colSpan={7} className="py-10"><div className="flex justify-center text-navy" role="status" aria-label="Chargement"><Spinner size={22} /></div></td></tr>
            ) : list.length === 0 ? (
              <tr><td colSpan={7} className="py-10 text-center text-slate-400">{claims.length ? "Aucune réclamation pour ces filtres." : "Aucune réclamation pour le moment."}</td></tr>
            ) : list.map((claim, index) => (
              <Fragment key={claim.id}>
                <tr onClick={() => setOpen(open === claim.id ? null : claim.id)} className={`cursor-pointer hover:bg-blue-50 ${index % 2 ? "bg-mist" : ""}`} aria-expanded={open === claim.id}>
                  <td className="td whitespace-nowrap">{dateFr(claim.created_at)}</td>
                  <td className="td whitespace-nowrap font-bold text-navy">{claim.customer_code}
                    {dokasav.has(claim.customer_code) && <span className="ml-1.5 rounded bg-slate-800 px-1.5 py-0.5 align-middle text-[10px] font-bold uppercase tracking-wide text-white">Dokasav</span>}
                  </td>
                  <td className="td">{claim.customer_name || "·"}{claim.ville && <span className="block text-xs text-slate-500">{claim.ville}</span>}
                    {/* Téléphone : suivi et statut sous le nom (colonnes masquées). */}
                    <span className="mt-1 block break-all font-mono text-[12px] sm:hidden">{claim.tracking_number}</span>
                    <span className={`badge mt-1 sm:hidden ${BADGE[claim.status]}`}>{claim.status}</span></td>
                  <td className="td hidden whitespace-nowrap font-mono text-[13px] sm:table-cell">{claim.tracking_number}</td>
                  <td className="td hidden sm:table-cell">{claim.carrier ? carrierName(claim.carrier) : <span className="text-slate-400">Non précisé</span>}</td>
                  <td className="td hidden sm:table-cell"><span className={`badge ${BADGE[claim.status]}`}>{claim.status}</span></td>
                  <td className="td hidden text-right text-xs font-semibold text-navy sm:table-cell">{open === claim.id ? "Fermer" : "Ouvrir"}</td>
                </tr>
                {open === claim.id && (
                  <tr className="bg-blue-50/50">
                    <td colSpan={7} className="px-4 py-4 sm:px-8"><ClaimDetail key={claim.updated_at} claim={claim} onUpdate={update} /></td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Détail : chaque information se copie d'un clic, puis on change le statut. */
function ClaimDetail({ claim, onUpdate }: { claim: Claim; onUpdate: (claim: Claim, status: ClaimStatus, note: string) => Promise<void> }) {
  const [note, setNote] = useState(claim.staff_note);
  const [busy, setBusy] = useState<ClaimStatus | null>(null);
  const logo = CARRIERS.find((item) => item.key === claim.carrier)?.logo;
  const fields: Array<[string, string]> = [
    ["Numéro de suivi", claim.tracking_number],
    ["Description du produit", claim.product_description],
    ["Transporteur", claim.carrier ? carrierName(claim.carrier) : ""],
    ["Code client", claim.customer_code],
    ["Nom du client", claim.customer_name],
  ];
  const all = fields.filter(([, value]) => value).map(([label, value]) => `${label} : ${value}`).join("\n");
  const run = async (status: ClaimStatus) => {
    setBusy(status);
    try { await onUpdate(claim, status, note); }
    catch (error) { notify.error(safeMessage(error), { title: "Statut non enregistré" }); }
    finally { setBusy(null); }
  };
  const next = CLAIM_STATUSES.filter((status) => status !== claim.status);

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="overflow-hidden rounded-xl border border-line bg-white">
        <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <p className="text-[13px] font-bold text-ink">Informations données par le client</p>
          <CopyButton value={all} label="Tout copier" />
        </div>
        <dl className="divide-y divide-line">
          {fields.map(([label, value]) => (
            <div key={label} className="flex items-start gap-3 px-4 py-2.5">
              <dt className="w-40 shrink-0 pt-0.5 text-xs font-semibold text-slate-500">{label}</dt>
              <dd className={`min-w-0 flex-1 whitespace-pre-line break-words text-[13px] text-ink ${label === "Numéro de suivi" ? "font-mono font-bold" : ""}`}>
                {label === "Transporteur" && logo && <img src={logo} alt="" className="mr-2 inline h-5 w-auto align-middle" />}
                {value || <span className="text-slate-400">Non précisé</span>}
              </dd>
              {value && <CopyButton value={value} label={label} compact />}
            </div>
          ))}
        </dl>
        <p className="border-t border-line px-4 py-2 text-[11.5px] text-slate-500">
          Reçue le {dateFr(claim.created_at)}{claim.handled_by ? ` · dernier changement par ${claim.handled_by}${claim.handled_at ? ` le ${dateFr(claim.handled_at)}` : ""}` : ""}
        </p>
      </div>

      <div className="space-y-3 rounded-xl border border-line bg-white p-4">
        <label className="block">
          <span className="text-xs font-bold uppercase tracking-wide text-slate-500">Message au client (facultatif)</span>
          <textarea className="input mt-1 min-h-[84px] resize-y text-[13px]" value={note} maxLength={600} onChange={(event) => setNote(event.target.value)}
            placeholder="Ex. Dossier ouvert chez Amazon, réponse sous 48 h." />
        </label>
        <div className="grid gap-2">
          {note.trim() !== claim.staff_note.trim() && <button type="button" disabled={busy !== null} onClick={() => void run(claim.status)} className="btn btn-ghost justify-center">
            {busy === claim.status ? <Spinner size={15} /> : null}Enregistrer le message
          </button>}
          {next.map((status) => (
            <button key={status} type="button" disabled={busy !== null} onClick={() => void run(status)}
              className={status === "Créée" ? "btn justify-center" : status === "Refusée" ? "btn btn-ghost justify-center !text-red-700" : "btn btn-ghost justify-center"}>
              {busy === status ? <Spinner size={15} /> : null}{ACTION_LABEL[status]}
            </button>
          ))}
        </div>
        <p className="text-[11.5px] leading-snug text-slate-500">Le client voit le nouveau statut et le message dans son espace, avec une notification.</p>
      </div>
    </div>
  );
}

function CopyButton({ value, label, compact = false }: { value: string; label: string; compact?: boolean }) {
  const [done, setDone] = useState(false);
  const copy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(value);
      setDone(true); setTimeout(() => setDone(false), 1500);
    } catch { notify.error("Copie impossible sur ce navigateur."); }
  };
  return (
    <button type="button" onClick={copy} title={`Copier : ${label}`} aria-label={`Copier : ${label}`}
      className={compact
        ? `grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-line ${done ? "bg-emerald-50 text-emerald-700" : "bg-white text-slate-500 hover:text-navy"}`
        : `inline-flex h-8 items-center gap-1.5 rounded-lg border border-line px-2.5 text-xs font-semibold ${done ? "bg-emerald-50 text-emerald-700" : "bg-white text-navy hover:bg-mist"}`}>
      {done ? <Check size={14} /> : <Copy size={14} />}{compact ? null : (done ? "Copié" : label)}
    </button>
  );
}
