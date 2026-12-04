"use client";
/*
 * Standa Commercial — CONDUCES · V17 (CLASSEURS PAR DATE)
 * ═══════════════════════════════════════════════════════
 * Yon Conduce se yon manifest Caribe Tours. Men nan travay reyèl la, ou antre
 * PLIZYÈ conduce menm jou a (lè w fenk rekipere machandiz Dajabon). Donk
 * inite travay la se JOUNEN an, pa conduce a.
 *
 * STRIKTI:
 *   CLASSEUR (yon jou)  ->  Conduces jounen an  ->  Koli yo
 *
 *   • Chak jou se yon KATAB: dat la, konbyen conduce, konbyen koli, pwa,
 *     pousantaj fakti, epi BENEFIS ESTIME (pwa × 0.80 USD).
 *   • Klike sou katab la -> conduces jounen an deplòtye anndan l.
 *   • Klike sou NIMEWO conduce a -> ou antre nan conduce a.
 *
 * PROGRESYON: yon echèl pousantaj (pa yon bouton "Ouvrir"). Ou wè imedyatman
 * ki lo ki prèt pou fini.
 *
 * MOBILE / TABLÈT: tout bagay se kat ki anpile — pa gen tablo ki depase ekran
 * an. Ou ka travay sou telefòn depi Dajabon san pwoblèm.
 */
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  ArrowLeft, Boxes, CheckCircle2, ClipboardList, FileDown, Folder, FolderOpen, Trash2,
  TrendingUp, Plus, Sparkles, MapPin
} from "@/components/icons";
import Loader, { BusyButton } from "@/components/Loader";
import RefreshButton from "@/components/RefreshButton";
import FilterConsole from "@/components/FilterConsole";
import ConducePaymentControl from "@/components/ConducePaymentControl";
import McpackInvoiceWorkspace from "@/components/McpackInvoiceWorkspace";
import ConduceReportButton from "@/components/ConduceReportButton";
import { useRole } from "@/lib/authx";
import { createPendingConduces, deleteConduce, deriveConduceStatus, getBonRemiseConduceIds, getBonsRemiseForConduces, getConduces, getConduceStats, getMcpackInvoices, makeBonRemiseAvailable, setConduceStatus } from "@/lib/db";
import { PROFIT_PER_LB, estimateProfit } from "@/lib/pricing";
import { usd } from "@/lib/utils";
import type { BonRemiseRecord, Conduce, McpackInvoiceStatus } from "@/lib/types";
import { dateFr } from "@/lib/utils";
import { useRememberListContext, withReturnTo } from "@/lib/list-context";

import { useNoticeToast } from "@/lib/notify";
interface Row extends Conduce {
  count: number; weight: number; facturedCount: number; verifiedCount: number;
  specialCount: number;
  /** Liv Dokasav (Ergens, Blic konpri) ak liv STANDA nan Conduce sa a. */
  dokasavWeight: number; standaWeight: number;
  dokasavCount: number; standaCount: number;
  /** Eta fakti MCPACK ki gen Conduce sa a, si PDF MCPACK te deja valide li. */
  mcpackInvoiceStatus?: McpackInvoiceStatus;
  /** Yon Bon de remise deja soti pou lo sa a: li pa gen dwa seleksyone ankò. */
  bonRemiseCreated?: boolean;
}
interface Classeur {
  key: string;        // "2026-08-19"
  label: string;      // "mercredi 19 août 2026"
  dayName: string;    // "mercredi 19"
  short: string;      // "19 août 2026"
  rows: Row[];
  count: number; weight: number; facturedCount: number; specialCount: number;
  dokasavWeight: number; standaWeight: number;
  dokasavCount: number; standaCount: number;
  paidCount: number; unpaidCount: number;
}

/** Jou yon conduce: dat conduce a si li la, sinon dat kreyasyon an. */
const dayKey = (c: Conduce) => String(c.conduce_date || c.created_at).slice(0, 10);

