"use client";
import PageHeader from "@/components/PageHeader";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { AlertTriangle, Calculator, ClipboardList, FileText, FileSpreadsheet, Archive, Camera, CheckCircle2, Lock, Package, PackageCheck, Puzzle, Receipt, Pencil, RotateCcw, MessageCircle, Trash2, Sparkles } from "@/components/icons";
import StatusBadge from "@/components/StatusBadge";
import { BusyButton, Spinner } from "@/components/Loader";
import Pagination from "@/components/Pagination";
import WhatsAppQueue from "@/components/WhatsAppQueue";
import RefreshButton from "@/components/RefreshButton";
import StaleParcelsAlert from "@/components/StaleParcelsAlert";
import FilterConsole from "@/components/FilterConsole";
import { usePackageSelection } from "@/lib/selection";
import {
  ClientTarifInfo, archivePackage, unarchivePackage, getClient, getClientTarifMap,
  getConduces, getPackages, getPackagesPage, getAllPackagesMatching, detachPackagesFromInvoice, hardDeletePackage, getSettings, getUsdRate,
  createBonRemiseRecord, deleteBonRemiseRecord, markPackageSpecial, setSpecialPackagePrice, saveBonRemisePdf, saveTrackingManual, setPackagesStatus, logAction, updatePackagePrice, notifyEmail,
  getPackageStatusCounts, isTrackingSearch
} from "@/lib/db";

/** Compteurs en haut de Packages (comme MCPACK) : un clic filtre la liste sur ce statut. */
const STATUS_CHIPS: { status: string; label: string; cls: string; dot: string }[] = [
  { status: "Reçu à Miami", label: "Reçus à Miami", cls: "bg-sky-50 text-sky-800 ring-sky-200", dot: "bg-sky-500" },
  { status: "En préparation", label: "En préparation", cls: "bg-amber-50 text-amber-800 ring-amber-200", dot: "bg-amber-500" },
  { status: "En transit", label: "En transit", cls: "bg-indigo-50 text-indigo-800 ring-indigo-200", dot: "bg-indigo-500" },
  { status: "Arrivé en Haïti", label: "Arrivés en Haïti", cls: "bg-violet-50 text-violet-800 ring-violet-200", dot: "bg-violet-500" },
  { status: "En route vers agence", label: "Vers l'agence", cls: "bg-orange-50 text-orange-800 ring-orange-200", dot: "bg-orange-500" },
  { status: "Disponible", label: "Disponibles", cls: "bg-emerald-50 text-emerald-800 ring-emerald-200", dot: "bg-emerald-500" },
  { status: "Facturé", label: "Facturés", cls: "bg-teal-50 text-teal-800 ring-teal-200", dot: "bg-teal-600" },
  { status: "Livré", label: "Livrés", cls: "bg-slate-100 text-slate-700 ring-slate-200", dot: "bg-slate-500" },
];
import { computePrice, round2 } from "@/lib/pricing";
import { computeInvoice, InvoiceComputation, verifyTotal } from "@/lib/invoice-engine";
import { Client, Conduce, INTERNAL_STATUSES, Pkg } from "@/lib/types";
import { dateFr, htg, sortPackagesAvailableFirst, usd } from "@/lib/utils";
import { estAjoutTardif, estSansConduceTropLongtemps, joursAvantAjout, joursDepuisArrivee } from "@/lib/package-age";
import { createBonRemiseNumber, generateBonRemise } from "@/lib/bonremise";
import { exportPackagesPdf } from "@/lib/listpdf";
import { exportPackagesExcel } from "@/lib/listexcel";
import { MANUAL_SPECIAL_PACKAGE_KINDS, specialPackageInfo, specialPriceOf, type ManualSpecialPackageKind } from "@/lib/special-package";
import InvoiceDialog from "@/components/InvoiceDialog";
import { useRole } from "@/lib/authx";
import { useRememberListContext, withReturnTo } from "@/lib/list-context";

import { useNoticeToast } from "@/lib/notify";
import { RemiseTicketOverlay } from "@/components/RemiseTicketPage";
import AdminDeliverSheet from "@/components/AdminDeliverSheet";
import SpecialPriceDialog, { SpecialBadge, withSavedSpecialPrice } from "@/components/SpecialPriceDialog";
const PER_PAGE = 25;

/** Sous MILTIP yon koli — yon koli ka gen plizyè (Extension + Caribe + Facture). */
type SrcKey = "extension" | "caribe" | "facture";
const SRC_DEFS: { key: SrcKey; label: string; Icon: any; cls: string }[] = [
  { key: "caribe",    label: "Caribe Tours", Icon: Camera,  cls: "bg-rose-100 text-rose-700" },
  { key: "facture",   label: "Facture",                   Icon: Receipt, cls: "bg-emerald-100 text-emerald-700" },
  { key: "extension", label: "Extension MCPACK",          Icon: Puzzle,  cls: "bg-blue-100 text-blue-700" },
];
function pkgSources(p: Pkg): SrcKey[] {
  const out: SrcKey[] = [];
  if (p.src_caribe) out.push("caribe");
  if (p.src_facture) out.push("facture");
  if (p.src_extension) out.push("extension");
  // Fallback pou vye koli san drapo: dedwi depi received_method
  if (!out.length && p.received_method) {
    const m = p.received_method.toLowerCase();
    if (m.includes("photo") || m.includes("caribe")) out.push("caribe");
    else if (m.includes("facture") || m.includes("pdf")) out.push("facture");
    else if (m.includes("extension")) out.push("extension");
  }
  return out;
}

