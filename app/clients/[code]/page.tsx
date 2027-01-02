"use client";
import { use, useEffect, useRef, useState } from "react";
import Loader, { BusyButton, Spinner } from "@/components/Loader";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AlertTriangle, ArrowLeft, Calculator, FileText, PackageCheck, Pencil, Upload, X, Trash2, Printer } from "@/components/icons";
import ClientEditDialog from "@/components/ClientEditDialog";
import ClientSendPanel from "@/components/ClientSendPanel";
import StatusBadge from "@/components/StatusBadge";
import RefreshButton from "@/components/RefreshButton";
import FilterConsole from "@/components/FilterConsole";
import { usePackageSelection } from "@/lib/selection";
import {
  commitPdfImport, detachPackagesFromInvoice, hardDeletePackage, getClient, getClientPackagesAndInvoices, getClientRetraits, getConduces,
  getSettings, getUsdRate, logAction, markPackageSpecial, setPackagesStatus, setSpecialPackagePrice, setRetraitStatus, updatePackagePrice, notifyEmail, markClientImportSeen
} from "@/lib/db";
import { useRole } from "@/lib/authx";
import { parseMcpackPdf, PdfPkgRow } from "@/lib/pdfimport";
import { computePrice, round2, villeForClient } from "@/lib/pricing";
import InvoiceDialog from "@/components/InvoiceDialog";
import { takeRefacturation, type Refacturation } from "@/lib/refacturation";
import TimeSeriesBarChart from "@/components/TimeSeriesBarChart";
import { bucketByMonth, peakIndex } from "@/lib/dashboard-charts";
import { Client, INTERNAL_STATUSES, Invoice, Pkg } from "@/lib/types";
import { dateFr, sortPackagesAvailableFirst, usd } from "@/lib/utils";
import { returnToOr, useRememberListContext, withReturnTo } from "@/lib/list-context";
import { specialPackageInfo, specialPriceOf, tarifPriceFor, type ManualSpecialPackageKind } from "@/lib/special-package";
import SpecialPackageEditor from "@/components/SpecialPackageEditor";
import SpecialPricesCard from "@/components/SpecialPricesCard";
import AdminDeliverSheet from "@/components/AdminDeliverSheet";

import { notify, useNoticeToast } from "@/lib/notify";
import { RemiseTicketOverlay } from "@/components/RemiseTicketPage";
import SpecialPriceDialog, { SpecialBadge } from "@/components/SpecialPriceDialog";
type SelPkg = Pkg & { selected?: boolean };

/**
 * DOSYE KLIYAN (V7.2) — tout enfòmasyon + tout operasyon koli yo yon sèl kote:
 * seleksyon, tarification, chanjman statut (Disponible/Livré...), facturation.
 * Admin AK Employé ka fè operasyon sa yo (Paramètres sèlman ki rezève admin).
 */
