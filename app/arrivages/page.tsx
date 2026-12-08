"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import PageHeader from "@/components/PageHeader";
import ScanField, { type ScanSource } from "@/components/ScanField";
import StatusBadge from "@/components/StatusBadge";
import { LabelPrintJob } from "@/components/ParcelLabel";
import { Printer, X } from "@/components/icons";
import { findArrivalByScan, getArrivalRows, markArrivedInHaiti, type ArrivalRow } from "@/lib/db";
import { labelTimestamp, toLabelData, type LabelData } from "@/lib/parcel-label";
import { canAdvanceTo, SCAN_ARRIVAL_STATUS } from "@/lib/types";
import { useRole } from "@/lib/authx";
import { notify } from "@/lib/notify";

const STORE = "standa:arrivages:v1";

/** Bip court : aigu = trouvé, grave = introuvable. */
function beep(ok: boolean) {
  try {
    const ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    const osc = ctx.createOscillator();
    osc.frequency.value = ok ? 1250 : 320;
    osc.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + (ok ? 0.08 : 0.3));
    osc.onended = () => void ctx.close();
  } catch { /* son indisponible */ }
}

/**
 * ARRIVÉES EN HAÏTI
 * Scanner chaque colis à son arrivée → la liste se remplit → sélection →
 * « Arrivés en Haïti » change le statut et imprime les étiquettes STANDA.
 */