export default function PackagesEngine({ conduceId, hideHeader = false, packageListFilter = null }: { conduceId?: string; hideHeader?: boolean; packageListFilter?: "all" | "special" | null } = {}) {
  const pathname = usePathname() ?? (conduceId ? `/conduces/${conduceId}` : "/packages");
  const [pkgs, setPkgs] = useState<Pkg[]>([]);
  const [tarifMap, setTarifMap] = useState<Map<string, ClientTarifInfo>>(new Map());
  const [rate, setRate] = useState(0);
  const [bulkStatus, setBulkStatus] = useState("");
  const [footer, setFooter] = useState("Mèsi paske ou fè Standa Commercial konfyans.");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [source, setSource] = useState("");   // filtè Source/Provenance (pwen: idantifye Caribe Tours vs Facture)
  const [dateF, setDateF] = useState("");
  const [cityF, setCityF] = useState("");
  const [customerF, setCustomerF] = useState("");
  const [conduceF, setConduceF] = useState("");
  const [invoiceF, setInvoiceF] = useState("");
  const [verifiedF, setVerifiedF] = useState("");
  const [specialF, setSpecialF] = useState("");
  const [minWeight, setMinWeight] = useState("");
  const [maxWeight, setMaxWeight] = useState("");
  const [conduces, setConduces] = useState<Conduce[]>([]);
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  /** Id koli k ap travay kounye a (aksyon ranje pa liy — archive/restore/efase/koreksyon/disponible rapid),
      pou SÈLMAN bouton liy sa a montre spinner, pa tout tablo a. */
  const [busyId, setBusyId] = useState<string | null>(null);
  /** Export PDF/Excel ka pran tan sou yon gwo lis — montre spinner sou bouton egzak la. */
  const [exporting, setExporting] = useState<"pdf" | "excel" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useNoticeToast(notice, setNotice);
  /** Remises confirmées ici : un ticket imprimable par client. */
  const [remiseTickets, setRemiseTickets] = useState<{ code: string; packageId: string; count: number }[]>([]);
  const [ticketPackageId, setTicketPackageId] = useState<string | null>(null);
  /** Remise d'un seul client par l'administrateur : fenêtre Livrer / Facturer. */
  const [deliverPkgs, setDeliverPkgs] = useState<Pkg[] | null>(null);
  const [showWaQueue, setShowWaQueue] = useState(false);
  const [specialEditor, setSpecialEditor] = useState<Pkg | null>(null);
  /** Colis spécial dont on enregistre le prix (clic sur le badge « * Spécial »). */
  const [priceFor, setPriceFor] = useState<Pkg | null>(null);
  const { role, staff } = useRole();
  const staffName = staff ? `${staff.prenom ?? ""} ${staff.nom ?? ""}`.trim() || (staff.username ?? "") : "";
  const [showArchived, setShowArchived] = useState(false);
  const sel = usePackageSelection();
  useRememberListContext(`packages:${conduceId ?? "all"}`, {
    search, status, source, dateF, cityF, customerF, conduceF, invoiceF, verifiedF,
    specialF, minWeight, maxWeight, page, showArchived,
  }, (saved) => {
    const text = (name: string) => typeof saved[name] === "string" ? saved[name] : "";
    setSearch(text("search")); setStatus(text("status")); setSource(text("source")); setDateF(text("dateF"));
    setCityF(text("cityF")); setCustomerF(text("customerF")); setConduceF(text("conduceF"));
    setInvoiceF(text("invoiceF")); setVerifiedF(text("verifiedF")); setSpecialF(text("specialF"));
    setMinWeight(text("minWeight")); setMaxWeight(text("maxWeight"));
    setPage(typeof saved.page === "number" && saved.page > 0 ? saved.page : 1);
    setShowArchived(saved.showArchived === true);
  });
  // Kat yo nan tèt yon Conduce louvri lis koli aktyèl la: swa tout koli yo,
  // swa sèlman koli espesyal yo. Sa pa kite itilizatè a sou yon senp kantite.
  useEffect(() => {
    if (!packageListFilter) return;
    setSpecialF(packageListFilter === "special" ? "special" : "");
    setPage(1);
  }, [packageListFilter]);
  /** Ti rezime koli a pou seleksyon global la (pa gen done sansib). */
  const snap = (p: Pkg) => ({
    id: p.id, tracking_number: p.tracking_number, customer_code: p.customer_code,
    customer_name: p.customer_name, weight: Number(p.weight) || 0,
    status: p.status, conduce_id: p.conduce_id ?? null,
  });
  // ===== Performance (pou 1000-5000+ koli) =====
  // Vi Conduce (conduceId) rete SAN CHANJE: chaje tout (bounded natirèlman, bulk actions pa afekte).
  // Vi global (Packages, san conduceId): pagination + rechèch SÈVÈ pa default.
  const [fullyLoaded, setFullyLoaded] = useState<boolean>(!!conduceId);
  // Lè yon seleksyon global chaje tout rezilta yo, kenbe anprent filtè ki te
  // sèvi a. Si filtè a chanje apre sa, nou retounen sou rechèch sèvè a pou pa
  // janm limite nouvo rezilta yo ak ansyen lis ki te chaje a.
  const [loadedFilterSignature, setLoadedFilterSignature] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [loadingPage, setLoadingPage] = useState(false);
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 350);
    return () => clearTimeout(t);
  }, [search]);
  /** Kòd kliyan ki matche non/telefòn/vil pou rechèch (kalkile sou tarifMap, ki toujou konplè). */
  const matchingClientCodes = useMemo(() => {
    const q = debouncedSearch.trim().toLowerCase();
    if (!q) return [] as string[];
    const codes: string[] = [];
    tarifMap.forEach((info, code) => {
      if ((info.fullname ?? "").toLowerCase().includes(q) ||
          (info.phone ?? "").toLowerCase().includes(q) ||
          (info.ville?.name ?? "").toLowerCase().includes(q)) codes.push(code);
    });
    return codes;
  }, [debouncedSearch, tarifMap]);
  const directClientCodes = useMemo(() => {
    const codes = Array.from(tarifMap.keys());
    const narrowedByCity = cityF ? codes.filter((code) => tarifMap.get(code)?.ville?.name === cityF) : codes;
    const narrowed = customerF ? narrowedByCity.filter((code) => code === customerF) : narrowedByCity;
    // Yon filtè valid ki pa gen okenn kliyan dwe retounen zewo rezilta, pa
    // tonbe sou tout bazdone a paske yon lis vid pa ka itilize nan `.in()`.
    return cityF || customerF ? (narrowed.length ? narrowed : ["__NO_MATCHING_CLIENT__"]) : undefined;
  }, [tarifMap, cityF, customerF]);
  const filterSignature = useMemo(() => JSON.stringify({
    search, status, source, dateF, cityF, customerF, conduceF, invoiceF,
    verifiedF, specialF, minWeight, maxWeight, showArchived,
  }), [search, status, source, dateF, cityF, customerF, conduceF, invoiceF, verifiedF, specialF, minWeight, maxWeight, showArchived]);
  // ===== Tooltip modèn sou tracking (pwen #2) =====
  const [hover, setHover] = useState<{ p: Pkg; ville: string; x: number; y: number } | null>(null);
  // Comme MCPACK : jours depuis « Creado » (arrivée à l'adresse de Miami). 0 = arrivé aujourd'hui.
  const joursDepot = (p: Pkg): number | null => joursDepuisArrivee(p);
  const [ageAlertKey, setAgeAlertKey] = useState(0);
  const showTip = (p: Pkg, e: any) => setHover({
    p, ville: tarifMap.get(p.customer_code)?.ville?.name ?? "·", x: e.clientX, y: e.clientY
  });
  // Opsyon fakti — chak toggle endepandan (admin chwazi pou CHAK fakti)

  const loadSide = async () => {
    const [tm, r, s, cds] = await Promise.all([getClientTarifMap(), getUsdRate(), getSettings(), getConduces().catch(() => [])]);
    setTarifMap(tm);
    setRate(r);
    setConduces(cds as Conduce[]);
    if (s.invoice_footer) setFooter(s.invoice_footer);
  };

  /** Vi Conduce (bounded) oswa "chaje tout" eksplisit — konpòtman idantik ak anvan. */
  const load = async () => {
    await loadSide();
    const p = await getPackages(undefined, showArchived, conduceId);
    setPkgs(sortPackagesAvailableFirst(p));
    setTotal(p.length);
  };

  /** Vi global (san conduceId): yon paj sèlman, filtre + pagine KOTE SÈVÈ a. */
  const fetchServerPage = async (pageNum: number) => {
    setLoadingPage(true);
    try {
      const { rows, total: t } = await getPackagesPage({
        search: debouncedSearch, matchingClientCodes, clientCodes: directClientCodes, status,
        source: (source as any) || "", dateF, invoiceState: invoiceF as any,
        verifiedState: verifiedF as any, specialState: specialF as any,
        minWeight: minWeight ? Number(minWeight) : undefined, maxWeight: maxWeight ? Number(maxWeight) : undefined,
        includeArchived: showArchived, conduceId: conduceId || conduceF
      }, pageNum, PER_PAGE);
      setPkgs(sortPackagesAvailableFirst(rows));
      setTotal(t);
    } catch (e: any) {
      setNotice("Erè bazdone: " + e.message);
    } finally { setLoadingPage(false); }
  };

  /** Rechaje done yo apre yon aksyon (fakti, elatriye) — respekte mòd aktyèl la. */
  const [statusCounts, setStatusCounts] = useState<Record<string, number> | null>(null);
  const loadStatusCounts = () => {
    if (conduceId) return;
    getPackageStatusCounts(STATUS_CHIPS.map((c) => c.status), showArchived).then(setStatusCounts).catch(() => {});
  };
  /* eslint-disable-next-line react-hooks/exhaustive-deps */
  useEffect(() => { loadStatusCounts(); }, [showArchived, conduceId]);
  const refresh = async () => { loadStatusCounts(); return fullyLoaded ? load() : fetchServerPage(page); };

  /** Sou demand: chaje TOUT rezilta ki matche filtè yo, seleksyone yo, pou bulk actions sou anpil paj. */
  const loadAllForSelection = async () => {
    setLoadingPage(true);
    try {
      const rows = await getAllPackagesMatching({
        search: debouncedSearch, matchingClientCodes, clientCodes: directClientCodes, status,
        source: (source as any) || "", dateF, invoiceState: invoiceF as any,
        verifiedState: verifiedF as any, specialState: specialF as any,
        minWeight: minWeight ? Number(minWeight) : undefined, maxWeight: maxWeight ? Number(maxWeight) : undefined,
        includeArchived: showArchived, conduceId: conduceId || conduceF
      }, 3000);
      setPkgs(sortPackagesAvailableFirst(rows));
      sel.add(rows.map(snap));
      setTotal(rows.length);
      setFullyLoaded(true);
      setLoadedFilterSignature(filterSignature);
      setPage(1);
      setNotice(`${rows.length} colis chargés et sélectionnés.`);
    } catch (e: any) {
      setNotice("Erè chargement: " + e.message);
    } finally { setLoadingPage(false); }
  };

  // Chajman inisyal: vi Conduce (bounded) chaje tout dirèk; vi global chaje premye paj sèvè a.
  useEffect(() => {
    (async () => {
      try {
        await loadSide();
        if (fullyLoaded) {
          const p = await getPackages(undefined, showArchived, conduceId);
          setPkgs(sortPackagesAvailableFirst(p));
          setTotal(p.length);
        } else {
          await fetchServerPage(1);
        }
      } catch (e: any) { setNotice("Erè bazdone: " + e.message); }
    })();
    /* eslint-disable-next-line */
  }, [showArchived, conduceId]);

  // Vi global sèlman: chak fwa filtè/paj chanje, rechèch KOTE SÈVÈ a (san rechaje tout done yo).
  useEffect(() => {
    if (fullyLoaded) return;
    fetchServerPage(page);
    /* eslint-disable-next-line */
  }, [fullyLoaded, page, status, source, dateF, cityF, customerF, conduceF, invoiceF, verifiedF, specialF, minWeight, maxWeight, debouncedSearch, matchingClientCodes, directClientCodes]);

  // Yon filtè ki chanje apre "tout seleksyone" dwe relanse rechèch nan baz la.
  // Sa pwoteje kont yon lis ansyen ki ta ka kache lòt koli yo.
  useEffect(() => {
    if (!conduceId && fullyLoaded && loadedFilterSignature && loadedFilterSignature !== filterSignature) {
      setFullyLoaded(false);
      setLoadedFilterSignature(null);
      setPage(1);
    }
  }, [conduceId, fullyLoaded, loadedFilterSignature, filterSignature]);

  /** Lis statut ki egziste toutbon (pou filtre a) — san Livré, ki rete nan Historique */
  const statusOptions = useMemo(() => {
    const set = new Set<string>(INTERNAL_STATUSES.filter((s) => s !== "Livré"));
    pkgs.filter((p) => p.status !== "Livré").forEach((p) => set.add(p.status));
    set.add("Facturé");
    return Array.from(set);
  }, [pkgs]);

  const filtered = useMemo(() => {
    // Vi global paginée (sèvè a): pkgs se DEJA sèlman paj aktyèl la, filtre+triye kote sèvè a.
    if (!fullyLoaded) return sortPackagesAvailableFirst(pkgs);
    const q = search.trim().toLowerCase();
    // Tracking/Guía tape : montre koli a menm si l livré, facturé oswa archivé.
    const byCode = isTrackingSearch(search);
    const matching = pkgs
      // Koli livré yo pa parèt isit la — yo rete nan Historique (anyen pa efase)
      // V8.5: koli Facturé yo kite lis aktif la — yo nan Historique
      .filter((p) => byCode || (p.status !== "Livré" && p.status !== "Facturé"))
      .filter((p) => {
        if (!showArchived && p.archived && !byCode) return false;
        if (status && p.status !== status) return false;
        if (source && !pkgSources(p).includes(source as SrcKey)) return false;
        if (dateF && !p.created_date.includes(dateF)) return false;
        if (cityF && tarifMap.get(p.customer_code)?.ville?.name !== cityF) return false;
        if (customerF && p.customer_code !== customerF) return false;
        if (conduceF && p.conduce_id !== conduceF) return false;
        if (invoiceF === "invoiced" && !p.invoice_id) return false;
        if (invoiceF === "not_invoiced" && p.invoice_id) return false;
        if (verifiedF === "verified" && !p.verified) return false;
        if (verifiedF === "not_verified" && p.verified) return false;
        const special = specialPackageInfo(p).isSpecial;
        if (specialF === "special" && !special) return false;
        if (specialF === "regular" && special) return false;
        if (minWeight && (Number(p.weight) || 0) < Number(minWeight)) return false;
        if (maxWeight && (Number(p.weight) || 0) > Number(maxWeight)) return false;
        if (!q) return true;
        // Rechèch avanse an tan reyèl: tracking, kòd, non, telefòn kliyan, vil kliyan
        const info = tarifMap.get(p.customer_code);
        return p.tracking_number.toLowerCase().includes(q)
          || p.customer_code.toLowerCase().includes(q)
          || p.customer_name.toLowerCase().includes(q)
          || (info?.fullname ?? "").toLowerCase().includes(q)
          || (info?.phone ?? "").toLowerCase().includes(q)
          || (info?.ville?.name ?? "").toLowerCase().includes(q);
      });
    // Koli Disponib yo toujou an premye. Nan chak gwoup, dènye koli yo rete anlè.
    return sortPackagesAvailableFirst(matching);
  }, [pkgs, search, status, source, dateF, cityF, customerF, conduceF, invoiceF, verifiedF, specialF, minWeight, maxWeight, showArchived, tarifMap, fullyLoaded]);

  const pages = fullyLoaded
    ? Math.max(1, Math.ceil(filtered.length / PER_PAGE))
    : Math.max(1, Math.ceil(total / PER_PAGE));
  const pageRows = fullyLoaded ? filtered.slice((page - 1) * PER_PAGE, page * PER_PAGE) : filtered;
  // Kenbe panèl seleksyon an enfòme ak dènye detay koli ki chaje yo
  useEffect(() => { if (pkgs.length) sel.hydrate(pkgs.map(snap)); /* eslint-disable-next-line */ }, [pkgs]);
  useEffect(() => { setPage(1); }, [search, status, source, dateF, cityF, customerF, conduceF, invoiceF, verifiedF, specialF, minWeight, maxWeight]);

  // ===== SÉLECTION GLOBALE (pataje ak tout sistèm nan) =====
  // Rechèch/filtè/paj/Conduce PA efase seleksyon an. Aksyon yo travay sou
  // koli seleksyone ki chaje kounye a; sa ki nan lòt paj rete seleksyone.
  const selectedAll = pkgs.filter((p) => sel.has(p.id));                        // Bon de Remise / Statut
  const selected = selectedAll.filter((p) => p.status === "Disponible");        // Facturation
  const toggle = (id: string) => {
    const p = pkgs.find((x) => x.id === id);
    if (p) sel.toggle(snap(p));
  };
  const toggleAll = (checked: boolean) => sel.setMany(pageRows.map(snap), checked);
  const filteredSelectedCount = filtered.filter((p) => sel.has(p.id)).length;
  const allFilteredSelected = filtered.length > 0 && filtered.every((p) => sel.has(p.id));
  const selectAllFiltered = () => {
    if (!fullyLoaded) { void loadAllForSelection(); return; }
    sel.setMany(filtered.map(snap), !allFilteredSelected);
  };
  const clearFilters = () => {
    setSearch(""); setStatus(""); setSource(""); setDateF(""); setCityF(""); setCustomerF("");
    setConduceF(""); setInvoiceF(""); setVerifiedF(""); setSpecialF(""); setMinWeight(""); setMaxWeight("");
  };
  /** Ouvri lis reyèl koli espesyal yo; pa rete sou yon senp kantite. */
  const showSpecialPackages = () => {
    setSpecialF("special");
    setPage(1);
    window.setTimeout(() => document.getElementById("packages-results")?.scrollIntoView({ behavior: "smooth", block: "start" }), 0);
  };
  const specialRows = useMemo(() => filtered.filter((p) => specialPackageInfo(p).isSpecial), [filtered]);
  const specialCount = specialF === "special"
    ? (fullyLoaded ? specialRows.length : total)
    : specialRows.length;
  const cityOptions = useMemo(() => Array.from(new Set(Array.from(tarifMap.values()).map((info) => info.ville?.name).filter(Boolean) as string[]))
    .sort((a, b) => a.localeCompare(b)).map((value) => ({ value, label: value })), [tarifMap]);
  const customerOptions = useMemo(() => Array.from(tarifMap.keys()).sort((a, b) => a.localeCompare(b)).map((value) => ({ value, label: value })), [tarifMap]);
  // Nimewo Conduce pa koli — pou jwenn vit koli ki rive men ki poko « Disponible ».
  const conduceNumberById = useMemo(() => new Map(conduces.map((conduce) => [conduce.id, conduce.conduce_number])), [conduces]);
  const conduceOf = (p: { conduce_id?: string | null }) => (p.conduce_id ? conduceNumberById.get(p.conduce_id) ?? "" : "");
  const conduceOptions = useMemo(() => conduces.map((conduce) => ({ value: conduce.id, label: `Conduce ${conduce.conduce_number}` })), [conduces]);

  /**
   * Admin SÈLMAN: mete menm statut la sou tout koli ki make yo.
   * "Reçu à Miami" ak "Disponible" voye yon email otomatik bay chak kliyan konsène
   * (si kliyan an gen imèl epi RESEND_API_KEY konfigire nan Vercel).
   */
  const appliquerStatut = async () => {
    if (!bulkStatus || !selectedAll.length) return;
    // "Facturé" -> "Disponible" = koreksyon erè: detache fakti a kòrèkteman
    const factures = selectedAll.filter((p) => p.status === "Facturé");
    if (bulkStatus === "Disponible" && factures.length) {
      if (!confirm(
        `${factures.length} colis déjà facturé(s) vont être retirés de leur facture.\n\n` +
        `➜ Ils redeviendront « Disponible » et pourront être refacturés.\n` +
        `➜ La facture sera recalculée ou supprimée si elle devient vide.\n` +
        `➜ Opération enregistrée dans l'audit.`
      )) return;
      setBusy(true);
      try {
        const r = await detachPackagesFromInvoice(factures.map((p) => p.id));
        if (!r.ok) { setNotice("Erè: " + (r.reason ?? "inconnue")); return; }
        setNotice(`✅ ${r.detached} colis remis en « Disponible » · rien n'est supprimé, ils restent dans le système.` +
          (r.invoicesDeleted ? ` ${r.invoicesDeleted} facture(s) vide(s) supprimée(s).` : ""));
        // GAD: si yon filtè "Statut" aktif t ap kache koli nou fèk chanje yo,
        // chanje filtè a pou yo rete VIZIB — yo pa dwe sanble disparèt.
        if (status && status !== "Disponible") setStatus("Disponible");
        await refresh();
      } catch (e: any) {
        setNotice("Erè: " + (e?.message ?? String(e)));
      } finally { setBusy(false); }
      return;
    }
    // Un colis « Facturé » ne peut que redevenir « Disponible » (correction) ou être remis (« Livré »).
    const targets = selectedAll.filter((p) => p.status !== "Facturé" || bulkStatus === "Livré");
    if (!targets.length) { setNotice("Koli Facturé yo ka sèlman pase « Disponible » oswa « Livré »."); return; }
    // Un seul client + administrateur : même fenêtre de remise que le point de retrait
    // (facture automatique, argent reçu, reste en solde). Plusieurs clients : correction de statut.
    if (bulkStatus === "Livré" && role === "admin" && new Set(targets.map((p) => p.customer_code)).size === 1 && targets.every((p) => p.status === "Disponible" || p.status === "Facturé")) {
      setDeliverPkgs(targets as Pkg[]);
      return;
    }
    setBusy(true);
    try {
      setRemiseTickets([]);
      if (bulkStatus === "Livré") {
        // Une remise = un client : chaque client reçoit son propre ticket de remise.
        const byCustomer = new Map<string, string[]>();
        targets.forEach((p) => byCustomer.set(p.customer_code, [...(byCustomer.get(p.customer_code) ?? []), p.id]));
        const tickets: { code: string; packageId: string; count: number }[] = [];
        for (const [code, ids] of Array.from(byCustomer.entries())) {
          await setPackagesStatus(ids, bulkStatus);
          tickets.push({ code, packageId: ids[0], count: ids.length });
        }
        setRemiseTickets(tickets);
        // Ticket facultatif pour l'administration : une seule remise = on demande tout de suite ;
        // plusieurs clients = la barre « Tickets de remise à imprimer » ci-dessous (un bouton par client).
        if (tickets.length === 1 && confirm(`Remise enregistrée (${tickets[0].count} colis).\n\nSortir le ticket de remise maintenant ?`)) {
          setTicketPackageId(tickets[0].packageId);
        }
      } else {
        await setPackagesStatus(targets.map((p) => p.id), bulkStatus);
      }
      await logAction("Changement Statut", `${targets.length} colis → ${bulkStatus}`, "", targets[0]?.customer_code ?? "");
      setPkgs((prev) => prev.map((p) =>
        targets.some((t) => t.id === p.id) ? { ...p, status: bulkStatus } : p));

      // GAD: si yon filtè "Statut" aktif t ap kache koli nou fèk chanje yo,
      // chanje filtè a pou yo rete VIZIB nan tablo a — pa janm sanble disparèt.
      if (status && status !== bulkStatus) setStatus(bulkStatus);

      let mailInfo = "";
      if (bulkStatus === "Reçu à Miami" || bulkStatus === "Disponible") {
        const type = bulkStatus === "Reçu à Miami" ? "recu_miami" : "disponible";
        const byClient = new Map<string, Pkg[]>();
        targets.forEach((p) => {
          const arr = byClient.get(p.customer_code) ?? [];
          arr.push(p); byClient.set(p.customer_code, arr);
        });
        let sent = 0, noEmail = 0, pushed = 0;
        const problems: string[] = [];
        for (const [code, list] of Array.from(byClient.entries())) {
          const info = tarifMap.get(code);
          if (!code) continue;
          // Un client sans email reçoit quand même l'alerte sur son téléphone :
          // le serveur envoie le push et ignore seulement l'email.
          if (!info?.email) noEmail++;
          try {
            const j = await notifyEmail({
              type,
              client: { name: info?.fullname || list[0].customer_name, code, ville: info?.ville?.name ?? "", email: info?.email || undefined },
              packages: list.map((p) => ({
                tracking_number: p.tracking_number,
                tracking_manual: p.tracking_manual,
                content: p.content,
                weight: p.weight,
                fournisseur: p.mcpack_data?.["Proveedor"] ?? p.mcpack_data?.["proveedor"] ?? ""
              }))
            });
            pushed += j.pushSent ?? 0;
            if (j.ok) sent++;
            else if (info?.email) problems.push(`${code}: ${j.reason ?? j.error ?? "erè enkoni"}`);
          } catch (err: any) { problems.push(`${code}: ${err?.message ?? "erè rezo"}`); }
        }
        mailInfo = ` Courriel et notification : ${sent} client(s) en file d'attente, envoi automatique sous 2 minutes${noEmail ? ` (${noEmail} sans courriel : notification téléphone seulement)` : ""}.` +
          (problems.length ? ` ⚠️ ${problems.slice(0, 2).join(" | ").slice(0, 300)}` : "");
        // Tras dirab: si imèl echwe, kite yon antre nan Journal (toast la disparèt)
        if (problems.length) {
          await logAction("Notification courriel échouée",
            `${bulkStatus} · ${sent} envoyé(s), ${problems.length} échec(s): ${problems.join(" | ").slice(0, 400)}`,
            "", "");
        }
      }
      setNotice(`✅ ${targets.length} colis passés à "${bulkStatus}" · rien n'est supprimé, ils restent dans le système.` + mailInfo);
      setBulkStatus("");
    } catch (e: any) { setNotice("Erè: " + e.message); }
    finally { setBusy(false); }
  };

  /** Bouton rapid liy pa liy: "Disponible" san email (bulk la pi wo a sèvi ak email). */
  const marquerDisponibleRapide = async (p: Pkg) => {
    setBusyId(p.id);
    try {
      await setPackagesStatus([p.id], "Disponible");
      setPkgs((prev) => prev.map((x) => x.id === p.id ? { ...x, status: "Disponible" } : x));
      // GAD: menm pwoteksyon ak bulk la — si yon filtè Statut aktif ap kache
      // koli a kounye a, chanje filtè a pou l rete vizib.
      if (status && status !== "Disponible") setStatus("Disponible");
    } catch (e: any) {
      setNotice("Erè: " + (e?.message ?? String(e)));
    } finally { setBusyId(null); }
  };

  /** Bon de remise: lis koli w ap voye bay ajan yo nan lòt vil */
  const bonRemise = async () => {
    if (!selectedAll.length) return;
    const conduceIds = Array.from(new Set(selectedAll
      .map((p) => String(p.conduce_id ?? "").trim())
      .filter(Boolean)));
    const destinations = Array.from(new Set(selectedAll
      .map((p) => String(tarifMap.get(p.customer_code)?.ville?.name ?? "").trim())
      .filter(Boolean)));
    let recordId = "";
    setBusy(true);
    try {
      // Yon Bon se pou yon sèl point de retrait. Si seleksyon an gen plizyè
      // vil, admin an dwe separe yo pou chak ajan resevwa sèlman pwòp lis li.
      if (destinations.length !== 1) {
        throw new Error(destinations.length
          ? "Sélection plusieurs villes : créez un Bon de remise séparé pour chaque ville."
          : "Ville de destination introuvable. Créez ce Bon depuis la page Bon de remise et choisissez la ville.");
      }
      const destination = destinations[0];
      const bonNumber = createBonRemiseNumber();
      // Menm gad ak paj Bon de remise la: si yon Conduce te deja sou yon bon,
      // constraint bazdone a bloke yon dezyèm PDF menm si ekran sa a louvri.
      if (conduceIds.length) {
        const record = await createBonRemiseRecord({
          bonNumber, packageIds: selectedAll.map((p) => p.id), conduceIds, packageCount: selectedAll.length, destination, who: staffName,
        });
        recordId = record.id;
      }
      const pdf = await generateBonRemise(selectedAll, tarifMap, { number: bonNumber, destination });
      let archiveWarning = "";
      if (recordId) {
        try { await saveBonRemisePdf(recordId, pdf.blob, pdf.filename); }
        catch { archiveWarning = " PDF telechaje, men achiv sekirize a pa rive anrejistre."; }
      }
      setNotice(`Bon de remise créé (${selectedAll.length} colis) · PDF telechaje.${archiveWarning}`);
    } catch (e: any) {
      if (recordId) await deleteBonRemiseRecord(recordId).catch(() => undefined);
      setNotice("Erè: " + e.message);
    } finally { setBusy(false); }
  };

  /** Modifikasyon manyèl: chanje fakti aktyèl la sèlman, PA tarif Paramètres yo */
  const savePrice = async (p: Pkg, priceUsd: number, taxUsd: number) => {
    setPkgs((prev) => prev.map((x) => (x.id === p.id ? {
      ...x, price_usd: priceUsd, tax_usd: taxUsd, total_usd: round2(priceUsd + taxUsd),
      price_htg: round2(priceUsd * rate), tax_htg: round2(taxUsd * rate),
      total_htg: round2((priceUsd + taxUsd) * rate)
    } : x)));
    try { await updatePackagePrice(p.id, priceUsd, taxUsd, rate); }
    catch (e: any) { setNotice("Erè sauvegarde prix: " + e.message); }
  };

  const applyTarif = async () => {
    setBusy(true);
    try {
      const targets = selected.length ? selected : filtered.filter((p) => p.status === "Disponible");
      let n = 0, sans = 0;
      let speciaux = 0;
      for (const p of targets) {
        // Colis spécial : jamais de tarif automatique, le prix se met à la main sur la facture.
        if (specialPackageInfo(p).isSpecial) { speciaux++; continue; }
        const info = tarifMap.get(p.customer_code);
        const r = info ? computePrice(p.weight, info.account_type, info.ville) : null;
        if (r) { await savePrice(p, r.price, Number(p.tax_usd) || 0); n++; } else sans++;
      }
      setNotice(
        `Tarification appliquée sur ${n} colis${selected.length ? " sélectionnés" : " disponibles"}.` +
        (sans ? ` ${sans} colis ignoré(s): kliyan san vil aktif oswa ki pa nan bazdone a.` : "") +
        (speciaux ? ` ${speciaux} colis spécial(aux) sans tarif automatique : prix à saisir sur la facture.` : "")
      );
    } finally { setBusy(false); }
  };

  /** Ouvri fenèt fakti pataje a (menm workflow ak tout lòt paj). */
  const [invClient, setInvClient] = useState<Client | null>(null);

  const saveManualSpecial = async (kind: ManualSpecialPackageKind, note: string, price: number | null) => {
    if (!specialEditor) return;
    setBusy(true);
    try {
      const metadata = await markPackageSpecial(specialEditor.id, kind, note, staffName);
      setPkgs((previous) => previous.map((pkg) => pkg.id === specialEditor.id ? { ...pkg, mcpack_data: metadata } : pkg));
      // Prix saisi dans la même fenêtre (administrateur) : enregistré tout de suite.
      let priceNote = "";
      if (price !== null) {
        try {
          const n = await setSpecialPackagePrice([specialEditor.id], price);
          priceNote = n ? ` · prix ${usd(price)}` : " · prix NON enregistré (colis déjà facturé ou remis)";
        } catch (error: any) {
          priceNote = ` · prix NON enregistré : ${error?.message ?? "erreur"}`;
        }
      } else {
        const kept = specialPriceOf({ mcpack_data: metadata });
        priceNote = kept !== null ? ` · prix ${usd(kept)}` : ". Le prix sera demandé lors de la facturation";
      }
      setNotice(`Colis ${specialEditor.tracking_number} marqué spécial · ${kind}${priceNote}.`);
      setSpecialEditor(null);
      void refresh();
    } catch (error: any) {
      setNotice("Erreur : " + (error?.message ?? "impossible de marquer ce colis."));
    } finally { setBusy(false); }
  };

  const ouvriFacture = async () => {
    if (!selected.length) return;
    const code = selected[0].customer_code;
    if (!selected.every((p) => p.customer_code === code)) {
      setNotice("Tout koli ki make yo dwe pou menm kliyan an."); return;
    }
    setBusy(true);
    try {
      const client = await getClient(code);
      if (!client) { setNotice(`Client "${code}" pa nan bazdone a.`); return; }
      setInvClient(client);
    } finally { setBusy(false); }
  };

  /** EFASE NÈT (admin) — pou done kraze ki bloke. Koli a ka re-enpòte apre via Extension/Conduce. */
  const supprimerDefinitif = async (p: Pkg) => {
    if (!confirm(
      `⚠️ SUPPRIMER DÉFINITIVEMENT ce colis ?\n\n` +
      `Tracking ID : ${p.tracking_number}\n` +
      `Client : ${p.customer_code} · ${p.customer_name}\n` +
      `Statut : ${p.status}\n\n` +
      `➜ Le colis sera retiré de TOUT le système.\n` +
      `➜ Sa ligne de facture sera retirée ; la facture sera recalculée ou supprimée si vide.\n` +
      `➜ CETTE ACTION EST IRRÉVERSIBLE.\n\n` +
      `Vous pourrez le réimporter depuis MCPACK.`
    )) return;
    if (!confirm(`Dernière confirmation · supprimer ${p.tracking_number} définitivement ?`)) return;
    setBusy(true); setBusyId(p.id);
    try {
      const r = await hardDeletePackage(p.id);
      if (!r.ok) { setNotice("Erè: " + (r.reason ?? "inconnue")); return; }
      setNotice(`🗑 Colis ${p.tracking_number} supprimé définitivement` +
        (r.invoiceDeleted ? " · facture devenue vide supprimée." : "."));
      setPkgs((prev) => prev.filter((x) => x.id !== p.id));
    } catch (e: any) {
      setNotice("Erè: " + (e?.message ?? String(e)));
    } finally { setBusy(false); setBusyId(null); }
  };

  const archive = async (p: Pkg) => {
    if (!confirm(`Archiver le colis ${p.tracking_number}?

Les données restent dans la base. Il n'apparaîtra plus dans la liste active.`)) return;
    setBusyId(p.id);
    try {
      await archivePackage(p.id, staffName);
      await logAction("Archivage colis", p.tracking_number, p.tracking_number, p.customer_code);
      setPkgs((prev) => showArchived
        ? prev.map((x) => x.id === p.id ? { ...x, archived: true } : x)
        : prev.filter((x) => x.id !== p.id));
    } catch (e: any) { setNotice("Erè archivage: " + e.message); }
    finally { setBusyId(null); }
  };
  const restore = async (p: Pkg) => {
    setBusyId(p.id);
    try {
      await unarchivePackage(p.id);
      await logAction("Restauration colis", p.tracking_number, p.tracking_number, p.customer_code);
      setPkgs((prev) => prev.map((x) => x.id === p.id ? { ...x, archived: false } : x));
    } catch (e: any) { setNotice("Erè restauration: " + e.message); }
    finally { setBusyId(null); }
  };

  /** Koreksyon Tracking Number — ADMIN sèlman, ak audit log (pwen #3) */
  const correctTracking = async (p: Pkg) => {
    const nv = window.prompt(
      `Correction Tracking Number · ${p.tracking_number}\n` +
      `Ancien: ${p.tracking_manual}\n\n` +
      `⚠️ Cette correction sera enregistrée dans l'audit.\n\nNouveau Tracking Number :`,
      p.tracking_manual
    );
    if (nv === null) return;
    const v = nv.trim();
    if (!v || v === p.tracking_manual) return;
    setBusyId(p.id);
    try {
      await saveTrackingManual(p.id, v);
      await logAction("Correction Tracking Number",
        `${p.tracking_manual} → ${v}`, p.tracking_number, p.customer_code);
      setPkgs((prev) => prev.map((x) => x.id === p.id ? { ...x, tracking_manual: v } : x));
      setNotice("Tracking Number corrigé.");
    } catch (er: any) { setNotice("Erè koreksyon: " + er.message); }
    finally { setBusyId(null); }
  };

  const tp = selected.reduce((s, p) => s + p.price_usd, 0);
  const tt = selected.reduce((s, p) => s + p.tax_usd, 0);
  const allChecked = pageRows.length > 0 && pageRows.every((p) => sel.has(p.id));


  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between flex-wrap gap-3">
        {!hideHeader && (
          <PageHeader title="Expéditions" />
        )}
        <div className="flex gap-2 flex-wrap">
          <button
            className={`btn ${showArchived ? "btn-brand" : "btn-ghost"}`}
            onClick={() => setShowArchived((v) => !v)}
            title="Afficher les colis archivés">
            <Archive size={15} /> {showArchived ? "Archivés" : "Actifs"}
          </button>
          <RefreshButton onRefresh={() => { setAgeAlertKey((k) => k + 1); return refresh(); }} />
        </div>
      </div>

      {!conduceId && (
        <div className="flex flex-wrap items-center gap-2" aria-label="Colis par statut">
          {STATUS_CHIPS.map((c) => {
            const n = statusCounts?.[c.status];
            const active = status === c.status;
            const inner = (
              <>
                <span className={`h-2 w-2 rounded-full ${c.dot}`} aria-hidden="true" />
                <span>{c.label}</span>
                <span className="rounded-md bg-white/70 px-1.5 font-extrabold tabular-nums">{n == null ? "…" : n}</span>
              </>
            );
            const cls = `inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold ring-1 transition ${c.cls} ${
              active ? "ring-2 !ring-navy shadow-sm" : "hover:shadow-sm"}`;
            // Les livrés vivent dans l'Historique (la liste Packages ne les montre pas).
            return c.status === "Livré"
              ? <Link key={c.status} href="/historique" className={cls} title="Voir les colis livrés dans l'Historique">{inner}</Link>
              : <button key={c.status} type="button" className={cls} aria-pressed={active}
                  onClick={() => setStatus(active ? "" : c.status)} title={`Afficher seulement : ${c.status}`}>{inner}</button>;
          })}
          {status && (
            <button type="button" onClick={() => setStatus("")}
              className="inline-flex h-8 items-center rounded-lg bg-navy px-3 text-xs font-bold text-white hover:bg-navy-light">
              Voir tout
            </button>
          )}
        </div>
      )}

      {!conduceId && <StaleParcelsAlert refreshKey={ageAlertKey} onPick={(t) => { setSearch(t); setPage(1); }} />}

      <FilterConsole query={search} onQueryChange={setSearch} queryPlaceholder="Tracking, code, nom, téléphone, ville, contenu…"
        resultCount={fullyLoaded ? filtered.length : total} onClear={clearFilters}
        selection={{ selectedCount: filteredSelectedCount, allSelected: allFilteredSelected, onToggleAll: selectAllFiltered, label: fullyLoaded ? "Sélectionner les colis filtrés" : `Charger et sélectionner les ${total} résultats`, disabled: loadingPage || (!fullyLoaded && !total) }}
        fields={[
          { key: "status", label: "Statut", type: "select", value: status, onChange: setStatus, options: statusOptions.map((value) => ({ value, label: value })) },
          { key: "source", label: "Provenance", type: "select", value: source, onChange: setSource, options: [{ value: "caribe", label: "Caribe Tours" }, { value: "facture", label: "Facture" }, { value: "extension", label: "Extension MCPACK" }] },
          { key: "city", label: "Ville", type: "select", value: cityF, onChange: setCityF, options: cityOptions },
          { key: "client", label: "Code client", type: "select", value: customerF, onChange: setCustomerF, options: customerOptions },
          { key: "conduce", label: "Conduce", type: "select", value: conduceF, onChange: setConduceF, options: conduceOptions },
          { key: "date", label: "Date", type: "text", value: dateF, onChange: setDateF, placeholder: "2026-09" },
          { key: "invoice", label: "Facture client", type: "select", value: invoiceF, onChange: setInvoiceF, options: [{ value: "invoiced", label: "Déjà facturé" }, { value: "not_invoiced", label: "Non facturé" }] },
          { key: "verified", label: "Vérification", type: "select", value: verifiedF, onChange: setVerifiedF, options: [{ value: "verified", label: "Vérifié" }, { value: "not_verified", label: "Non vérifié" }] },
          { key: "special", label: "Colis spécial", type: "select", value: specialF, onChange: setSpecialF, options: [{ value: "special", label: "Spécial" }, { value: "regular", label: "Normal" }] },
          { key: "minWeight", label: "Poids min. (lb)", type: "number", value: minWeight, onChange: setMinWeight, min: 0, step: 0.01 },
          { key: "maxWeight", label: "Poids max. (lb)", type: "number", value: maxWeight, onChange: setMaxWeight, min: 0, step: 0.01 },
        ]} />

      {/* Yon siy oswa yon kantite pa sifi: seksyon sa a mennen dirèk sou koli
          yo ak sou editè a, ak nòt ki eksplike poukisa Excel te make yo. */}
      <section id="colis-speciaux" className="overflow-hidden rounded-2xl border border-amber-200 bg-amber-50/70">
        <button type="button" onClick={showSpecialPackages}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-amber-100/70">
          <span className="flex min-w-0 items-center gap-3">
            <span className="rounded-xl bg-amber-200 p-2 text-amber-900"><Sparkles size={18} /></span>
            <span className="min-w-0">
              <span className="block text-sm font-extrabold text-amber-950">Colis spéciaux</span>
              <span className="block text-xs text-amber-800">Afficher les colis détectés et modifier chacun au besoin.</span>
            </span>
          </span>
          <span className="shrink-0 rounded-full bg-white px-2.5 py-1 text-xs font-extrabold text-amber-900 shadow-sm">
            {specialF === "special" ? `${specialCount} affiché${specialCount > 1 ? "s" : ""}` : "Afficher"}
          </span>
        </button>

        {specialF === "special" && (
          <div className="border-t border-amber-200 bg-white px-4 py-3">
            {specialRows.length ? (
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {specialRows.map((p) => {
                  const special = specialPackageInfo(p);
                  const detectedReason = special.importedReason || (special.source !== "manual" ? special.reason : "");
                  return (
                    <button key={p.id} type="button" onClick={() => setSpecialEditor(p)}
                      className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-left transition hover:border-amber-400 hover:bg-amber-100 focus:outline-none focus:ring-2 focus:ring-amber-400">
                      <span className="flex items-start justify-between gap-2">
                        <span className="min-w-0">
                          <span className="block truncate font-mono text-xs font-extrabold text-navy">* {p.tracking_number}</span>
                          <span className="mt-0.5 block truncate text-[11px] text-slate-600">{p.customer_code} · {p.customer_name || "Client"}</span>
                        </span>
                        <span className="shrink-0 text-[11px] font-bold text-amber-900 underline">{p.invoice_id ? "Détails" : "Modifier"}</span>
                      </span>
                      {detectedReason && <span className="mt-2 block line-clamp-2 text-xs text-amber-900"><b>Note détectée :</b> {detectedReason}</span>}
                      {special.source === "manual" && <span className="mt-1 block line-clamp-1 text-[11px] text-slate-600">Modification STANDA : {special.reason}</span>}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="text-sm text-mute">Aucun colis spécial ne correspond aux autres filtres actuels.</p>
            )}
          </div>
        )}
      </section>

      {!fullyLoaded && (
        <div className="flex items-center justify-between flex-wrap gap-2 text-xs text-mute -mt-2">
          <span>{loadingPage ? "Chargement…" : `${total} colis correspondant aux filtres`}</span>
          {total > PER_PAGE && (
            <button className="text-navy hover:underline font-semibold" onClick={loadAllForSelection} disabled={loadingPage}>
              Charger tous les résultats ({total}) pour sélection globale
            </button>
          )}
        </div>
      )}

      <div className="flex items-center gap-4 text-xs text-mute px-1">
        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-emerald-100 border border-emerald-300 inline-block" /> 🟢 Reçu chez MCPACK</span>
        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-white border border-line inline-block" /> ⚪ En attente de réception</span>
      </div>
      <div id="packages-results" className="card overflow-x-auto">
        <table className="w-full text-xs">
          <thead><tr>
            <th className="thc"><input type="checkbox" checked={allChecked} onChange={(e) => toggleAll(e.target.checked)} /></th>
            {["Code", "Nom du client", "Ville", "Tracking ID", "Tracking Number", "Lb", "Content", "Price $", "Total $", "Total HTG",
              ...(hideHeader ? [] : ["Source"]), "Status", "Créé", ""]
              .map((h) => <th key={h} className="thc">{h}</th>)}
          </tr></thead>
          <tbody>
            {pageRows.length === 0 ? (
              <tr><td colSpan={hideHeader ? 14 : 15} className="text-center py-10 text-mute">
                Aucun colis. Utilisez <a href="/sync" className="text-navy underline font-semibold">Synchronisation MCPACK</a>.
              </td></tr>
            ) : pageRows.map((p, i) => {
              const special = specialPackageInfo(p);
              return (
              <tr key={p.id} className={`${p.received_at ? "!bg-emerald-50" : i % 2 ? "bg-mist" : ""} ${sel.has(p.id) ? "!bg-blue-50" : ""}`}
                title={p.received_at ? `Reçu chez MCPACK · ${p.received_method}` : "En attente de réception"}>
                <td className="tdc">
                  <input type="checkbox" checked={sel.has(p.id)} onChange={() => toggle(p.id)} />
                </td>
                <td className="tdc font-bold whitespace-nowrap">
                  <Link href={withReturnTo(`/clients/${encodeURIComponent(p.customer_code)}`, pathname)}
                    className="text-navy hover:underline" title="Ouvri dosye kliyan an">
                    {p.customer_code}
                  </Link>
                </td>
                <td className="tdc max-w-[110px] truncate" title={p.customer_name}>
                  <Link href={withReturnTo(`/clients/${encodeURIComponent(p.customer_code)}`, pathname)}
                    className="hover:text-navy hover:underline">
                    {p.customer_name}
                  </Link>
                </td>
                <td className="tdc max-w-[80px] truncate" title={tarifMap.get(p.customer_code)?.ville?.name ?? ""}>
                  {tarifMap.get(p.customer_code)?.ville?.name ?? <span className="text-amber-600">·</span>}
                </td>
                <td className="tdc font-mono text-[11px] whitespace-nowrap cursor-help"
                  onMouseEnter={(e) => showTip(p, e)}
                  onMouseMove={(e) => showTip(p, e)}
                  onMouseLeave={() => setHover(null)}>
                  {special.isSpecial && <span className="mr-1 font-black text-amber-700" title="Colis spécial">*</span>}{p.tracking_number}
                  {conduceOf(p)
                    ? <span className="mt-0.5 block font-sans text-[10px] font-bold text-violet-700">Conduce {conduceOf(p)}</span>
                    : <span className="mt-0.5 block font-sans text-[10px] text-slate-400">Sans manifeste</span>}
                </td>
                <td className="tdc">
                  {!p.tracking_manual ? (
                    // Vid: pèmèt premye antre (yon sèl fwa)
                    <input type="text" defaultValue=""
                      placeholder="·" title="Tracking Number"
                      className="input !w-24 !py-0.5 !px-1 !text-[11px] font-mono"
                      onBlur={(e) => {
                        const v = e.target.value.trim();
                        if (!v) return;
                        saveTrackingManual(p.id, v).then(() => {
                          logAction("Ajout Tracking Number", `${p.tracking_number} → ${v}`, p.tracking_number, p.customer_code);
                          setPkgs((prev) => prev.map((x) => x.id === p.id ? { ...x, tracking_manual: v } : x));
                        }).catch((er: any) => setNotice("Erè tracking: " + er.message));
                      }} />
                  ) : (
                    // Genyen valè: fèmen (read-only) — admin ka korije ak audit
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] whitespace-nowrap cursor-help"
                      onMouseEnter={(e) => showTip(p, e)}
                      onMouseMove={(e) => showTip(p, e)}
                      onMouseLeave={() => setHover(null)}>
                      <Lock size={10} className="text-slate-400 shrink-0" />
                      {p.tracking_manual}
                      {role === "admin" && (
                        <button className="text-slate-400 hover:text-navy ml-0.5 shrink-0 disabled:opacity-50"
                          title="Correction"
                          disabled={busyId === p.id}
                          onClick={() => correctTracking(p)}>
                          {busyId === p.id ? <Spinner size={11} /> : <Pencil size={11} />}
                        </button>
                      )}
                    </span>
                  )}
                </td>
                <td className="tdc text-right">{p.weight}</td>
                <td className="tdc max-w-[180px]" title={special.isSpecial ? `${p.content}\nRaison : ${special.reason}` : p.content}>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1 min-w-0">
                      {special.isSpecial && (
                        <SpecialBadge pkg={p} onOpen={role === "admin" ? setPriceFor : undefined} />
                      )}
                      <span className="truncate">{p.content}</span>
                    </div>
                    {special.isSpecial && <p className="truncate text-[10px] text-amber-800" title={special.reason}>Raison : {special.reason}</p>}
                    {special.isSpecial && special.importedReason && special.importedReason !== special.reason && (
                      <p className="truncate text-[10px] text-amber-800" title={special.importedReason}>Note détectée : {special.importedReason}</p>
                    )}
                  </div>
                </td>
                <td className="tdc text-right">{usd(p.price_usd)}</td>
                <td className="tdc text-right font-semibold whitespace-nowrap">{usd(p.total_usd)}</td>
                <td className="tdc text-right text-[11px] text-slate-500 whitespace-nowrap">{htg(p.total_htg)}</td>
                {!hideHeader && (
                  <td className="tdc">
                    <div className="flex items-center gap-1">
                      {(() => {
                        const keys = pkgSources(p);
                        if (!keys.length) return <span className="text-mute text-[11px]">·</span>;
                        return SRC_DEFS.filter((d) => keys.includes(d.key)).map((d) => (
                          <span key={d.key} className={`inline-flex items-center justify-center w-6 h-6 rounded-full ${d.cls}`} title={d.label}>
                            <d.Icon size={13} />
                          </span>
                        ));
                      })()}
                    </div>
                  </td>
                )}
                <td className="tdc">
                  <div className="flex items-center gap-1.5">
                    <StatusBadge status={p.status} />
                    {p.verified && (
                      <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-100 text-emerald-700 px-1.5 py-0.5 text-[9px] font-bold"
                        title={`Vérifié MCPACK${p.verified_at ? "" + dateFr(p.verified_at) : ""}`}>
                        <CheckCircle2 size={10} /> Vérifié
                      </span>
                    )}
                    {p.proof_photo_url && (
                      <a href={p.proof_photo_url} target="_blank" rel="noreferrer"
                        className="inline-flex items-center gap-0.5 rounded-full bg-blue-100 text-blue-700 px-1.5 py-0.5 text-[9px] font-bold hover:bg-blue-200"
                        title="Voir la photo de preuve">
                        <Camera size={10} /> Photo
                      </a>
                    )}
                  </div>
                </td>
                <td className="tdc whitespace-nowrap text-center">
                  {(() => {
                    const jrs = joursDepot(p);
                    return (
                      <div title="Date d'arrivée à l'adresse de Miami (Creado MCPACK) · jours écoulés">
                        <p className="text-[11px] text-ink">{p.created_date || "·"}</p>
                        {jrs != null && (
                          <span className={`mt-0.5 inline-block rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                            jrs >= 45 ? "bg-red-100 text-red-700" : jrs >= 20 ? "bg-amber-100 text-amber-800" : "bg-slate-100 text-slate-600"}`}>
                            Jours : {jrs}
                          </span>
                        )}
                        {estSansConduceTropLongtemps(p) && (
                          <span className="mt-0.5 block rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-bold text-white"
                            title="Arrivé à Miami depuis longtemps et toujours dans aucune Conduce">
                            Sans Manifeste
                          </span>
                        )}
                        {estAjoutTardif(p) && (
                          <span className="mt-0.5 block rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold text-white"
                            title={`Ajouté au système ${joursAvantAjout(p)} jours après son arrivée à Miami`}>
                            Ajouté en retard
                          </span>
                        )}
                      </div>
                    );
                  })()}
                </td>
                <td className="tdc whitespace-nowrap">
                  {!p.invoice_id && (
                    <button className={`mr-1 inline-flex items-center gap-1 ${special.isSpecial ? "rounded-md bg-amber-50 px-1.5 py-1 text-amber-700 hover:bg-amber-100" : "text-slate-400 hover:text-amber-700"}`}
                      title={special.isSpecial ? "Modifier le marquage spécial" : "Marquer comme colis spécial"}
                      onClick={() => setSpecialEditor(p)}>
                      <AlertTriangle size={14} />{special.isSpecial && <span className="text-[10px] font-bold">Modifier</span>}
                    </button>
                  )}
                  {p.status !== "Disponible" && p.status !== "Facturé" && p.status !== "Livré" && (
                    <button className="text-emerald-600 hover:text-emerald-800 mr-1 disabled:opacity-50"
                      title="Marquer « Disponible » (sans courriel · utilisez la sélection pour envoyer un courriel)"
                      disabled={busyId === p.id}
                      onClick={() => marquerDisponibleRapide(p)}>
                      {busyId === p.id ? <Spinner size={14} /> : <PackageCheck size={14} />}
                    </button>
                  )}
                  {role === "admin" && (
                    p.archived
                      ? <button className="text-slate-400 hover:text-emerald-600 disabled:opacity-50" title="Restaurer" disabled={busyId === p.id} onClick={() => restore(p)}>{busyId === p.id ? <Spinner size={14} /> : <RotateCcw size={14} />}</button>
                      : <button className="text-slate-400 hover:text-amber-600 disabled:opacity-50" title="Archiver" disabled={busyId === p.id} onClick={() => archive(p)}>{busyId === p.id ? <Spinner size={14} /> : <Archive size={14} />}</button>
                  )}
                  {role === "admin" && (
                    <button className="text-slate-300 hover:text-red-600 ml-1.5 disabled:opacity-50"
                      title="Supprimer définitivement"
                      disabled={busyId === p.id}
                      onClick={() => supprimerDefinitif(p)}>{busyId === p.id ? <Spinner size={14} /> : <Trash2 size={14} />}</button>
                  )}
                </td>
              </tr>
            );
            })}
          </tbody>
        </table>
        <Pagination page={page} pages={pages} onPage={setPage} />
      </div>

      <div className="card p-4 flex flex-col md:flex-row md:items-center gap-4 sticky bottom-3">
        {selectedAll.length > 0 && (
          <div className="flex gap-6 flex-1 flex-wrap">
            <div><p className="text-xs text-mute">Sélection ({selected.length} colis)</p>
              <p className="text-lg font-bold text-navy">{usd(tp)}</p></div>
            <div><p className="text-xs text-mute">Tax</p>
              <p className="text-lg font-bold text-navy">{usd(tt)}</p></div>
            <div className="bg-navy rounded-lg px-4 py-1.5">
              <p className="text-xs text-white/70">Total USD</p>
              <p className="text-xl font-bold text-white">{usd(tp + tt)}</p></div>
            <div className="bg-navy/90 rounded-lg px-4 py-1.5">
              <p className="text-xs text-white/70">Total HTG (taux {rate.toFixed(2)})</p>
              <p className="text-xl font-bold text-white">{htg((tp + tt) * rate)}</p></div>
          </div>
        )}
        <div className="flex gap-2 flex-wrap items-center md:ml-auto">
          {selectedAll.length > 0 && (
            <>
              {selectedAll.length === 1 && !selectedAll[0].invoice_id && (
                <button className="btn btn-ghost border border-amber-200 !text-amber-800 hover:!bg-amber-50"
                  onClick={() => setSpecialEditor(selectedAll[0])} disabled={busy}>
                  <AlertTriangle size={15} /> {specialPackageInfo(selectedAll[0]).isSpecial ? "Modifier spécial" : "Marquer spécial"}
                </button>
              )}
              <select className="input !w-44 !py-2" value={bulkStatus}
                onChange={(e) => setBulkStatus(e.target.value)}>
                <option value="">Statut...</option>
                {INTERNAL_STATUSES.map((s) => <option key={s}>{s}</option>)}
              </select>
              <BusyButton className="btn !bg-emerald-600 hover:!bg-emerald-700"
                onClick={appliquerStatut} busy={busy} disabled={!bulkStatus}>
                <PackageCheck size={15} /> Appliquer ({selectedAll.length})
              </BusyButton>
              <BusyButton className="btn btn-ghost border border-line" onClick={bonRemise} busy={busy}
                title="Lis koli pou ajan transpò yo">
                <ClipboardList size={15} /> Créer Bon de Remise ({selectedAll.length})
              </BusyButton>
            </>
          )}
          <BusyButton className="btn btn-ghost border border-line"
            busy={exporting === "pdf"}
            onClick={async () => {
              setExporting("pdf");
              try {
                await exportPackagesPdf(selectedAll.length ? selectedAll : filtered, tarifMap,
                  selectedAll.length ? "Colis sélectionnés" : "Liste des colis");
              } finally { setExporting(null); }
            }}
            title="Exporter la liste en PDF">
            <FileText size={15} /> Exporter PDF
          </BusyButton>
          <BusyButton className="btn btn-ghost border border-line"
            busy={exporting === "excel"}
            onClick={async () => {
              setExporting("excel");
              try {
                await exportPackagesExcel(selectedAll.length ? selectedAll : filtered, tarifMap,
                  selectedAll.length ? "Colis sélectionnés" : "Liste des colis");
              } finally { setExporting(null); }
            }}
            title="Exporter la liste en Excel">
            <FileSpreadsheet size={15} /> Exporter Excel
          </BusyButton>
          <BusyButton className="btn btn-ghost border border-line" onClick={applyTarif} busy={busy}>
            <Calculator size={15} /> Appliquer tarification
          </BusyButton>
          {selectedAll.length > 0 && (
            <button className="btn !bg-emerald-600 hover:!bg-emerald-700" onClick={() => setShowWaQueue(true)}>
              <MessageCircle size={15} /> Envoyer WhatsApp ({selectedAll.length})
            </button>
          )}
          {selectedAll.length > 0 && (
            <BusyButton className="btn" onClick={ouvriFacture} busy={busy} disabled={!selected.length}>
              <FileText size={15} /> Générer Facture
            </BusyButton>
          )}
        </div>
      </div>

      {showWaQueue && (
        <WhatsAppQueue pkgs={selectedAll} onClose={() => setShowWaQueue(false)} />
      )}

      {/* ===== Fenèt konfimasyon Facture (opsyon pa fakti) ===== */}
      {invClient && (
        <InvoiceDialog
          client={invClient}
          pkgs={selected}
          footer={footer}
          onClose={() => setInvClient(null)}
          onDone={(msg) => { setNotice(msg); refresh(); }}
        />
      )}

      {priceFor && <SpecialPriceDialog pkg={priceFor} onClose={() => setPriceFor(null)}
        onSaved={(pkg, price) => { setPkgs((previous) => previous.map((row) => row.id === pkg.id ? withSavedSpecialPrice(row, price) : row)); void refresh(); }} />}

      {specialEditor && (
        <SpecialPackageEditor
          pkg={specialEditor}
          busy={busy}
          onClose={() => !busy && setSpecialEditor(null)}
          onSave={saveManualSpecial}
          canPrice={role === "admin"}
        />
      )}

      {/* ===== Tooltip modèn koli (pwen #2) ===== */}
      {hover && (() => {
        const p = hover.p;
        const jrs = joursDepot(p);
        const special = specialPackageInfo(p);
        const rows: [string, React.ReactNode][] = [
          ["Code client", <span className="font-bold text-navy">{p.customer_code}</span>],
          ["Nom du client", p.customer_name || "·"],
          ["Ville", hover.ville],
          ["Tracking ID", <span className="font-mono">{p.tracking_number}</span>],
          ["Tracking Number", <span className="font-mono">{p.tracking_manual || "·"}</span>],
          ["Manifeste", conduceOf(p) ? <span className="font-bold text-violet-700">{conduceOf(p)}</span> : <span className="text-slate-400">Aucun</span>],
          ["Poids", `${Number(p.weight || 0)} lb`],
          ["Contenu", p.content || "·"],
          ...(special.isSpecial ? [["Colis spécial", <span className="text-amber-800" title={special.reason}>{special.reason}</span>] as [string, React.ReactNode]] : []),
          ["Statut", <StatusBadge status={p.status} />],
          ["Date de création", dateFr(p.created_date) || "·"],
          ["Date de réception", p.received_at ? dateFr(p.received_at) : "·"],
          ["Facturé", p.invoice_id
            ? <span className="pill pill-green"><span className="pill-dot" />Oui</span>
            : <span className="pill pill-gray"><span className="pill-dot" />Non</span>],
          ["Jours en dépôt", jrs != null ? `${jrs} j` : "·"]
        ];
        // pozisyon: evite depase bò dwat/anba ekran
        const left = Math.min(hover.x + 16, (typeof window !== "undefined" ? window.innerWidth : 1200) - 300);
        const top = Math.min(hover.y + 16, (typeof window !== "undefined" ? window.innerHeight : 800) - 380);
        return (
          <div className="fixed z-[70] pointer-events-none" style={{ left, top }}>
            <div className="card shadow-lift w-72 p-3.5 text-xs">
              <p className="text-[10px] font-bold text-mute uppercase tracking-wide mb-2 flex items-center gap-1.5">
                <Package size={12} /> Détails du colis
              </p>
              <div className="space-y-1">
                {rows.map(([k, v]) => (
                  <div key={k} className="flex items-start justify-between gap-3">
                    <span className="text-mute shrink-0">{k}</span>
                    <span className="text-right text-ink font-medium min-w-0 truncate">{v}</span>
                  </div>
                ))}
              </div>
              {p.received_method && (
                <p className="mt-2 pt-2 border-t border-line text-[10px] text-mute">
                  Reçu via {p.received_method}
                </p>
              )}
            </div>
          </div>
        );
      })()}

      {deliverPkgs && deliverPkgs[0] && <AdminDeliverSheet customerCode={deliverPkgs[0].customer_code} customerName={deliverPkgs[0].customer_name || deliverPkgs[0].customer_code}
        pkgs={deliverPkgs} onClose={() => setDeliverPkgs(null)} onPriceSaved={() => void refresh()}
        onDone={async (result) => {
          const first = deliverPkgs[0].id;
          setDeliverPkgs(null);
          setNotice(`${result.delivered} colis remis${result.invoice ? ` · facture ${result.invoice.invoice_number}` : ""}` +
            (result.balance_usd > 0.01 ? ` · solde du client ${result.balance_usd.toFixed(2)} USD` : " · client à jour"));
          await refresh();
          if (confirm(`Remise enregistrée (${result.delivered} colis).

Sortir le ticket de remise maintenant ?`)) setTicketPackageId(first);
        }} />}
      {ticketPackageId && <RemiseTicketOverlay packageId={ticketPackageId} onClose={() => setTicketPackageId(null)} />}
      {remiseTickets.length > 0 && (
        <div className="card flex flex-wrap items-center gap-2 border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm">
          <span className="font-semibold text-emerald-800">Tickets de remise à imprimer :</span>
          {remiseTickets.map((ticket) => (
            <button type="button" key={ticket.packageId} className="btn !py-1.5 !text-xs" onClick={() => setTicketPackageId(ticket.packageId)}>
              <Receipt size={14} /> {ticket.code} ({ticket.count})
            </button>
          ))}
          <button type="button" className="ml-auto text-xs text-slate-500 hover:text-navy" onClick={() => setRemiseTickets([])}>Fermer</button>
        </div>
      )}
    </div>
  );
}

/**
 * Fenèt administratif pou yon signalement fait par l'équipe STANDA.
 * Li rete volontairement au niveau du colis : yon tarif manuel pa kapab
 * parèt sou yon lòt tracking lè admin an fin make li.
 */
function SpecialPackageEditor({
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
            <h2 className="text-base font-extrabold text-navy">{isInvoiced ? "Détails du colis spécial" : "Marquer comme colis spécial"}</h2>
            <p className="mt-0.5 break-all font-mono text-xs font-bold text-slate-600">{pkg.tracking_number}</p>
          </div>
          <button type="button" className="text-sm font-semibold text-slate-500 hover:text-slate-800" onClick={onClose} disabled={busy}>Fermer</button>
        </div>

        <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900">
          {isInvoiced
            ? "Ce colis est déjà facturé. Ses informations restent visibles, mais ne peuvent plus être modifiées afin de conserver le montant exact de la facture."
            : <>Un <b>*</b> apparaîtra devant ce colis. Lors de la facturation, le système demandera un prix manuel et n&apos;appliquera jamais le tarif au poids.</>}
        </p>

        {detectedReason && (
          <div className="mt-3 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs leading-relaxed text-blue-950">
            <p className="font-extrabold">Signalement détecté dans le fichier Excel</p>
            <p className="mt-0.5 break-words">{detectedReason}</p>
            <p className="mt-1 text-[11px] text-blue-800">Cette note originale restera conservée même après votre modification.</p>
          </div>
        )}

        <label className="mt-4 block text-sm font-bold text-navy">
          Type de colis
          <select className="input mt-1.5 w-full" value={kind} onChange={(event) => setKind(event.target.value as ManualSpecialPackageKind)} disabled={busy || isInvoiced}>
            {MANUAL_SPECIAL_PACKAGE_KINDS.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>

        <label className="mt-3 block text-sm font-bold text-navy">
          Note explicative {kind === "Autre" && <span className="text-red-600">*</span>}
          <textarea className="input mt-1.5 min-h-24 w-full resize-y" value={note}
            placeholder={kind === "Téléphone" ? "Ex. iPhone 15 Pro, 256 Go" : "Imprimé sur la facture du client"}
            onChange={(event) => setNote(event.target.value)} disabled={busy || isInvoiced} required={kind === "Autre" && !isInvoiced} />
        </label>

        {canPrice && (
          <label className="mt-3 block text-sm font-bold text-navy">
            Prix du colis (USD) <span className="font-normal text-mute">· facultatif</span>
            <input type="text" inputMode="decimal" className="input mt-1.5 w-full" placeholder="Ex. 120" value={priceText}
              onChange={(event) => setPriceText(event.target.value)} disabled={busy || isInvoiced || pkg.status === "Livré"} aria-label="Prix du colis spécial" />
            <span className="mt-1 block text-[11px] font-normal text-mute">Le client le voit tout de suite et la facture le reprend. Vide = prix demandé à la facturation.</span>
          </label>
        )}


        <div className="mt-5 flex gap-3">
          {!isInvoiced && (
            <BusyButton type="submit" className="btn flex-1 !bg-amber-600 hover:!bg-amber-700" busy={busy}
              busyLabel="Enregistrement...">
              Enregistrer le colis spécial
            </BusyButton>
          )}
          <button type="button" className="btn btn-ghost border border-line" onClick={onClose} disabled={busy}>{isInvoiced ? "Fermer" : "Annuler"}</button>
        </div>
      </form>
    </div>
  );
}