export default function ConducesPage() {
  const router = useRouter();
  const pathname = usePathname() ?? "/conduces";
  const { staff } = useRole();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [search, setSearch] = useState("");
  const [officeF, setOfficeF] = useState("");
  const [fromF, setFromF] = useState("");
  const [toF, setToF] = useState("");
  const [paymentF, setPaymentF] = useState("");
  const [mcpackF, setMcpackF] = useState("");
  const [bonF, setBonF] = useState("");
  const [specialF, setSpecialF] = useState("");
  const [tab, setTab] = useState<"toutes" | "actives" | "historique">("toutes");
  /** Jounen ki louvri a. null = gri katab yo (vi dosye). */
  const [openDay, setOpenDay] = useState<string | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [bonRemiseRegistryReady, setBonRemiseRegistryReady] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  useNoticeToast(notice, setNotice);
  const [adding, setAdding] = useState(false);
  const [newConduceNumber, setNewConduceNumber] = useState("");
  const [creating, setCreating] = useState(false);
  const [availabilityFolder, setAvailabilityFolder] = useState<Classeur | null>(null);
  const [availabilityBons, setAvailabilityBons] = useState<BonRemiseRecord[] | null>(null);
  const [availabilityBonIds, setAvailabilityBonIds] = useState<string[]>([]);
  const [availabilityBusy, setAvailabilityBusy] = useState(false);
  const staffName = staff ? `${staff.prenom ?? ""} ${staff.nom ?? ""}`.trim() || (staff.username ?? "") : "";
  useRememberListContext("conduces", {
    search, officeF, fromF, toF, paymentF, mcpackF, bonF, specialF, tab, openDay,
    selected: Array.from(sel),
  }, (saved) => {
    const text = (name: string) => typeof saved[name] === "string" ? saved[name] : "";
    setSearch(text("search")); setOfficeF(text("officeF")); setFromF(text("fromF")); setToF(text("toF"));
    setPaymentF(text("paymentF")); setMcpackF(text("mcpackF")); setBonF(text("bonF")); setSpecialF(text("specialF"));
    setTab(saved.tab === "actives" || saved.tab === "historique" ? saved.tab : "toutes");
    setOpenDay(typeof saved.openDay === "string" ? saved.openDay : null);
    setSel(new Set(Array.isArray(saved.selected) ? saved.selected.filter((id): id is string => typeof id === "string") : []));
  });

  const load = async () => {
    try {
      const [list, mcpackInvoices] = await Promise.all([getConduces(), getMcpackInvoices()]);
      let recordedBonRemiseConduces = new Set<string>();
      try {
        recordedBonRemiseConduces = await getBonRemiseConduceIds();
        setBonRemiseRegistryReady(true);
        setSel((previous) => new Set([...previous].filter((id) => !recordedBonRemiseConduces.has(id))));
      } catch {
        // San registre a, nou dezaktive seleksyon pou Bon de remise pou pa gen doublon.
        setBonRemiseRegistryReady(false);
        setNotice("Le registre des Bons de remise doit être activé avant de sélectionner une Conduce.");
      }
      const mcpackInvoiceStatusByConduce = new Map<string, McpackInvoiceStatus>();
      for (const invoice of mcpackInvoices) {
        for (const line of invoice.conduces) {
          mcpackInvoiceStatusByConduce.set(line.conduce_id, invoice.status);
        }
      }
      const withStats = await Promise.all(list.map(async (c) => {
        const s = await getConduceStats(c.id);
        const derived = deriveConduceStatus(s.count, s.facturedCount);
        if (derived !== c.status) {
          try { await setConduceStatus(c.id, derived); } catch { /* pa bloke afichaj la */ }
        }
        return {
          ...c, status: derived, count: s.count, weight: s.weight,
          facturedCount: s.facturedCount, verifiedCount: s.verifiedCount, specialCount: s.specialCount,
          dokasavWeight: s.dokasavWeight, standaWeight: s.standaWeight,
          dokasavCount: s.dokasavCount, standaCount: s.standaCount,
          mcpackInvoiceStatus: mcpackInvoiceStatusByConduce.get(c.id),
          bonRemiseCreated: recordedBonRemiseConduces.has(c.id),
        };
      }));
      setRows(withStats);
    } catch { setRows([]); }
  };
  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  const all = rows ?? [];
  const estArchive = (r: Row) => r.status === "Facturée";

  /** Gwoupe conduces yo pa JOU — se katab yo. */
  const classeurs = useMemo<Classeur[]>(() => {
    const needle = search.trim().toLowerCase();
    const pool = all
      .filter((r) => tab === "toutes" ? true : tab === "actives" ? !estArchive(r) : estArchive(r))
      .filter((r) => !officeF || (r.office ?? "") === officeF)
      .filter((r) => !fromF || dayKey(r) >= fromF)
      .filter((r) => !toF || dayKey(r) <= toF)
      .filter((r) => !paymentF || r.payment_status === paymentF)
      .filter((r) => !mcpackF || r.mcpackInvoiceStatus === mcpackF)
      .filter((r) => !bonF || (bonF === "done" ? r.bonRemiseCreated : !r.bonRemiseCreated))
      .filter((r) => !specialF || (specialF === "yes" ? r.specialCount > 0 : r.specialCount === 0))
      .filter((r) => !needle
        || r.conduce_number.toLowerCase().includes(needle)
        || (r.office ?? "").toLowerCase().includes(needle));

    const map = new Map<string, Row[]>();
    for (const r of pool) {
      const k = dayKey(r);
      map.set(k, [...(map.get(k) ?? []), r]);
    }
    return Array.from(map.entries())
      .map(([key, list]) => {
        const d = new Date(key + "T12:00:00");
        const ok = !isNaN(d.getTime());
        return {
          key,
          label: ok ? d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" }) : key,
          dayName: ok ? d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric" }) : key,
          short: ok ? d.toLocaleDateString("fr-FR", { month: "long", year: "numeric" }) : "",
          rows: list.sort((a, b) => a.conduce_number.localeCompare(b.conduce_number)),
          count: list.reduce((s, r) => s + r.count, 0),
          weight: list.reduce((s, r) => s + r.weight, 0),
          dokasavWeight: list.reduce((s, r) => s + r.dokasavWeight, 0),
          standaWeight: list.reduce((s, r) => s + r.standaWeight, 0),
          dokasavCount: list.reduce((s, r) => s + r.dokasavCount, 0),
          standaCount: list.reduce((s, r) => s + r.standaCount, 0),
          facturedCount: list.reduce((s, r) => s + r.facturedCount, 0),
          specialCount: list.reduce((s, r) => s + r.specialCount, 0),
          paidCount: list.filter((r) => r.payment_status === "Payé" || r.mcpackInvoiceStatus === "Payée").length,
          unpaidCount: list.filter((r) => r.mcpackInvoiceStatus === "Facturée" && r.payment_status !== "Payé").length,
        };
      })
      .sort((a, b) => b.key.localeCompare(a.key));   // pi resan an anwo
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, tab, search, officeF, fromF, toF, paymentF, mcpackF, bonF, specialF]);

  const actives = all.filter((r) => !estArchive(r));
  const historique = all.filter(estArchive);
  const totalKoli = classeurs.reduce((s, c) => s + c.count, 0);
  const totalPoids = classeurs.reduce((s, c) => s + c.weight, 0);
  const totalRete = classeurs.reduce((s, c) => s + (c.count - c.facturedCount), 0);
  const totalMcpakAPayer = classeurs.reduce((s, c) => s + c.unpaidCount, 0);

  /** Jounen ki louvri a (si genyen). */
  const jour = openDay ? classeurs.find((c) => c.key === openDay) ?? null : null;
  const filteredConduces = useMemo(() => classeurs.flatMap((cl) => cl.rows), [classeurs]);
  // "bonRemiseCreated" enfòmatif sèlman (badge) — yon Conduce ki gen colis
  // pou plizyè vil rete seleksyonab apre yon premye Bon de remise, paske
  // blokaj anti-doublon an fèt PA KOLI, pa pa Conduce.
  const selectableFilteredConduces = filteredConduces.filter(() => bonRemiseRegistryReady);
  const selectedFilteredCount = selectableFilteredConduces.filter((row) => sel.has(row.id)).length;
  const allFilteredSelected = selectableFilteredConduces.length > 0 && selectableFilteredConduces.every((row) => sel.has(row.id));
  const selectAllFiltered = () => setSel((previous) => {
    const next = new Set(previous);
    if (allFilteredSelected) selectableFilteredConduces.forEach((row) => next.delete(row.id));
    else selectableFilteredConduces.forEach((row) => next.add(row.id));
    return next;
  });
  const clearFilters = () => {
    setSearch(""); setOfficeF(""); setFromF(""); setToF(""); setPaymentF("");
    setMcpackF(""); setBonF(""); setSpecialF("");
  };
  const officeOptions = useMemo(() => Array.from(new Set(all.map((row) => row.office).filter(Boolean)))
    .sort((a, b) => a.localeCompare(b)).map((value) => ({ value, label: value })), [all]);

  /** Efase yon conduce ki te mal kreye (koli ki poko fakti yo detache, pa efase). */
  const supprimer = async (r: Row) => {
    if (!confirm(
      `Supprimer la conduce ${r.conduce_number} ?\n\n` +
      `${r.count} colis seront DÉTACHÉS, sans être supprimés, et pourront être rattachés ailleurs.\n\n` +
      `Cette action est irréversible.`)) return;
    try {
      const { detached } = await deleteConduce(r.id);
      setNotice(`Conduce ${r.conduce_number} supprimée${detached ? ` · ${detached} colis détachés` : ""}.`);
      await load();
    } catch (e: unknown) { setNotice((e as Error).message); }
  };

  /** Efase TOUT conduces yon jounen (katab la) — youn pa youn, ak menm gad la. */
  const supprimerJour = async (cl: Classeur) => {
    if (!confirm(
      `Supprimer les ${cl.rows.length} conduce(s) du ${cl.label} ?\n\n` +
      `${cl.count} colis seront DÉTACHÉS, sans être supprimés.\n\n` +
      `Une conduce contenant des colis déjà facturés sera conservée.\n\nCette action est irréversible.`)) return;
    let ok = 0; const echecs: string[] = [];
    for (const r of cl.rows) {
      try { await deleteConduce(r.id); ok++; }
      catch { echecs.push(r.conduce_number); }
    }
    setNotice(echecs.length
      ? `${ok} conduce(s) supprimée(s). Conservée(s) car déjà facturée(s) : ${echecs.join(", ")}.`
      : `${ok} conduce(s) supprimée(s).`);
    setOpenDay(null);
    await load();
  };

  const toggleSel = (id: string) =>
    setSel((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  /** Mete eta lokal la touswit apre validasyon peman MCPACK la. */
  const onPaymentChanged = (next: Conduce) =>
    setRows((prev) => prev?.map((r) => r.id === next.id ? { ...r, ...next } : r) ?? null);

  /** Kreye yon Conduce DIRÈKTEMAN nan katab dat ki louvri a. */
  const createInFolder = async () => {
    if (!jour) return;
    const number = newConduceNumber.trim();
    if (!number) { setNotice("Encodez le numéro de la Conduce."); return; }
    setCreating(true);
    try {
      const [result] = await createPendingConduces([number], staffName, { conduceDate: jour.key });
      setNewConduceNumber(""); setAdding(false);
      setNotice(result?.alreadyExisted
        ? `La Conduce ${result.number} existe déjà : elle reste dans son classeur d'origine.`
        : `Conduce ${result?.number ?? number} ajoutée au classeur du ${jour.label}.`);
      await load();
    } catch (e: unknown) {
      setNotice((e as Error)?.message ?? "Impossible d'ajouter cette Conduce.");
    } finally { setCreating(false); }
  };

  /** « Disponible » est relié aux Bons de remise du classeur : on choisit un Bon (une ville). */
  const openAvailability = async (cl: Classeur) => {
    setAvailabilityFolder(cl);
    setAvailabilityBonIds([]);
    setAvailabilityBons(null);
    try {
      setAvailabilityBons(await getBonsRemiseForConduces(cl.rows.map((row) => row.id)));
    } catch (e: unknown) {
      setAvailabilityBons([]);
      setNotice((e as Error)?.message ?? "Impossible de charger les Bons de remise.");
    }
  };
  const toggleAvailabilityBon = (id: string) => setAvailabilityBonIds((current) =>
    current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  /** Plusieurs villes en une fois : chaque Bon choisi est rendu disponible l'un après l'autre. */
  const makeAvailable = async () => {
    if (!availabilityFolder || !availabilityBonIds.length) return;
    const chosen = (availabilityBons ?? []).filter((b) => availabilityBonIds.includes(b.id));
    const total = chosen.reduce((sum, b) => sum + (Number(b.package_count) || 0), 0);
    // Garde-fou : cette action touche TOUS les colis des Bons choisis (pas une sélection).
    if (!confirm(
      `Rendre disponibles TOUS les colis de ${chosen.length > 1 ? `ces ${chosen.length} Bons` : "ce Bon"} (${total} colis) ?\n\n` +
      chosen.map((b) => `• ${b.destination || "Sans ville"} · ${b.bon_number} · ${b.package_count} colis`).join("\n") +
      `\n\nPour n'en rendre que certains disponibles, annulez et utilisez la page Colis (sélection + statut).`
    )) return;
    setAvailabilityBusy(true);
    const done: string[] = [];
    const failed: string[] = [];
    try {
      for (const bon of chosen) {
        try {
          const result = await makeBonRemiseAvailable(bon.id, staffName);
          done.push(
            `${result.cityName} : ${result.available} colis disponibles, ${result.priced} tarifés` +
            (result.alreadyAvailable ? `, ${result.alreadyAvailable} déjà disponible(s) recalculé(s)` : "") +
            (result.skippedLocked ? `, ${result.skippedLocked} facturé(s) ou livré(s) non touché(s)` : "")
          );
        } catch (e: unknown) {
          failed.push(`${bon.destination || bon.bon_number} : ${(e as Error)?.message ?? "erreur"}`);
        }
      }
      setNotice([...done, ...failed.map((line) => "Échec · " + line)].join(" · "));
      if (!failed.length) setAvailabilityFolder(null);
      else setAvailabilityBonIds(chosen.filter((b) => failed.some((line) => line.startsWith((b.destination || b.bon_number) + " :"))).map((b) => b.id));
      await load();
    } finally { setAvailabilityBusy(false); }
  };

  if (rows === null) return <Loader inline />;

  return (
    <div className="space-y-4 pb-28">

      {/* ══ Antèt ══ */}
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div className="min-w-0">
          {jour ? (
            <>
              <button onClick={() => setOpenDay(null)}
                className="text-navy inline-flex items-center gap-1 hover:underline text-sm font-semibold">
                <ArrowLeft size={15} /> Toutes les journées
              </button>
              <h1 className="h-page capitalize mt-1 truncate">{jour.dayName} {jour.short}</h1>
            </>
          ) : (
            <>
              <h1 className="h-page flex items-center gap-2"><ClipboardList size={22} /> Conduces</h1>
              <p className="text-sm text-mute mt-0.5">Classées par jour d&apos;arrivée</p>
            </>
          )}
        </div>
        <div className="flex gap-2 items-center w-full sm:w-auto">
          {jour && (
            <button className="btn btn-brand whitespace-nowrap" onClick={() => setAdding((v) => !v)}>
              <Plus size={15} /> Ajouter
            </button>
          )}
          <RefreshButton onRefresh={load} />
        </div>
      </div>

      {!jour && (
        <FilterConsole query={search} onQueryChange={setSearch} queryPlaceholder="Numéro de Conduce, office…"
          resultCount={filteredConduces.length} onClear={clearFilters}
          selection={{ selectedCount: selectedFilteredCount, allSelected: allFilteredSelected, onToggleAll: selectAllFiltered, label: "Sélectionner les Conduces filtrées", disabled: !bonRemiseRegistryReady || !selectableFilteredConduces.length }}
          fields={[
            { key: "office", label: "Office", type: "select", value: officeF, onChange: setOfficeF, options: officeOptions },
            { key: "from", label: "À partir du", type: "date", value: fromF, onChange: setFromF },
            { key: "to", label: "Jusqu'au", type: "date", value: toF, onChange: setToF },
            { key: "payment", label: "Paiement MCPACK", type: "select", value: paymentF, onChange: setPaymentF, options: [{ value: "Non payé", label: "À payer" }, { value: "Payé", label: "Payé" }] },
            { key: "mcpack", label: "Facture MCPACK", type: "select", value: mcpackF, onChange: setMcpackF, options: [{ value: "Facturée", label: "Facturée · à payer" }, { value: "Payée", label: "Payée" }] },
            { key: "bon", label: "Bon de remise", type: "select", value: bonF, onChange: setBonF, options: [{ value: "open", label: "Aucun colis remis" }, { value: "done", label: "Colis déjà remis" }] },
            { key: "special", label: "Colis spéciaux", type: "select", value: specialF, onChange: setSpecialF, options: [{ value: "yes", label: "Avec colis spéciaux" }, { value: "no", label: "Sans colis spéciaux" }] },
          ]} />
      )}

      {/* ══ Rezime — peman MCPACK lan separe de fakti kliyan yo ══ */}
      {!jour && classeurs.length > 0 && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-2.5">
          {([
            ["Journées", String(classeurs.length)],
            ["Colis à facturer", String(totalRete)],
            ["MCPACK à payer", String(totalMcpakAPayer)],
            ["Poids total", `${totalPoids.toFixed(0)} lb`],
            ["Bénéfice estimé", usd(estimateProfit(totalPoids))]
          ] as const).map(([label, val], i) => {
            const isPayment = label === "MCPACK à payer";
            const isProfit = i === 4;
            return (
            <div key={label} className={`card px-3.5 py-3 ${isProfit ? "bg-navy text-white" : ""} ${isPayment ? "border-amber-200" : ""}`}>
              <p className={`text-[10px] font-bold uppercase tracking-wide ${isProfit ? "text-white/60" : isPayment ? "text-amber-700" : "text-mute"}`}>{label}</p>
              <p className={`text-xl sm:text-2xl font-extrabold leading-tight mt-0.5 ${isProfit ? "text-white" : isPayment ? "text-amber-800" : "text-ink"}`}>{val}</p>
            </div>
          );})}
        </div>
      )}

      {/* Fakti MCPACK yo pa menm bagay ak fakti kliyan yo. */}
      {!jour && <McpackInvoiceWorkspace staffName={staffName} onPaymentRecorded={load} />}

      {/* ══ Onglè ══ */}
      {!jour && (
      <div className="flex gap-1 border-b border-line overflow-x-auto">
        {([["toutes", "Toutes", all.length], ["actives", "En cours", actives.length], ["historique", "Historique", historique.length]] as const).map(
          ([k, label, n]) => (
            <button key={k} onClick={() => { setTab(k); setSel(new Set()); setOpenDay(null); }}
              className={`px-4 py-2 text-sm font-semibold border-b-2 -mb-px whitespace-nowrap transition ${
                tab === k ? "border-navy text-navy" : "border-transparent text-mute hover:text-ink"}`}>
              {label} <span className="text-xs font-normal">({n})</span>
            </button>
          ))}
      </div>
      )}

      {/* ══ KATAB YO ══ */}
      {jour ? (
        <>
          {adding && (
            <div className="card p-4 border border-navy/15">
              <div className="flex items-start gap-2">
                <FolderOpen size={17} className="text-navy mt-0.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-navy">Ajouter une Conduce dans ce classeur</p>
                  <p className="text-xs text-mute mt-0.5">Elle sera classée dans la journée du {jour.label}. Les colis seront ajoutés après l&apos;import MCPACK.</p>
                </div>
              </div>
              <div className="flex flex-col sm:flex-row gap-2 mt-3">
                <input className="input font-mono flex-1" autoFocus placeholder="Numéro de Conduce"
                  value={newConduceNumber} onChange={(e) => setNewConduceNumber(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") createInFolder(); }} />
                <BusyButton className="btn btn-brand justify-center" onClick={createInFolder} busy={creating} disabled={!newConduceNumber.trim()}
                  busyLabel="Ajout…">
                  <Plus size={15} /> Ajouter au classeur
                </BusyButton>
                <button className="btn btn-ghost justify-center" onClick={() => { setAdding(false); setNewConduceNumber(""); }} disabled={creating}>
                  Annuler
                </button>
              </div>
            </div>
          )}
          <JourOuvert cl={jour} sel={sel} onSel={toggleSel}
            onOpenConduce={(id) => router.push(withReturnTo(`/conduces/${id}`, pathname))}
            onDelete={supprimer} onDeleteDay={() => supprimerJour(jour)} onPaymentChanged={onPaymentChanged}
            bonRemiseRegistryReady={bonRemiseRegistryReady} onMakeAvailable={() => openAvailability(jour)} />
        </>
      ) : classeurs.length === 0 ? (
        <div className="card p-10 sm:p-12 text-center">
          <Boxes size={32} className="mx-auto text-slate-300" />
          <p className="text-sm text-mute mt-3">
            {search.trim()
              ? <>Aucune conduce ne correspond à «&nbsp;{search.trim()}&nbsp;».</>
              : tab === "historique"
                ? "Aucune journée entièrement facturée pour le moment."
                : tab === "actives"
                  ? "Aucune conduce en cours · consultez l'onglet Historique."
                  : <>Aucune conduce enregistrée. Importez des conduces depuis{" "}
                      <Link href="/sync" className="text-navy underline font-semibold">Synchronisation</Link>.</>}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5">
          {classeurs.map((cl) => (
            <ClasseurTile key={cl.key} cl={cl} onOpen={() => setOpenDay(cl.key)} />
          ))}
        </div>
      )}

      {availabilityFolder && (
        <div className="fixed inset-0 z-[70] grid place-items-center bg-navy/35 p-4" role="dialog" aria-modal="true" aria-label="Rendre les colis disponibles">
          <div className="card w-full max-w-md p-5 shadow-lift">
            <div className="flex items-start gap-3">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-blue-50 text-navy"><MapPin size={20} /></span>
              <div className="min-w-0">
                <h2 className="text-base font-extrabold text-navy">Rendre disponible par Bon de remise</h2>
                <p className="mt-1 text-xs text-mute">Classeur du {availabilityFolder.label} · {availabilityFolder.count} colis</p>
              </div>
            </div>
            <p className="mt-4 text-sm text-ink">
              Cochez un ou plusieurs Bons de remise (une ville par Bon). Leurs colis passeront à <b>Disponible</b> avec le tarif de leur ville.
            </p>
            {availabilityBons === null ? (
              <p className="mt-4 text-xs text-mute">Chargement des Bons de remise…</p>
            ) : availabilityBons.length === 0 ? (
              <p className="mt-4 rounded-lg bg-amber-50 px-3 py-2.5 text-xs text-amber-800">
                Aucun Bon de remise pour ce classeur. Le système le crée 1 heure après la dernière Conduce saisie, ou créez le bon depuis « Bon de Remise ».
              </p>
            ) : (
              <div className="mt-4 max-h-64 space-y-2 overflow-y-auto">
                {availabilityBons.map((bon) => (
                  <label key={bon.id} className={`flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 ${availabilityBonIds.includes(bon.id) ? "border-navy bg-blue-50" : "border-line"}`}>
                    <input type="checkbox" className="h-4 w-4" checked={availabilityBonIds.includes(bon.id)}
                      onChange={() => toggleAvailabilityBon(bon.id)} disabled={availabilityBusy} />
                    <span className="min-w-0">
                      <span className="block text-sm font-bold text-navy">{bon.destination || "Sans ville"} · {bon.package_count} colis</span>
                      <span className="block truncate text-[11px] text-mute">{bon.bon_number} · {dateFr(bon.created_at)}</span>
                    </span>
                  </label>
                ))}
              </div>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button className="btn btn-ghost" onClick={() => setAvailabilityFolder(null)} disabled={availabilityBusy}>Annuler</button>
              <BusyButton className="btn btn-brand" onClick={makeAvailable} busy={availabilityBusy} disabled={!availabilityBonIds.length}
                busyLabel="Application…">
                <CheckCircle2 size={15} /> Rendre disponible{availabilityBonIds.length > 1 ? ` (${availabilityBonIds.length} villes)` : ""}
              </BusyButton>
            </div>
          </div>
        </div>
      )}

      {/* ══ Bare aksyon flotan ══ */}
      {sel.size > 0 && (
        <div className="fixed bottom-0 inset-x-0 z-40 pointer-events-none">
          <div className="mx-auto max-w-3xl p-3 pointer-events-auto">
            <div className="rounded-2xl bg-navy text-white shadow-lift px-4 py-3 flex items-center gap-3 flex-wrap">
              <span className="font-bold text-sm">{sel.size} conduce{sel.size > 1 ? "s" : ""}</span>
              <div className="flex-1" />
              <Link href={`/bon-remise?conduces=${encodeURIComponent(Array.from(sel).join(","))}`}
                className="rounded-lg bg-white text-navy font-bold text-xs px-3 py-2 inline-flex items-center gap-1.5">
                <FileDown size={14} /> Bon de Remise
              </Link>
              <button onClick={() => setSel(new Set())}
                className="rounded-lg bg-white/10 hover:bg-white/20 text-xs font-semibold px-3 py-2">
                Effacer
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Echèl pousantaj — montre ki lo prèske fini. */
function Echelle({ pct, tone = "brand" }: { pct: number; tone?: "brand" | "white" }) {
  return (
    <div className={`h-1.5 rounded-full overflow-hidden ${tone === "white" ? "bg-white/20" : "bg-line"}`}>
      <div className={`h-full rounded-full transition-all ${tone === "white" ? "bg-white" : "bg-brand"}`}
        style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
    </div>
  );
}

/** Liv STANDA ak liv Dokasav (Ergens, Blic konpri), youn akote lòt. */
function LbSplit({ standa, dokasav, standaCount, dokasavCount, className = "" }: { standa: number; dokasav: number; standaCount: number; dokasavCount: number; className?: string }) {
  return (
    <div className={`flex flex-wrap gap-1 text-[10px] font-bold tabular-nums ${className}`}>
      <span className="rounded-md bg-navy/10 px-1.5 py-0.5 text-navy">STANDA {standa.toFixed(2)} lb · {standaCount} colis</span>
      <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-amber-800">Dokasav {dokasav.toFixed(2)} lb · {dokasavCount} colis</span>
    </div>
  );
}

/**
 * KATAB — yon ti dosye kòt a kòt (tankou dosye sou òdinatè).
 * Li konpak espre: ou wè plizyè jounen an menm tan. Klike pou louvri.
 */
function ClasseurTile({ cl, onOpen }: { cl: Classeur; onOpen: () => void }) {
  const pct = cl.count ? Math.round((cl.facturedCount / cl.count) * 100) : 0;
  const fini = cl.count > 0 && cl.facturedCount >= cl.count;

  return (
    <button onClick={onOpen}
      className="card card-hover p-3.5 text-left w-full flex flex-col gap-2 min-w-0">
      <div className="flex items-start justify-between gap-2">
        <Folder size={26} className={fini ? "text-brand" : "text-navy"} />
        <span className="pill pill-gray shrink-0 !px-2">{cl.rows.length}</span>
      </div>

      <div className="min-w-0">
        <p className="font-extrabold text-ink text-sm leading-tight capitalize truncate">{cl.dayName}</p>
        <p className="text-[11px] text-mute truncate">{cl.short}</p>
      </div>

      <div className="text-[11px] text-mute leading-snug">
        {cl.count} colis · {cl.weight.toFixed(0)} lb
      </div>
      <LbSplit standa={cl.standaWeight} dokasav={cl.dokasavWeight} standaCount={cl.standaCount} dokasavCount={cl.dokasavCount} />

      <div className="flex flex-wrap gap-1.5 text-[10px] font-bold">
        <span className={cl.unpaidCount ? "text-amber-700" : cl.paidCount ? "text-emerald-700" : "text-mute"}>
          MCPACK : {cl.unpaidCount ? `${cl.unpaidCount} à payer` : cl.paidCount ? "tout payé" : "aucune facture"}
        </span>
        {cl.specialCount > 0 && <span className="text-amber-700 inline-flex items-center gap-0.5"><Sparkles size={10} />{cl.specialCount} spécial{cl.specialCount > 1 ? "aux" : ""}</span>}
      </div>

      <div className="flex items-center gap-2 mt-auto pt-1">
        <div className="flex-1"><Echelle pct={pct} /></div>
        <span className={`text-[11px] font-bold tabular-nums shrink-0 ${fini ? "text-brand" : "text-navy"}`}>{pct}%</span>
      </div>
    </button>
  );
}

/** JOUNEN LOUVRI — conduces jounen an, youn anba lòt, ak rezime jounen an. */
function JourOuvert({ cl, sel, onSel, onOpenConduce, onDelete, onDeleteDay, onPaymentChanged, bonRemiseRegistryReady, onMakeAvailable }: {
  cl: Classeur; sel: Set<string>; onSel: (id: string) => void; onOpenConduce: (id: string) => void;
  onDelete: (r: Row) => void; onDeleteDay: () => void; onPaymentChanged: (next: Conduce) => void;
  bonRemiseRegistryReady: boolean; onMakeAvailable: () => void;
}) {
  const pct = cl.count ? Math.round((cl.facturedCount / cl.count) * 100) : 0;

  return (
    <div className="space-y-2.5">
      {/* Antèt jounen an */}
      <div className="card p-4">
        <div className="flex items-start gap-3">
          <FolderOpen size={22} className="text-navy shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1">
            <p className="font-extrabold text-ink text-[15px] capitalize">{cl.label}</p>
            <p className="text-[11px] text-mute mt-0.5">
              {cl.rows.length} conduce{cl.rows.length > 1 ? "s" : ""} · {cl.count} colis · {cl.weight.toFixed(1)} lb
            </p>
            <LbSplit standa={cl.standaWeight} dokasav={cl.dokasavWeight} standaCount={cl.standaCount} dokasavCount={cl.dokasavCount} className="mt-1.5" />
            <div className="flex flex-wrap gap-1.5 mt-2 text-[10px] font-bold">
              <span className={cl.unpaidCount ? "text-amber-700" : cl.paidCount ? "text-emerald-700" : "text-mute"}>
                {cl.paidCount || cl.unpaidCount
                  ? <>MCPACK : {cl.paidCount} payée{cl.paidCount > 1 ? "s" : ""} · {cl.unpaidCount} à payer</>
                  : "Aucune facture MCPACK"}
              </span>
              {cl.specialCount > 0 && <span className="text-amber-700 inline-flex items-center gap-0.5"><Sparkles size={11} />{cl.specialCount} colis spécial{cl.specialCount > 1 ? "aux" : ""}</span>}
            </div>
            <div className="mt-2.5 flex items-center gap-2.5">
              <div className="flex-1"><Echelle pct={pct} /></div>
              <span className="text-xs font-bold text-navy tabular-nums shrink-0">{pct}%</span>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
            <ConduceReportButton conduceIds={cl.rows.map((r) => r.id)} folder={{ label: cl.label, key: cl.key }} label="Rapport du dossier" />
            <button onClick={onMakeAvailable} disabled={!cl.count} title="Rendre disponibles les colis d'un Bon de remise de cette journée"
              className="btn btn-brand !px-2.5 !py-1.5 text-xs disabled:opacity-40">
              <MapPin size={14} /> Disponible
            </button>
            <button onClick={onDeleteDay} title="Supprimer toutes les conduces de cette journée"
              className="text-slate-300 hover:text-red-600 p-1.5">
              <Trash2 size={16} />
            </button>
          </div>
        </div>
      </div>

      {/* Conduces jounen an */}
      {cl.rows.map((r) => {
        const p = r.count ? Math.round((r.facturedCount / r.count) * 100) : 0;
        const vide = r.count === 0;
        const done = r.count > 0 && r.facturedCount >= r.count;
        // Yon Conduce ka gen colis pou plizyè vil: elle rete seleksyonab menm
        // si li deja kontribye nan yon Bon — koli deja remis yo pa antre nan
        // yon dezyèm (blokaj fèt pa koli nan lib/db.ts::createBonRemiseRecord).
        const selectionBlocked = !bonRemiseRegistryReady;
        return (
          <div key={r.id} className="card p-3.5">
            <div className="flex items-start gap-2.5">
              <input type="checkbox" className="mt-1 w-4 h-4 shrink-0 accent-emerald-600 disabled:cursor-not-allowed"
                checked={sel.has(r.id)} disabled={selectionBlocked} onChange={() => onSel(r.id)}
                title={!bonRemiseRegistryReady ? "Le registre des Bons de remise doit être activé." : r.bonRemiseCreated ? "Certains colis de cette Conduce sont déjà dans un autre Bon de remise ; ils seront exclus automatiquement." : undefined}
                aria-label={`Sélectionner ${r.conduce_number}`} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <button onClick={() => onOpenConduce(r.id)}
                    className="font-mono font-extrabold text-navy text-[14px] hover:underline">
                    {r.conduce_number}
                  </button>
                  <ConducePaymentControl conduce={r} invoiceStatus={r.mcpackInvoiceStatus} compact onChanged={onPaymentChanged} />
                  {r.bonRemiseCreated && <span className="pill pill-green !px-2"><CheckCircle2 size={10} className="mr-0.5" />Colis déjà remis</span>}
                  {r.specialCount > 0 && <span className="pill pill-amber !px-2"><Sparkles size={10} className="mr-0.5" />{r.specialCount} spécial{r.specialCount > 1 ? "aux" : ""}</span>}
                </div>
                <p className="text-[11px] text-mute mt-0.5 truncate">
                  {r.office || "Office · "} · {r.count} colis · {r.weight.toFixed(1)} lb
                </p>
                {r.count > 0 && <LbSplit standa={r.standaWeight} dokasav={r.dokasavWeight} standaCount={r.standaCount} dokasavCount={r.dokasavCount} className="mt-1" />}
                {vide ? (
                  <p className="text-[11px] text-amber-700 mt-1.5">
                    Colis pas encore synchronisés depuis MCPACK.
                  </p>
                ) : (
                  <div className="mt-2 flex items-center gap-2.5">
                    <div className="flex-1"><Echelle pct={p} /></div>
                    <span className={`text-[11px] font-bold tabular-nums shrink-0 ${done ? "text-brand" : "text-mute"}`}>
                      {r.facturedCount}/{r.count} · {p}%
                    </span>
                  </div>
                )}
              </div>
              {!vide && <ConduceReportButton conduceIds={[r.id]} label="PDF" className="shrink-0" />}
              <button onClick={() => onDelete(r)} title={`Supprimer ${r.conduce_number}`}
                className="shrink-0 text-slate-300 hover:text-red-600 p-1.5">
                <Trash2 size={15} />
              </button>
            </div>
          </div>
        );
      })}

      {/* Benefis jounen an */}
      <div className="rounded-2xl bg-navy text-white p-4 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[10px] font-bold uppercase tracking-wide text-white/55">Bénéfice estimé · journée</p>
          <p className="text-[10px] text-white/45 mt-0.5">{cl.weight.toFixed(1)} lb × {usd(PROFIT_PER_LB)}/lb</p>
        </div>
        <span className="text-xl font-extrabold inline-flex items-center gap-1.5 shrink-0">
          <TrendingUp size={16} className="text-brand" />{usd(estimateProfit(cl.weight))}
        </span>
      </div>
    </div>
  );
}