export default function ArrivagesPage() {
  const { staff } = useRole();
  const who = staff ? `${staff.prenom ?? ""} ${staff.nom ?? ""}`.trim() || (staff.username ?? "") : "";
  const [rows, setRows] = useState<ArrivalRow[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [printing, setPrinting] = useState<LabelData[] | null>(null);
  const [restored, setRestored] = useState(false);

  // La liste survit à un rechargement de la page (longue session de scan).
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) ?? "null") as { ids: string[]; selected: string[]; missing: string[] } | null;
      if (saved?.ids?.length) {
        void getArrivalRows(saved.ids).then((list) => {
          const order = new Map(saved.ids.map((id, i) => [id, i]));
          setRows(list.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)));
          setSelected(saved.selected.filter((id) => list.some((r) => r.id === id)));
        });
      }
      if (saved?.missing?.length) setMissing(saved.missing);
    } catch { /* liste locale illisible : on repart de zéro */ }
    setRestored(true);
  }, []);
  useEffect(() => {
    if (!restored) return;
    localStorage.setItem(STORE, JSON.stringify({ ids: rows.map((r) => r.id), selected, missing }));
  }, [rows, selected, missing, restored]);

  const onScan = useCallback(async (code: string, source: ScanSource) => {
    try {
      const row = await findArrivalByScan(code);
      if (!row) {
        beep(false);
        setMissing((m) => (m.includes(code) ? m : [code, ...m]));
        notify.error(`${code} : colis introuvable.`, { title: "Introuvable" });
        return;
      }
      if (source !== "camera") beep(true); // la caméra a déjà bipé à la lecture
      setRows((list) => (list.some((r) => r.id === row.id) ? list : [row, ...list]));
      setSelected((s) => (s.includes(row.id) ? s : [...s, row.id]));
    } catch (error) {
      beep(false);
      notify.error(error instanceof Error ? error.message : "Recherche impossible.");
    }
  }, []);

  const chosen = useMemo(() => rows.filter((r) => selected.includes(r.id)), [rows, selected]);
  const toArrive = chosen.filter((r) => canAdvanceTo(SCAN_ARRIVAL_STATUS, r.status, r.invoice_id)).length;
  const allChecked = rows.length > 0 && rows.every((r) => selected.includes(r.id));
  const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const remove = (id: string) => { setRows((l) => l.filter((r) => r.id !== id)); setSelected((s) => s.filter((x) => x !== id)); };

  const printLabels = (list: ArrivalRow[]) => {
    const at = labelTimestamp();
    setPrinting(list.map((r) => toLabelData(r, at)));
  };

  const arriveAndPrint = async () => {
    if (!chosen.length || busy) return;
    setBusy(true);
    try {
      const { updated, skipped } = await markArrivedInHaiti(chosen.map((r) => r.id), who);
      const fresh = await getArrivalRows(chosen.map((r) => r.id));
      setRows((list) => list.map((r) => fresh.find((f) => f.id === r.id) ?? r));
      notify.success(`${updated} colis arrivés en Haïti${skipped ? ` · ${skipped} déjà plus loin` : ""}.`, { title: "Statut mis à jour" });
      printLabels(fresh.length ? fresh : chosen);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : "Mise à jour impossible.");
    } finally {
      setBusy(false);
    }
  };

  const clearList = () => {
    if (rows.length && !confirm(`Vider la liste (${rows.length} colis) ? Les statuts déjà enregistrés ne changent pas.`)) return;
    setRows([]); setSelected([]); setMissing([]);
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Arrivées en Haïti" count={rows.length || undefined}>
        {rows.length > 0 && <button type="button" onClick={clearList} className="btn btn-ghost">Vider la liste</button>}
        <button type="button" onClick={() => printLabels(chosen)} disabled={!chosen.length} className="btn btn-ghost">
          <Printer size={16} /> Imprimer les étiquettes{chosen.length ? ` (${chosen.length})` : ""}
        </button>
        <button type="button" onClick={() => void arriveAndPrint()} disabled={!chosen.length || busy} className="btn">
          {busy ? "Enregistrement…" : `Arrivés en Haïti + étiquettes${chosen.length ? ` (${chosen.length})` : ""}`}
        </button>
      </PageHeader>

      <section className="card p-5">
        <ScanField onScan={(code, source) => void onScan(code, source)} />
        {missing.length > 0 && (
          <div className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800">
            <div className="flex items-center justify-between gap-3">
              <p className="font-semibold">Introuvables ({missing.length})</p>
              <button type="button" onClick={() => setMissing([])} className="text-[13px] underline">Effacer</button>
            </div>
            <p className="mt-1 break-all font-mono text-[13px]">{missing.join(" · ")}</p>
          </div>
        )}
      </section>

      <section className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
          <h2 className="h-sec">Colis scannés</h2>
          <p className="text-sm text-[#667085]">{chosen.length} sélectionné{chosen.length > 1 ? "s" : ""} · {toArrive} à passer en « {SCAN_ARRIVAL_STATUS} »</p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead>
              <tr>
                <th className="th w-10"><input type="checkbox" checked={allChecked} onChange={() => setSelected(allChecked ? [] : rows.map((r) => r.id))} aria-label="Tout sélectionner" /></th>
                <th className="th">N° colis</th><th className="th">Client</th><th className="th">Ville</th>
                <th className="th text-right">Poids</th><th className="th">Statut</th><th className="th w-10" />
              </tr>
            </thead>
            <tbody>
              {rows.length ? rows.map((r) => (
                <tr key={r.id} className="border-t border-[#f2f4f7]">
                  <td className="td"><input type="checkbox" checked={selected.includes(r.id)} onChange={() => toggle(r.id)} aria-label={`Sélectionner ${r.tracking_number}`} /></td>
                  <td className="td font-mono font-semibold text-navy">{r.tracking_number || r.tracking_manual}</td>
                  <td className="td"><span className="font-mono">{r.customer_code}</span><span className="block text-[13px] text-[#667085]">{r.customer_name}</span></td>
                  <td className="td">{r.city || <span className="text-amber-700">Non renseignée</span>}</td>
                  <td className="td text-right">{r.weight.toFixed(2)} lb</td>
                  <td className="td"><StatusBadge status={r.status} /></td>
                  <td className="td"><button type="button" onClick={() => remove(r.id)} aria-label="Retirer de la liste" className="grid h-8 w-8 place-items-center rounded-lg text-[#667085] hover:bg-[#f4f6fa]"><X size={16} /></button></td>
                </tr>
              )) : (
                <tr><td colSpan={7} className="py-12 text-center text-[#667085]">Aucun colis scanné.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {printing && <LabelPrintJob labels={printing} onDone={() => setPrinting(null)} />}
    </div>
  );
}