export default function ClientDossier({ params }: { params: Promise<{ code: string }> }) {
  const { code } = use(params);
  const decoded = decodeURIComponent(code);
  const searchParams = useSearchParams();
  const router = useRouter();
  const backHref = returnToOr(searchParams.get("returnTo"), "/clients");
  const [client, setClient] = useState<Client | null>(null);
  const [editingClient, setEditingClient] = useState(false);
  const [pkgs, setPkgs] = useState<SelPkg[]>([]);
  const [invs, setInvs] = useState<Invoice[]>([]);
  /** Nimewo Manifeste pa id — pou montre nan ki Manifeste chak koli ye. */
  const [conduceNumbers, setConduceNumbers] = useState<Map<string, string>>(new Map());
  const [rate, setRate] = useState(132);
  const [footer, setFooter] = useState("Mèsi paske ou fè Standa Commercial konfyans.");
  const [bulkStatus, setBulkStatus] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusF, setStatusF] = useState("");
  const [dateF, setDateF] = useState("");
  const [specialF, setSpecialF] = useState("");
  const [minWeight, setMinWeight] = useState("");
  const [maxWeight, setMaxWeight] = useState("");
  useRememberListContext(`client-dossier:${decoded}`, { search, statusF, dateF, specialF, minWeight, maxWeight }, (saved) => {
    const text = (name: string) => typeof saved[name] === "string" ? saved[name] : "";
    setSearch(text("search")); setStatusF(text("statusF")); setDateF(text("dateF"));
    setSpecialF(text("specialF")); setMinWeight(text("minWeight")); setMaxWeight(text("maxWeight"));
  });
  const [notice, setNotice] = useState<string | null>(null);
  const [ticketPackageId, setTicketPackageId] = useState<string | null>(null);
  /** Colis spécial dont on enregistre le prix (clic sur le badge « * Spécial »). */
  const [priceFor, setPriceFor] = useState<Pkg | null>(null);
  /** Colis à marquer (ou modifier) comme spécial, avec son prix fixe. */
  const [specialEditor, setSpecialEditor] = useState<Pkg | null>(null);
  const [specialBusy, setSpecialBusy] = useState(false);
  /** Colis en cours de remise (fenêtre Livrer / Facturer, administrateur). */
  const [deliverPkgs, setDeliverPkgs] = useState<Pkg[] | null>(null);
  useNoticeToast(notice, setNotice);
  const [busy, setBusy] = useState(false);
  const { role } = useRole();
  const sel = usePackageSelection();
  const [pdfRows, setPdfRows] = useState<PdfPkgRow[] | null>(null);   // Import PDF pou KLIYAN sa a

  /** IMPORT PDF (V8.5 §9) — dirèkteman sou kont kliyan an */
  const handlePdf = async (f: File) => {
    setNotice(null); setBusy(true);
    try {
      const rows = await parseMcpackPdf(await f.arrayBuffer());
      if (!rows.length) { setNotice("Aucun colis détecté dans le PDF."); return; }
      setPdfRows(rows);
    } catch (e: any) { setNotice("Erè lekti PDF: " + (e.message ?? String(e))); }
    finally { setBusy(false); }
  };

  const validerPdf = async () => {
    if (!pdfRows || !client) return;
    setBusy(true);
    try {
      const r = await commitPdfImport(pdfRows, client, true);
      setNotice(`✅ Import PDF : ${r.created} créés, ${r.updated} mis à jour, ${r.ignored} ignorés.`);
      setPdfRows(null);
      await load();
    } catch (e: any) { setNotice("Erè: " + e.message); }
    finally { setBusy(false); }
  };

  const saveSpecial = async (kind: ManualSpecialPackageKind, note: string, price: number | null) => {
    const p = specialEditor;
    if (!p) return;
    const reason = (e: unknown, fallback: string) => {
      const m = String((e as { message?: string } | null)?.message || "");
      return /failed to fetch|network|load failed/i.test(m) ? "Connexion perdue. Réessayez." : m || fallback;
    };
    setSpecialBusy(true);
    try {
      let metadata: Record<string, string>;
      try { metadata = await markPackageSpecial(p.id, kind, note); }
      catch (e) {
        notify.error(reason(e, "Colis non enregistré."), { title: p.tracking_number });
        // La fenêtre reste ouverte (rien de perdu) ; la liste montre l'état réel du colis.
        void load().catch(() => undefined);
        return;
      }
      if (price !== null) {
        // Le marquage est déjà fait : un échec ici ne concerne que le prix.
        try {
          const n = await setSpecialPackagePrice([p.id], price);
          if (n) notify.success(`Colis spécial · ${usd(price)}`, { title: p.tracking_number });
          else notify.warning("Colis marqué spécial, prix non enregistré : colis déjà facturé ou remis.", { title: p.tracking_number });
        } catch (e) {
          notify.warning(`Colis marqué spécial, prix non enregistré : ${reason(e, "réessayez.")}`, { title: p.tracking_number });
        }
      } else {
        const kept = specialPriceOf({ mcpack_data: metadata });
        notify.success(kept !== null ? `Colis spécial · ${usd(kept)}` : "Colis spécial · prix à fixer", { title: p.tracking_number });
      }
      setSpecialEditor(null);
    } finally { setSpecialBusy(false); }
    try { await load(); } catch { notify.warning("Liste non actualisée. Rechargez la page."); }
  };

  const load = async () => {
    const [c, r, s] = await Promise.all([getClient(decoded), getUsdRate(), getSettings()]);
    setClient(c); setRate(r);
    if (c?.import_new && c.id) markClientImportSeen(c.id).catch(() => undefined);
    if (s.invoice_footer) setFooter(s.invoice_footer);
    getConduces().then((list) => setConduceNumbers(new Map(list.map((conduce) => [conduce.id, conduce.conduce_number])))).catch(() => undefined);
    const { pkgs: p, invs: i } = await getClientPackagesAndInvoices(decoded);
    setPkgs(sortPackagesAvailableFirst(p));
    setInvs(i);
  };
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [decoded]);
  // Kenbe panèl seleksyon global la enfòme (DWE anvan nenpòt return kondisyonèl)
  useEffect(() => { if (pkgs.length) sel.hydrate(pkgs.map(snap)); /* eslint-disable-next-line */ }, [pkgs]);

  const visible = sortPackagesAvailableFirst(pkgs.filter((p) => {
    if (p.status === "Livré") return false;
    const q = search.trim().toLowerCase();
    if (statusF && p.status !== statusF) return false;
    if (dateF && !String(p.created_date ?? "").includes(dateF)) return false;
    const special = specialPackageInfo(p).isSpecial;
    if (specialF === "special" && !special) return false;
    if (specialF === "regular" && special) return false;
    if (minWeight && (Number(p.weight) || 0) < Number(minWeight)) return false;
    if (maxWeight && (Number(p.weight) || 0) > Number(maxWeight)) return false;
    return !q || [p.tracking_number, p.tracking_manual, p.content, p.status].some((value) => String(value ?? "").toLowerCase().includes(q));
  }));
  const livres = pkgs.filter((p) => p.status === "Livré");
  // SÉLECTION GLOBALE — pataje ak Packages/Conduces (li travèse kliyan yo)
  const snap = (p: SelPkg) => ({
    id: p.id, tracking_number: p.tracking_number, customer_code: p.customer_code,
    customer_name: p.customer_name, weight: Number(p.weight) || 0,
    status: p.status, conduce_id: p.conduce_id ?? null,
  });
  const selected = visible.filter((p) => sel.has(p.id));
  const selectedDisponible = selected.filter((p) => p.status === "Disponible");
  const toggle = (id: string) => { const p = pkgs.find((x) => x.id === id); if (p) sel.toggle(snap(p)); };
  const toggleAll = (ck: boolean) => sel.setMany(visible.filter((p) => p.status !== "Livré").map(snap), ck);
  const clearFilters = () => { setSearch(""); setStatusF(""); setDateF(""); setSpecialF(""); setMinWeight(""); setMaxWeight(""); };

  // ===== Estatistik =====
  const totalLbs = round2(pkgs.reduce((s, p) => s + p.weight, 0));
  const totalFacture = round2(invs.reduce((s, i) => s + Number(i.grand_total ?? 0), 0));
  const lastInvoiceAt = invs.reduce((latest, i) => String(i.created_at ?? "") > latest ? String(i.created_at) : latest, "");
  const nonFacture = round2(visible.filter((p) => p.status === "Disponible")
    .reduce((s, p) => s + p.price_usd + p.tax_usd, 0));
  // Total koli « Disponible » yo SÈLMAN (pa Reçu à Miami, pa En transit, pa Facturé, pa Livré), swiv filtè yo.
  const disponibles = visible.filter((p) => p.status === "Disponible");
  const dispo = {
    count: disponibles.length,
    lbs: round2(disponibles.reduce((s, p) => s + (Number(p.weight) || 0), 0)),
    total: round2(disponibles.reduce((s, p) => s + (Number(p.total_usd) || 0), 0)),
    unpriced: disponibles.filter((p) => !(Number(p.total_usd) > 0)).length,
  };
  const filtered = Boolean(search.trim() || statusF || dateF || specialF || minWeight || maxWeight);

  // ===== Aktivite pa mwa — menm dat ak grafik dashboard la (resepsyon Miami, sinon antre nan sistèm nan) =====
  const activitySeries = bucketByMonth(pkgs.map((p) => p.received_at ?? (p as { created_at?: string }).created_at ?? p.created_date), 12, pkgs.map((p) => p.weight));
  const activityPeak = activitySeries[peakIndex(activitySeries)];

  // ===== Tarification (menm règ ak paj Packages) =====
  const applyTarif = async () => {
    if (!client?.ville) { setNotice("Kliyan sa a poko gen vil tarification · Modifye l nan Clients."); return; }
    const targets = (selected.length ? selected : visible).filter((p) => p.status === "Disponible");
    if (!targets.length) { setNotice("Pa gen koli Disponible pou tarife."); return; }
    setBusy(true);
    try {
      for (const p of targets) {
        const r = computePrice(p.weight, client.account_type, villeForClient(client));
        if (r) await updatePackagePrice(p.id, tarifPriceFor(p, r.price), Number(p.tax_usd) || 0, rate);
      }
      setNotice(`Tarification aplike sou ${targets.length} colis.`);
      await load();
    } catch (e: any) { setNotice("Erè: " + e.message); }
    finally { setBusy(false); }
  };

  // ===== Taxe choisie par l'administrateur, posée sur les colis cochés (0 = retirer) =====
  const [taxInput, setTaxInput] = useState("");
  const taxTargets = selected.filter((p) => !p.invoice_id && p.status !== "Facturé" && p.status !== "Livré");
  const appliquerTaxe = async () => {
    const value = Number(taxInput.trim().replace(",", "."));
    if (!taxInput.trim() || !Number.isFinite(value) || value < 0) { setNotice("Montant de taxe invalide."); return; }
    if (!taxTargets.length) { setNotice("Cochez au moins un colis pas encore facturé."); return; }
    const tax = round2(value);
    setBusy(true);
    try {
      for (const p of taxTargets) await updatePackagePrice(p.id, Number(p.price_usd) || 0, tax, rate);
      await logAction("Taxe colis", `${tax > 0 ? `Taxe ${tax.toFixed(2)} USD` : "Taxe retirée"} · ${taxTargets.map((p) => p.tracking_number).join(", ")}`, taxTargets[0].tracking_number, decoded);
      setNotice(tax > 0 ? `Taxe de ${usd(tax)} ajoutée sur ${taxTargets.length} colis.` : `Taxe retirée de ${taxTargets.length} colis.`);
      setTaxInput("");
      await load();
    } catch (e: any) { setNotice("Erè: " + e.message); }
    finally { setBusy(false); }
  };

  /** EFASE NÈT (admin) — pou done kraze. Koli a ka re-enpòte apre via Extension/Conduce. */
  const supprimerDefinitif = async (p: SelPkg) => {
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
      await load();
    } catch (e: any) {
      setNotice("Erè: " + (e?.message ?? String(e)));
    } finally { setBusy(false); setBusyId(null); }
  };

  // ===== Chanjman statut (ak email Reçu à Miami / Disponible) =====
  const appliquerStatut = async () => {
    if (!bulkStatus || !selected.length) return;
    // "Facturé" -> "Disponible" = koreksyon erè: detache fakti a kòrèkteman
    const factures = selected.filter((p) => p.status === "Facturé");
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
        if (!r.ok) { setNotice("Erè: " + (r.reason ?? "inconnue")); setBusy(false); return; }
        setNotice(`✅ ${r.detached} colis remis en « Disponible » · rien n'est supprimé, ils restent dans le système.` +
          (r.invoicesDeleted ? ` ${r.invoicesDeleted} facture(s) vide(s) supprimée(s).` : ""));
        // GAD: si yon filtè Statut aktif ap kache koli nou fèk chanje yo,
        // chanje filtè a pou yo rete VIZIB — yo pa dwe sanble disparèt.
        if (statusF && statusF !== "Disponible") setStatusF("Disponible");
        await load();
      } catch (e: any) {
        setNotice("Erè: " + (e?.message ?? String(e)));
      } finally { setBusy(false); }
      return;
    }
    const targets = selected.filter((p) => p.status !== "Facturé" || bulkStatus === "Livré");
    if (!targets.length) { setNotice("Chwazi koli."); return; }
    // Administrateur : même fenêtre de remise que le point de retrait
    // (facture automatique des colis non facturés, argent reçu, reste en solde).
    if (bulkStatus === "Livré" && role === "admin" && targets.every((p) => p.status === "Disponible" || p.status === "Facturé")) {
      setDeliverPkgs(targets as Pkg[]);
      return;
    }
    // Garde-fou : remettre un colis jamais facturé le fait sortir de la liste
    // à facturer. On demande une confirmation explicite.
    if (bulkStatus === "Livré") {
      const nonFactures = targets.filter((p) => !p.invoice_id);
      if (nonFactures.length && !confirm(
        `Attention : ${nonFactures.length} colis sélectionné(s) ne sont PAS encore facturés.\n\n` +
        `Si vous continuez, ils passeront en « Livré » et ne seront plus proposés à la facturation.\n\n` +
        `Confirmer la remise sans facture ?`
      )) return;
    }
    setBusy(true);
    try {
      await setPackagesStatus(targets.map((p) => p.id), bulkStatus);
      if (bulkStatus === "Livré") {
        await logAction("Remise colis", `${targets.length} colis remis au client par l'administration`, targets[0]?.tracking_number ?? "", decoded);
        sel.setMany(targets.map(snap), false);
        // Pour l'administration le ticket n'est pas obligatoire (il l'est pour les
        // agents de retrait) : on demande. Il reste imprimable plus tard depuis
        // le bouton « Ticket » de chaque colis livré.
        setNotice(`Statut "Livré" aplike sou ${targets.length} colis.`);
        await load();
        if (confirm(`Remise enregistrée (${targets.length} colis).\n\nSortir le ticket de remise maintenant ?`)) {
          setTicketPackageId(targets[0].id);
        }
        return;
      }
      let mailInfo = "";
      // Sans email, le client reçoit quand même l'alerte sur son téléphone :
      // le serveur envoie le push et ignore seulement l'email.
      if ((bulkStatus === "Reçu à Miami" || bulkStatus === "Disponible") && client?.customer_code) {
        try {
          const j = await notifyEmail({
            type: bulkStatus === "Reçu à Miami" ? "recu_miami" : "disponible",
            client: { name: [client.fullname, client.surname].filter(Boolean).join(" "),
              code: client.customer_code, ville: client.ville?.name ?? "", email: client.email || undefined },
            packages: targets.map((p) => ({
              tracking_number: p.tracking_number, tracking_manual: p.tracking_manual,
              content: p.content, weight: p.weight,
              fournisseur: p.mcpack_data?.["Proveedor"] ?? ""
            }))
          });
          mailInfo = j.ok
            ? " Courriel et notification en file d'attente : envoi automatique sous 2 minutes."
            : ` ⚠️ Notification : ${j.reason ?? j.error ?? "échec"}`;
          if (!j.ok && client.email) {
            await logAction("Notification courriel échouée",
              `${bulkStatus} · ${client.customer_code}: ${j.error ?? j.reason ?? "echwe"}`,
              "", client.customer_code);
          }
        } catch { mailInfo = " ⚠️ Email pa pati."; }
      }
      // GAD: si yon filtè Statut aktif ap kache koli nou fèk chanje yo,
      // chanje filtè a pou yo rete VIZIB — yo pa dwe sanble disparèt.
      if (statusF && statusF !== bulkStatus) setStatusF(bulkStatus);
      setNotice(`✅ ${targets.length} colis passés à "${bulkStatus}" · rien n'est supprimé, ils restent dans le système.` + mailInfo);
      setBulkStatus("");
      await load();
    } catch (e: any) { setNotice("Erè: " + e.message); }
    finally { setBusy(false); }
  };

  // ===== Facturation — MÊME fenêtre partagée que Packages =====
  const [showInvoice, setShowInvoice] = useState(false);
  // ===== Demande de retrait (lyen "Préparer" nan paj Retraits) =====
  // Koli demann lan seleksyone otomatikman; apre fakti a, demann lan pase "Préparé".
  const retraitId = searchParams.get("retrait");
  const retraitApplied = useRef(false);
  const [retraitCount, setRetraitCount] = useState<number | null>(null);
  useEffect(() => {
    if (!retraitId || retraitApplied.current || !pkgs.length) return;
    retraitApplied.current = true;
    getClientRetraits(decoded).then((list) => {
      const retrait = list.find((r) => r.id === retraitId);
      if (!retrait) { setNotice("Demande de retrait introuvable pour ce client."); return; }
      const trackings = new Set((retrait.items ?? []).map((item) => item.tracking_number));
      const wanted = pkgs.filter((p) => trackings.has(p.tracking_number) && p.status === "Disponible");
      // Sèl koli demann lan rete seleksyone pou kliyan sa a, epi okenn filtè pa kache yo.
      clearFilters();
      sel.setMany(pkgs.map(snap), false);
      sel.setMany(wanted.map(snap), true);
      setRetraitCount(wanted.length);
    }).catch((e: unknown) => setNotice("Erè: " + (e as Error).message));
    /* eslint-disable-next-line */
  }, [retraitId, pkgs]);
  // ===== « Modifier la facture » (paj Factures) =====
  // Ansyen fakti a deja efase; koli li yo seleksyone epi fenèt fakti a louvri pou nouvo a,
  // ak rediksyon / taks fiks / DGA ansyen fakti a. Done yo soti nan sessionStorage (yon sèl fwa).
  const refacturer = searchParams.get("refacturer");
  const refacturerApplied = useRef(false);
  const [replacing, setReplacing] = useState<Refacturation | null>(null);
  useEffect(() => {
    if (!refacturer || refacturerApplied.current || !pkgs.length) return;
    refacturerApplied.current = true;
    const data = takeRefacturation(refacturer, decoded);
    // Paramèt la retire nan URL la: yon rechajman pa rekòmanse operasyon an.
    const rest = new URLSearchParams(searchParams.toString());
    rest.delete("refacturer");
    router.replace(`/clients/${encodeURIComponent(decoded)}${rest.toString() ? `?${rest.toString()}` : ""}`, { scroll: false });
    if (!data) { setNotice(`Facture ${refacturer} supprimée : sélectionnez ses colis puis cliquez « Facturer ».`); return; }
    const ids = new Set(data.parcelIds);
    const wanted = pkgs.filter((p) => ids.has(p.id) && p.status === "Disponible" && !p.invoice_id);
    const missing = data.parcelIds.length - wanted.length;
    clearFilters();
    sel.setMany(pkgs.map(snap), false);
    sel.setMany(wanted.map(snap), true);
    setReplacing(data);
    setNotice(`Facture ${data.number} supprimée · ${wanted.length} colis sélectionnés. Corrigez puis générez la nouvelle facture.` +
      (missing > 0 ? ` Attention : ${missing} colis de l'ancienne facture ne sont plus disponibles ici.` : "") +
      (data.specialTaxCleared ? ` Taxe des colis spéciaux à ressaisir (${data.specialTaxCleared}).` : ""));
    if (wanted.length) setShowInvoice(true);
    /* eslint-disable-next-line */
  }, [refacturer, pkgs]);
  const apresFacture = async (msg: string, info?: { cancelled?: boolean }) => {
    if (replacing && !info?.cancelled) { msg = `${msg} (remplace la facture ${replacing.number})`; setReplacing(null); }
    if (!retraitId || retraitCount === null) { setNotice(msg); await load(); return; }
    try {
      await setRetraitStatus(retraitId, "Préparé");
      setNotice(msg + " Demande de retrait marquée « Préparé ».");
    } catch {
      setNotice(msg + " La facture est créée, mais le statut de la demande doit être actualisé.");
    }
    setRetraitCount(null);
    await load();
  };

  const facturer = () => {
    if (!client || !selectedDisponible.length) return;
    setShowInvoice(true);
  };

  if (!client) return <Loader inline />;
  const non = [client.fullname, client.surname].filter(Boolean).join(" ");
  const allChecked = visible.length > 0 && visible.every((p) => sel.has(p.id));

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3 flex-wrap">
        <Link href={backHref} className="btn btn-ghost !px-2.5" title="Retour à la liste précédente"><ArrowLeft size={16} /></Link>
        <h1 className="text-xl font-extrabold text-navy">{client.customer_code} · {non}</h1>
        <span className={`badge ${client.account_status === "Actif" || !client.account_status
          ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"}`}>
          {client.account_status ?? "Actif"}</span>
        <span className="badge bg-slate-100 text-slate-600">{client.account_type}</span>
        <button type="button" className="btn btn-ghost border border-line !px-2.5" title="Modifier les informations du client"
          onClick={() => setEditingClient(true)}><Pencil size={15} /> Modifier</button>
      </div>
      {editingClient && (
        <ClientEditDialog client={client} onClose={() => setEditingClient(false)}
          onSaved={(newCode, message) => {
            setEditingClient(false);
            setNotice(message);
            if (newCode && newCode !== client.customer_code) {
              router.replace(withReturnTo(`/clients/${encodeURIComponent(newCode)}`, backHref));
            } else void load();
          }} />
      )}

      <ClientSendPanel client={client} onNotice={setNotice} />

      {/* ===== Enfòmasyon + estatistik ===== */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <section className="card p-4 lg:col-span-2">
          <h2 className="text-xs font-bold text-navy uppercase tracking-wide mb-3">Informations client</h2>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-x-6 gap-y-1.5 text-xs">
            {([["Téléphone", client.phone], ["WhatsApp", client.whatsapp], ["Email", client.email],
               ["Pays", client.country], ["Ville", [client.city, client.city2].filter(Boolean).join(" / ") || client.ville?.name],
               ["Ville tarifaire", client.ville?.name], ["Adresse", client.address],
               ["Type de pièce", client.id_type ?? ""],
               ["N° de pièce", client.id_number ?? ""],
               ["Username", client.username]] as const).map(([k, v]) => (
              <div key={k}><span className="text-slate-400">{k}:</span>{" "}
                <span className="font-semibold">{v || "·"}</span></div>
            ))}
          </div>
        </section>
        <section className="card p-4 grid grid-cols-2 gap-3 text-center">
          {[["Total des colis", pkgs.length], ["Livrés", livres.length],
            ["Poids total (lb)", totalLbs.toFixed(2)],
            ["Total facturé", usd(totalFacture)],
            ["Disponible à facturer", usd(nonFacture)],
            ["Factures", invs.length]].map(([k, v]) => (
            <div key={String(k)} className="bg-mist rounded-lg py-2 px-1">
              <p className="text-[10px] text-slate-500 uppercase">{k}</p>
              <p className="text-sm font-extrabold text-navy">{v}</p>
            </div>
          ))}
        </section>
      </div>

      {/* ===== Aktivite kliyan an mwa pa mwa (12 dènye mwa) ===== */}
      <section className="card p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-xs font-bold text-navy uppercase tracking-wide">Activité par mois</h2>
          <p className="text-xs text-mute">
            {activityPeak
              ? <>Mois le plus actif : <b className="text-ink">{activityPeak.label}</b> · <b className="text-ink">{activityPeak.value} colis{activityPeak.weight !== undefined ? ` · ${activityPeak.weight.toLocaleString("fr-FR", { maximumFractionDigits: 1 })} lb` : ""}</b></>
              : "Aucun colis sur les 12 derniers mois."}
          </p>
        </div>
        <div className="mt-3"><TimeSeriesBarChart series={activitySeries} color="#122B5C" height={120} /></div>
      </section>

      {retraitCount !== null && (
        <p className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-navy">
          {retraitCount > 0
            ? <><b>Demande de retrait</b> · {retraitCount} colis sélectionné(s). Cliquez sur <b>Générer la facture</b> pour préparer le retrait.</>
            : <><b>Demande de retrait</b> · aucun colis de cette demande n&apos;est encore « Disponible » et non facturé.</>}
        </p>
      )}

      {role === "admin" && <SpecialPricesCard pkgs={pkgs} onSaved={load} />}

      {/* ===== Operasyon sou koli yo ===== */}
      <div className="flex gap-2 flex-wrap items-center">
        <RefreshButton onRefresh={load} />
        <BusyButton className="btn btn-ghost border border-line" onClick={applyTarif} busy={busy}>
          <Calculator size={14} /> Appliquer tarification
        </BusyButton>
        <select className="input !w-44 !py-1.5 !text-xs" value={bulkStatus}
          onChange={(e) => setBulkStatus(e.target.value)}>
          <option value="">Changer statut</option>
          {[...INTERNAL_STATUSES, "Livré"].filter((s, i, a) => a.indexOf(s) === i)
            .map((s) => <option key={s}>{s}</option>)}
        </select>
        <BusyButton className="btn !bg-emerald-600 hover:!bg-emerald-700" onClick={appliquerStatut}
          busy={busy} disabled={!bulkStatus || !selected.length}>
          <PackageCheck size={14} /> Appliquer ({selected.length})
        </BusyButton>
        <button className="btn" onClick={facturer} disabled={busy || !selectedDisponible.length}>
          <FileText size={14} /> Générer la facture ({selectedDisponible.length})
        </button>
        {role === "admin" && (
          <span className="inline-flex items-center gap-1.5">
            <input type="text" inputMode="decimal" className="input !w-28 !py-1.5 !text-xs" placeholder="Taxe $ / colis"
              aria-label="Taxe par colis en USD (0 pour retirer)" value={taxInput} onChange={(e) => setTaxInput(e.target.value)} />
            <BusyButton className="btn btn-ghost border border-line" onClick={appliquerTaxe} busy={busy} disabled={!taxTargets.length || !taxInput.trim()}>
              {`Mettre la taxe (${taxTargets.length})`}
            </BusyButton>
          </span>
        )}
        <label className="btn btn-ghost border border-line cursor-pointer">
          <Upload size={14} /> Importer PDF
          <input type="file" accept="application/pdf,.pdf" className="hidden"
            onChange={(e) => e.target.files?.[0] && handlePdf(e.target.files[0])} />
        </label>
      </div>

      <FilterConsole query={search} onQueryChange={setSearch} queryPlaceholder="Tracking, contenu, statut…"
        resultCount={visible.length} onClear={clearFilters}
        selection={{ selectedCount: selected.length, allSelected: visible.length > 0 && visible.every((p) => sel.has(p.id)), onToggleAll: () => {
          const allVisible = visible.length > 0 && visible.every((p) => sel.has(p.id));
          toggleAll(!allVisible);
        }, label: "Sélectionner les colis filtrés" }}
        fields={[
          { key: "status", label: "Statut", type: "select", value: statusF, onChange: setStatusF, options: Array.from(new Set(pkgs.filter((p) => p.status !== "Livré").map((p) => p.status))).sort((a, b) => a.localeCompare(b)).map((value) => ({ value, label: value })) },
          { key: "date", label: "Date", type: "text", value: dateF, onChange: setDateF, placeholder: "2026-09" },
          { key: "special", label: "Colis spécial", type: "select", value: specialF, onChange: setSpecialF, options: [{ value: "special", label: "Spécial" }, { value: "regular", label: "Normal" }] },
          { key: "min", label: "Poids min. (lb)", type: "number", value: minWeight, onChange: setMinWeight, min: 0, step: 0.01 },
          { key: "max", label: "Poids max. (lb)", type: "number", value: maxWeight, onChange: setMaxWeight, min: 0, step: 0.01 },
        ]} />

      {/* ===== Koli yo ===== */}
      <section className="card overflow-x-auto">
        <h2 className="text-xs font-bold text-navy uppercase tracking-wide p-3 pb-1">
          Colis · {visible.length} aktif{livres.length ? ` · ${livres.length} livré nan Historique` : ""}
        </h2>
        <table className="w-full text-xs">
          <thead><tr>
            <th className="thc"><input type="checkbox" checked={allChecked} onChange={(e) => toggleAll(e.target.checked)} /></th>
            {["Tracking ID", "Tracking Number", "Date", "Lb", "Content", "Price $", "Taxe $", "Total $", "Status", ""]
              .map((h) => <th key={h} className="thc">{h}</th>)}
          </tr></thead>
          <tbody>
            {visible.length === 0 ? (
              <tr><td colSpan={11} className="text-center py-8 text-slate-400">Pa gen koli aktif.</td></tr>
            ) : visible.map((p, i) => {
              const special = specialPackageInfo(p);
              return (
              <tr key={p.id} className={`${i % 2 ? "bg-mist" : ""} ${sel.has(p.id) ? "!bg-blue-50" : ""}`}>
                <td className="tdc"><input type="checkbox" checked={sel.has(p.id)} onChange={() => toggle(p.id)} /></td>
                <td className="tdc font-mono text-[11px]" title={p.conduce_id && conduceNumbers.get(p.conduce_id) ? `Conduce ${conduceNumbers.get(p.conduce_id)}` : "Sans conduce"}>
                  {p.tracking_number}
                  {p.conduce_id && conduceNumbers.get(p.conduce_id)
                    ? <span className="mt-0.5 block font-sans text-[10px] font-bold text-violet-700">Conduce {conduceNumbers.get(p.conduce_id)}</span>
                    : <span className="mt-0.5 block font-sans text-[10px] text-slate-400">Sans manifeste</span>}
                </td>
                <td className="tdc font-mono text-[11px]">{p.tracking_manual || <span className="text-slate-300">·</span>}</td>
                <td className="tdc whitespace-nowrap">{p.created_date}</td>
                <td className="tdc text-right">{p.weight}</td>
                <td className="tdc max-w-[180px]" title={special.isSpecial ? `${p.content}\nRaison : ${special.reason}` : p.content}>
                  <div className="min-w-0">
                    <div className="flex min-w-0 items-center gap-1">
                      <SpecialBadge pkg={p} onOpen={role === "admin" ? setPriceFor : undefined} />
                      <span className="truncate">{p.content}</span>
                    </div>
                    {special.isSpecial && <p className="truncate text-[10px] text-amber-800" title={special.reason}>Raison : {special.reason}</p>}
                  </div>
                </td>
                <td className="tdc text-right">{usd(p.price_usd)}</td>
                <td className="tdc text-right">{Number(p.tax_usd) > 0 ? <b className="text-amber-700">{usd(p.tax_usd)}</b> : <span className="text-slate-300">·</span>}</td>
                <td className="tdc text-right font-semibold">{usd(p.total_usd)}</td>
                <td className="tdc"><StatusBadge status={p.status} /></td>
                <td className="tdc whitespace-nowrap">
                  {!p.invoice_id && (
                    <button type="button" className={`mr-2 inline-flex items-center gap-1 ${special.isSpecial ? "rounded-md bg-amber-50 px-1.5 py-1 text-amber-700 hover:bg-amber-100" : "text-slate-400 hover:text-amber-700"}`}
                      title={special.isSpecial ? "Modifier le colis spécial" : "Marquer comme colis spécial"}
                      aria-label={special.isSpecial ? `Modifier le colis spécial ${p.tracking_number}` : `Marquer ${p.tracking_number} comme colis spécial`}
                      onClick={() => setSpecialEditor(p)}>
                      <AlertTriangle size={14} />{special.isSpecial ? <span className="text-[10px] font-bold">Modifier</span> : <span className="text-[10px] font-semibold">Spécial</span>}
                    </button>
                  )}
                  {p.status === "Livré" && (
                    <button type="button" className="mr-2 inline-flex items-center gap-1 rounded-md bg-navy px-2 py-1 text-[11px] font-bold text-white hover:bg-navy-light"
                      title="Ticket de remise" onClick={() => setTicketPackageId(p.id)}><Printer size={12} /> Ticket</button>
                  )}
                  {role === "admin" && (
                    <button className="text-slate-300 hover:text-red-600 disabled:opacity-50"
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
      </section>

      {/* ===== Fakti: yon bouton ki mennen sou paj Factures la, filtre sou kliyan sa a
          (voir, PDF, paiement, clôture — tout aksyon fakti yo rete yon sèl kote). ===== */}
      <section className="card p-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xs font-bold text-navy uppercase tracking-wide">Factures du client</h2>
          <p className="mt-1 text-sm text-slate-600">
            {invs.length
              ? <>{invs.length} facture{invs.length > 1 ? "s" : ""} · {usd(totalFacture)} au total{lastInvoiceAt ? ` · dernière le ${dateFr(lastInvoiceAt)}` : ""}</>
              : "Aucune facture pour ce client."}
          </p>
        </div>
        <div className="ml-auto flex flex-col items-end gap-1.5">
          {client?.customer_code && (
            <Link href={`/invoices?client=${encodeURIComponent(client.customer_code)}`} className="btn">
              <FileText size={14} /> Voir les factures{invs.length ? ` (${invs.length})` : ""}
            </Link>
          )}
          {/* Total koli Disponible yo — 3 ti kaz kole, toujou parèt anba adwat. */}
          <div className="flex flex-col items-end gap-1">
            <p className="text-[11px] font-semibold text-mute">Colis disponibles{filtered ? " · filtrés" : ""}</p>
            <dl className="inline-grid grid-cols-[repeat(3,auto)] overflow-hidden rounded-lg border border-[#dedbd3] bg-white text-left">
              {([["Colis", String(dispo.count)], ["Poids", `${dispo.lbs.toFixed(2)} lb`], ["Montant", usd(dispo.total)]] as const).map(([label, value], i) => (
                <div key={label} className={`px-3 py-1.5 ${i ? "border-l border-[#dedbd3]" : ""}`}>
                  <dt className="text-[10px] font-semibold text-mute">{label}</dt>
                  <dd className="whitespace-nowrap text-sm font-bold tabular-nums text-ink">{value}</dd>
                </div>
              ))}
            </dl>
            {dispo.unpriced > 0 && <p className="text-[11px] text-mute">{dispo.unpriced} sans prix (hors montant)</p>}
          </div>
        </div>
      </section>

      {/* ===== Modal: apèsi Import PDF pou kliyan sa a ===== */}
      {pdfRows && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"
          onClick={() => setPdfRows(null)}>
          <div className="card p-6 max-w-2xl w-full max-h-[90vh] overflow-y-auto space-y-4"
            onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide">
                Import PDF{pdfRows.length} colis pour {client.customer_code}
              </h2>
              <button className="text-slate-400 hover:text-navy" onClick={() => setPdfRows(null)}><X size={18} /></button>
            </div>
            <div className="border border-line rounded-lg overflow-x-auto max-h-72 overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0"><tr>
                  {["Tracking ID", "Tracking Number", "Lb", "Contenu", "Date", "Heure", "Estatus"]
                    .map((h) => <th key={h} className="thc">{h}</th>)}
                </tr></thead>
                <tbody>
                  {pdfRows.map((r, i) => (
                    <tr key={i} className={i % 2 ? "bg-mist" : ""}>
                      <td className="tdc font-mono text-[11px]">{r.guia}</td>
                      <td className="tdc font-mono text-[11px]">{r.tracking_number}</td>
                      <td className="tdc text-right">{r.weight.toFixed(2)}</td>
                      <td className="tdc max-w-[110px] truncate" title={r.content}>{r.content}</td>
                      <td className="tdc whitespace-nowrap">{r.created_date}</td>
                      <td className="tdc whitespace-nowrap">{r.heure}</td>
                      <td className="tdc max-w-[110px] truncate" title={r.status_raw}>{r.status_raw}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex gap-3">
              <BusyButton className="btn" onClick={validerPdf} busy={busy} busyLabel="Import en cours…">
                {`Importer ${pdfRows.length} colis`}
              </BusyButton>
              <button className="btn btn-ghost" onClick={() => setPdfRows(null)}>Annuler</button>
            </div>
            <p className="text-[11px] text-slate-400">
              Guía = Tracking ID. Lòt kòd yo = Tracking Number. Anti-doublon aktif.
            </p>
          </div>
        </div>
      )}

      {showInvoice && client && (
        <InvoiceDialog
          client={client}
          pkgs={selectedDisponible}
          footer={footer}
          initial={replacing?.initial}
          onClose={() => setShowInvoice(false)}
          onDone={apresFacture}
        />
      )}

      {deliverPkgs && client && <AdminDeliverSheet customerCode={client.customer_code} customerName={[client.fullname, client.surname].filter(Boolean).join(" ") || client.customer_code}
        pkgs={deliverPkgs} onClose={() => setDeliverPkgs(null)} onPriceSaved={() => void load()}
        onDone={async (result) => {
          const ids = deliverPkgs.map((p) => p.id);
          setDeliverPkgs(null);
          sel.setMany(deliverPkgs.map(snap), false);
          setNotice(`${result.delivered} colis remis${result.invoice ? ` · facture ${result.invoice.invoice_number}` : ""}` +
            (result.balance_usd > 0.01 ? ` · solde du client ${result.balance_usd.toFixed(2)} USD` : " · client à jour"));
          await load();
          if (ids[0] && confirm(`Remise enregistrée (${result.delivered} colis).

Sortir le ticket de remise maintenant ?`)) setTicketPackageId(ids[0]);
        }} />}
      {specialEditor && <SpecialPackageEditor pkg={specialEditor} busy={specialBusy} canPrice={role === "admin"}
        onClose={() => !specialBusy && setSpecialEditor(null)} onSave={saveSpecial} />}
      {priceFor && <SpecialPriceDialog pkg={priceFor} onClose={() => setPriceFor(null)} onSaved={() => load()} />}
      {ticketPackageId && <RemiseTicketOverlay packageId={ticketPackageId} onClose={() => setTicketPackageId(null)} />}
    </div>
  );
}
