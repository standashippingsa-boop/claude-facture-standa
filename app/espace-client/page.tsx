"use client";
/*
 * Standa Commercial — ESPACE CLIENT (V12)
 * ═══════════════════════════════════════
 * ACCUEIL : 4 liy klikab (Disponibles · Réceptions · Factures · Historique)
 *           + Demandes de retrait ak detay koli yo.
 *
 * LOJIK KOLI
 *   RÉCEPTIONS  = tout koli ki rive epi ki POKO fakti (Disponibles anlè).
 *   DISPONIBLES = sou-ansanm Réceptions.
 *   FACTURÉS = rete sou fakti kliyan an jouk remise a konfime.
 *   LIVRÉS = soti nan lis aktif yo pou ale nan HISTORIQUE.
 *
 * PRI (V12) — règ STANDA:
 *   • Koli ki DEJA fakti  -> pri REYÈL admin nan fikse a (total_usd). Pa gen devinèt.
 *   • Koli ki poko fakti  -> ESTIMASYON GLOBAL sèlman, montre yon sèl fwa anlè lis la:
 *       Business : tout pwa yo adisyone ANVAN × pri/lb Business
 *       Lòt kont: ti koli 0.10–0.99 lb -> pri fiks (Paramètres) ; sinon pwa × pri/lb
 *       Okenn taks otomatik: sèlman taks STANDA mete sou koli a
 *     Nou PA mete yon pri sou chak kat koli ankò — sa te bay chif fo
 *     (li t ap ajoute frè fiks vil la sou CHAK koli).
 *
 * ⚠️ TOUT hooks yo deklare ANVAN nenpòt `return` kondisyonèl (règ React).
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle, ArrowLeft, Ban, Bell, BellRing, Megaphone, BookOpen, Calculator, ChevronDown, CircleCheck,
  ChevronRight, Clock, FileText, HelpCircle, KeyRound, LogOut, MapPin,
  MessageCircle, PackageCheck, Phone, ReceiptText, RefreshCw, Route, Search, ShieldCheck, Store, Trash2, Truck, X
} from "@/components/icons";
import DeleteAccountModal from "@/components/DeleteAccountModal";
import { supabase } from "@/lib/supabase";
import { safeMessage } from "@/lib/safeerror";
import {
  createRetrait, getClientByAuthId, getClientPackagesAndInvoices,
  getClientRetraits, getSmallParcelConfig
} from "@/lib/db";
import { Agence, getAgences } from "@/lib/agences";
import { autoEnablePush, isPushSupported, pushFailureMessage, reportPushFailure, subscribeToPush, unsubscribeFromPush } from "@/lib/push";
import { Client, Invoice, INTERNAL_STATUSES, Pkg, Retrait } from "@/lib/types";
import { DEPOT } from "@/lib/depot";
import { SUPPORT_PHONE } from "@/lib/branding";
import {
  DEFAULT_SMALL_PARCEL, SmallParcelConfig,
  estimateForPackages, isSmallParcel, round2, sumsWeights, villeForClient
} from "@/lib/pricing";
import { dateFr, htg, usd } from "@/lib/utils";
import { specialPackageInfo } from "@/lib/special-package";
import { hasSignificantInvoiceBalance, invoicePayableAmounts, invoiceRemainingAmounts, paymentStatusFromAmounts } from "@/lib/invoice-payable";
import Loader, { BusyButton, SavedToast, Spinner, SuccessCheck } from "@/components/Loader";
import StatusBadge from "@/components/StatusBadge";
import { StatusTimeline } from "@/components/StatusFlow";
import { WhatsAppIcon } from "@/components/site/BrandIcons";
import { openSecureDocument } from "@/lib/secure-document";
import ClientInstallCard from "@/components/ClientInstallCard";
import { announcementImageUrl, announcementMedia, getActiveAnnouncements, type Announcement } from "@/lib/announcements";
import AnnouncementCarousel, { AnnouncementMediaSlider } from "@/components/AnnouncementCarousel";
import ChallengeView from "@/components/ChallengeView";
import { useTheme, type Theme } from "@/components/ThemeToggle";
import { Moon, Sun } from "@getpapillon/papicons";
import { Gourdes, ManifestCard, ParcelCard, PickupPass, arrivalDateOf } from "@/components/ClientParcelUI";
import { getChallengeMe, type ChallengeMe } from "@/lib/challenge";
import AddressGuide from "@/components/site/AddressGuide";
import { ClientLogisticsDashboard, ClientTrackingDetails } from "@/components/ClientLogisticsDashboard";

import { useNoticeToast } from "@/lib/notify";
import PwaInstallButton from "@/components/PwaInstallButton";
type View = "home" | "disponibles" | "colisFactures" | "receptions" | "factures" | "historique" | "retraits" | "notifications" | "adresse" | "calc" | "infos" | "guideAdresse" | "challenge";
type NoticeKind = "available" | "invoice" | "pickup" | "shipment" | "announce";
type ClientNotice = {
  id: string;
  key: string;
  title: string;
  description: string;
  stamp: string;
  to: View;
  kind: NoticeKind;
  announcementId?: string;
};

const WA_NUM = SUPPORT_PHONE.replace(/\D/g, "");
const WA_LINK = `https://wa.me/${WA_NUM}`;
const NOTICE_STORAGE_PREFIX = "standa:client-notification-reads:";
const NOTICE_METADATA_KEY = "standa_notification_reads";

function localReadKeys(userId: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(`${NOTICE_STORAGE_PREFIX}${userId}`);
    const value: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(value) ? value.filter((key): key is string => typeof key === "string").slice(-40) : []);
  } catch {
    return new Set();
  }
}

function saveLocalReadKeys(userId: string, keys: Set<string>) {
  try {
    window.localStorage.setItem(`${NOTICE_STORAGE_PREFIX}${userId}`, JSON.stringify([...keys].slice(-40)));
  } catch {
    // L'aplikasyon an kontinye fonksyone menm si navigatè a entèdi storage.
  }
}

function metadataReadKeys(value: unknown): Set<string> {
  return new Set(Array.isArray(value) ? value.filter((key): key is string => typeof key === "string").slice(-40) : []);
}

// Empreinte courte et déterministe : elle sert seulement à reconnaître un avis
// déjà lu, jamais à protéger une donnée ni à identifier un client.
function noticeKey(kind: string, ...parts: Array<string | undefined | null>): string {
  const source = [kind, ...parts.map((part) => String(part ?? ""))].join("|");
  let hash = 5381;
  for (let index = 0; index < source.length; index += 1) hash = (hash * 33) ^ source.charCodeAt(index);
  return `${kind}:${(hash >>> 0).toString(36)}`;
}

/**
 * Lyen WhatsApp pou yon koli — Tracking Number ak Tracking ID nan TÈT mesaj la,
 * konsa ekip la wè imedyatman de ki koli kliyan an ap pale.
 */
function waPkgLink(p: Pkg, code: string): string {
  const tn = String(p.tracking_manual ?? "").trim() || "·";
  const id = String(p.tracking_number ?? "").trim() || "·";
  const msg =
    `Tracking Number: ${tn}\n` +
    `Tracking ID: ${id}\n` +
    `Client: ${code}\n\n` +
    `Bonjou Standa Commercial, mwen gen yon kesyon sou koli sa a.`;
  return `https://wa.me/${WA_NUM}?text=${encodeURIComponent(msg)}`;
}

/** Yon fakti prepare koli a pou remise; se livrezon ki fè li antre nan historique. */
const isInvoiced = (p: Pkg) => p.status === "Facturé" || Boolean(p.invoice_id);
const isDelivered = (p: Pkg) => p.status === "Livré";

export default function EspaceClientPage() {
  // ── HOOKS (tout ansanm, anvan tout return) ──────────────────────────────
  const router = useRouter();
  const [client, setClient] = useState<Client | null>(null);
  const [pkgs, setPkgs] = useState<Pkg[]>([]);
  const [invs, setInvs] = useState<Invoice[]>([]);
  const [retraits, setRetraits] = useState<Retrait[]>([]);
  const [agences, setAgences] = useState<Agence[]>([]);
  /** Taux USD→HTG (0 = inconnu : aucun montant en gourdes affiché). */
  const [taux, setTaux] = useState(0);
  useEffect(() => {
    fetch("/api/public/tarifs").then((res) => res.json())
      .then((json) => { if (Number(json?.taux) > 0) setTaux(Number(json.taux)); }).catch(() => undefined);
  }, []);
  const [smallCfg, setSmallCfg] = useState<SmallParcelConfig>(DEFAULT_SMALL_PARCEL);
  const [authUserId, setAuthUserId] = useState<string | null>(null);
  const [authUserMetadata, setAuthUserMetadata] = useState<Record<string, unknown>>({});
  const [readNoticeKeys, setReadNoticeKeys] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [view, setView] = useState<View>("home");
  const [detail, setDetail] = useState<Pkg | null>(null);
  const [trackQuery, setTrackQuery] = useState("");
  const [openRetrait, setOpenRetrait] = useState<string | null>(null);
  const [openInvoiceId, setOpenInvoiceId] = useState<string | null>(null);
  // Annons administrasyon an (flyer + mesaj) — yon fenèt parèt pou chak nouvo annons.
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [openAnnouncement, setOpenAnnouncement] = useState<Announcement | null>(null);
  // CHALLENGE DE NOËL : visible seulement quand une campagne est active.
  const [challenge, setChallenge] = useState<ChallengeMe | null>(null);
  const loadChallenge = () => { getChallengeMe().then(setChallenge).catch(() => undefined); };
  // Détail des paiements (montant, devise, moyen) — lu par /api/client-payments.
  // Numéro de Conduce par colis (route serveur : seulement les colis du client).
  const [conduceNums, setConduceNums] = useState<Record<string, string>>({});
  const [payments, setPayments] = useState<Array<{ id: string; invoice_id: string; amount: number; currency: "USD" | "HTG"; method: string; created_at: string }>>([]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  // Historique : période choisie (dates AAAA-MM-JJ), 30 derniers jours par défaut.
  const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const todayIso = isoDay(new Date());
  // null = aucune recherche encore : aucun colis n'est affiché tant que le client n'a pas choisi ses dates.
  const [histRange, setHistRange] = useState<{ from: string; to: string } | null>(null);
  // L'onglet Factures n'existe plus : un ancien état de navigation y menant ouvre l'historique.
  useEffect(() => { if (view === "factures") setView("historique"); }, [view]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useNoticeToast(msg, setMsg);
  const [toast, setToast] = useState<string | null>(null);

  const [menuOpen, setMenuOpen] = useState(false);
  const [showPwd, setShowPwd] = useState(false);
  const [showDelete, setShowDelete] = useState(false);
  const [pwd1, setPwd1] = useState("");
  const [pwd2, setPwd2] = useState("");
  const [pwdMsg, setPwdMsg] = useState<string | null>(null);
  useNoticeToast(pwdMsg, setPwdMsg);
  const [pwdBusy, setPwdBusy] = useState(false);

  const [calcW, setCalcW] = useState("");
  const [showPushBanner, setShowPushBanner] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  // Eta notifikasyon sou telefòn sa a — pou bouton « Activer les notifications ».
  const [pushState, setPushState] = useState<"on" | "off" | "denied" | "unsupported">("off");
  // Le client a coupé lui-même les notifications (interrupteur Paramètres) :
  // on ne les réactive plus automatiquement à l'ouverture de l'app.
  const [pushOptOut, setPushOptOut] = useState(false);
  const { theme, setTheme } = useTheme();
  const [retraitConfirmedCount, setRetraitConfirmedCount] = useState<number | null>(null);

  // Un seul chargement à la fois : sur un réseau lent, les rechargements
  // automatiques ne s'empilent plus (c'était la cause des écrans figés).
  const loadingRef = useRef(false);
  const lastLoadRef = useRef(0);
  const pendingLoadRef = useRef(false);
  const load = async (): Promise<void> => {
    // Déjà en cours : on note qu'un nouveau chargement est demandé (après une
    // action du client) et on le lance dès que le premier est fini.
    if (loadingRef.current) { pendingLoadRef.current = true; return; }
    loadingRef.current = true;
    lastLoadRef.current = Date.now();
    try { await loadNow(); } finally {
      loadingRef.current = false;
      if (pendingLoadRef.current) { pendingLoadRef.current = false; void load(); }
    }
  };
  const loadNow = async () => {
    // Session lue sur l'appareil (aucune requête) ; le serveur d'auth n'est
    // appelé que s'il n'y a pas de session locale. Avec 1000 clients, cela
    // évite 1000 appels par minute au service de connexion.
    const local = (await supabase.auth.getSession()).data.session?.user ?? null;
    const data = local ? { user: local } : (await supabase.auth.getUser()).data;
    if (!data.user) { router.replace("/espace-client/connexion"); return; }
    const userId = data.user.id;
    const metadata = (data.user.user_metadata ?? {}) as Record<string, unknown>;
    setAuthUserId(userId);
    setAuthUserMetadata(metadata);
    const cachedReads = localReadKeys(userId);
    const remoteReads = metadataReadKeys(metadata[NOTICE_METADATA_KEY]);
    const mergedReads = new Set([...cachedReads, ...remoteReads]);
    setReadNoticeKeys(mergedReads);
    saveLocalReadKeys(userId, mergedReads);

    const [c, cfg, ag] = await Promise.all([
      getClientByAuthId(userId),
      getSmallParcelConfig(),
      getAgences().catch(() => [])
    ]);

    setClient(c); setSmallCfg(cfg); setAgences(ag);
    if (c?.customer_code) {
      const [{ pkgs: p, invs: i }, rs] = await Promise.all([
        getClientPackagesAndInvoices(c.customer_code),
        getClientRetraits(c.customer_code)
      ]);
      setPkgs(p); setInvs(i); setRetraits(rs);
      loadChallenge();
      // Les annonces s'affichent en diaporama sur l'accueil (pas de fenêtre automatique).
      getActiveAnnouncements().then(setAnnouncements).catch(() => undefined);
      // Canal à part : si le détail des paiements échoue, le reste de l'espace s'affiche quand même.
      supabase.auth.getSession().then(({ data: sessionData }) => {
        const token = sessionData.session?.access_token;
        if (!token) return;
        fetch("/api/client-conduces", { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" })
          .then((response) => response.json())
          .then((json) => { if (json?.ok && json.conduces) setConduceNums(json.conduces as Record<string, string>); })
          .catch(() => undefined);
        return fetch("/api/client-payments", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) })
          .then((response) => response.json())
          .then((json) => { if (json?.ok && Array.isArray(json.payments)) setPayments(json.payments); });
      }).catch(() => undefined);
    }
    setLoading(false);
  };
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [router]);

  /**
   * Premye koneksyon sou APARÈY sa a: montre demann otorizasyon an pou KLIYAN
   * sa a. Demann natif la dwe soti apre yon klik "Activer"; Chrome, Safari ak
   * Android bloke demann ki lanse otomatikman san aksyon kliyan an.
   *
   * "v2" (2026-09-27): STANDA mande pou TOUT kliyan jwenn demann sa a ankò,
   * menm sa ki te fè "Pas maintenant" anvan — clé localStorage la chanje non
   * yon sèl fwa pou sa. Yon dezyèm "Pas maintenant" apre jodi a rete respekte
   * san nou pa re-mande chak jou (pa gen okenn lòt chanjman pou vèsyon sa a).
   */
  const PUSH_DISMISS_KEY_PREFIX = "standa:push-permission-dismissed-v2:";
  const PUSH_OPTOUT_KEY_PREFIX = "standa:push-off:";
  useEffect(() => {
    const customerCode = client?.customer_code;
    if (!customerCode) return;
    if (!isPushSupported()) { setPushState("unsupported"); return; }
    let dismissed = false;
    let optOut = false;
    try {
      dismissed = window.localStorage.getItem(`${PUSH_DISMISS_KEY_PREFIX}${customerCode}`) === "1";
      optOut = window.localStorage.getItem(`${PUSH_OPTOUT_KEY_PREFIX}${customerCode}`) === "1";
    } catch { /* ignore */ }
    setPushOptOut(optOut);
    if (optOut) { setPushState("off"); return; }
    // Fenèt otorizasyon telefòn nan parèt dirèkteman lè kliyan an antre.
    // Si navigatè a mande yon tap (iPhone), fenèt pa nou an parèt kòm sekou.
    void autoEnablePush(() => subscribeToPush(customerCode)).then((state) => {
      if (state === "prompt-needed" && !dismissed) setShowPushBanner(true);
      setPushState(state === "ok" ? "on" : state === "denied" ? "denied" : state === "unsupported" ? "unsupported" : "off");
    });
  }, [client?.customer_code]);

  const dismissPushBanner = () => {
    setShowPushBanner(false);
    try {
      if (client?.customer_code) window.localStorage.setItem(`${PUSH_DISMISS_KEY_PREFIX}${client.customer_code}`, "1");
    } catch { /* ignore */ }
  };

  const activatePush = async () => {
    if (!client?.customer_code || pushBusy) return;
    setPushBusy(true);
    try {
      const r = await subscribeToPush(client.customer_code);
      if (r.ok) {
        setToast("Notifications activées."); setPushState("on"); setPushOptOut(false); dismissPushBanner();
        try { window.localStorage.removeItem(`${PUSH_OPTOUT_KEY_PREFIX}${client.customer_code}`); } catch { /* ignore */ }
      }
      else if (r.reason === "denied") { setPushState("denied"); setToast("Notifications refusées · activez les notifications depuis les réglages de votre navigateur si vous changez d'avis."); dismissPushBanner(); }
      // La bannière reste affichée : le client peut simplement réessayer.
      else { setToast(pushFailureMessage(r.reason)); void reportPushFailure(r.reason ?? "inconnu"); }
    } finally { setPushBusy(false); }
  };

  /** Interrupteur « Notifications » de l'écran Paramètres. */
  const togglePush = async () => {
    if (!client?.customer_code || pushBusy) return;
    if (pushState !== "on") { await activatePush(); return; }
    setPushBusy(true);
    try {
      await unsubscribeFromPush();
      try { window.localStorage.setItem(`${PUSH_OPTOUT_KEY_PREFIX}${client.customer_code}`, "1"); } catch { /* ignore */ }
      setPushOptOut(true);
      setPushState("off");
      setToast("Notifications désactivées sur ce téléphone. Les courriels continuent d'arriver.");
    } finally { setPushBusy(false); }
  };

  /**
   * MIZAJOU OTOMATIK (pwen 4) — chanjman admin fè nan Paramètres (tarif, ti koli,
   * statut koli) desann pou kont yo: lè kliyan an retounen sou onglè a, epi chak
   * 60 segond pandan app la louvri. Silansye: pa gen spinner, pa gen toast.
   */
  useEffect(() => {
    // Retour sur l'app : rechargement seulement si le dernier date de plus de 15 s.
    const silent = () => { if (document.visibilityState === "visible" && Date.now() - lastLoadRef.current > 15000) void load(); };
    document.addEventListener("visibilitychange", silent);
    window.addEventListener("focus", silent);
    const timer = setInterval(silent, 60000);
    return () => {
      document.removeEventListener("visibilitychange", silent);
      window.removeEventListener("focus", silent);
      clearInterval(timer);
    };
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, []);

  // ── Aksyon ──────────────────────────────────────────────────────────────
  /**
   * ACTUALISER (pwen 6) — remonte TOUT done yo: pwofil, tarif (Paramètres),
   * koli, fakti, demann retrait. Ansyen done yo rete sou ekran an pandan tan
   * an (koli yo pa disparèt), yo ranplase sèlman lè nouvo yo fin desann.
   * Ilustrasyon an ap vire jiskaske li fini, epi ✅ vèt la parèt.
   */
  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    window.location.reload();
  };
  const logout = async () => { await supabase.auth.signOut(); router.replace("/espace-client/connexion"); };

  const changePassword = async () => {
    setPwdMsg(null);
    if (pwd1.length < 8) { setPwdMsg("Le mot de passe doit contenir au moins 8 caractères."); return; }
    if (pwd1 !== pwd2) { setPwdMsg("Les deux mots de passe ne correspondent pas."); return; }
    setPwdBusy(true);
    try {
      const { error } = await supabase.auth.updateUser({ password: pwd1 });
      if (error) throw error;
      const { data: auth } = await supabase.auth.getUser();
      if (auth.user) {
        // Le mot de passe vit uniquement dans Supabase Auth. Cette écriture
        // supprime aussi un ancien marqueur de changement obligatoire.
        await supabase.from("clients").update({ must_change_password: false }).eq("auth_user_id", auth.user.id);
      }
      setPwd1(""); setPwd2("");
      setShowPwd(false); setPwdMsg(null);
      setToast("Votre mot de passe a été modifié");
    } catch (e: unknown) { setPwdMsg(safeMessage(e)); }
    finally { setPwdBusy(false); }
  };

  const toggleSel = (id: string) =>
    setSel((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const notifierRetrait = async () => {
    if (!client || !sel.size) return;
    // GAD: sèlman koli "Disponible" ka antre nan yon demann retrait.
    const chosen = pkgs.filter((p) => sel.has(p.id) && p.status === "Disponible");
    if (!chosen.length) { setMsg("Seuls les colis disponibles peuvent être ajoutés à une demande de retrait."); return; }
    setBusy(true);
    try {
      await createRetrait(client, chosen);
      setRetraits(await getClientRetraits(client.customer_code));
      setSel(new Set());
      setMsg(null);
      setRetraitConfirmedCount(chosen.length);
    } catch (e: unknown) { setMsg(safeMessage(e)); }
    finally { setBusy(false); }
  };

  /**
   * BOUTON/JÈS "TOUNEN" TELEFÒN NAN (Android) — PA DWE KITE APP LA.
   * ═══════════════════════════════════════════════════════════════════
   * App la itilize yon sèl "page" (/espace-client) epi li chanje "ekran"
   * yo (view, detay koli, modal...) jis ak eta React — URL la pa chanje.
   * Rezilta: istwa navigatè a pa konn anyen sou chanjman sa yo, donk lè
   * kliyan an peze/rale bouton tounen telefòn lan, OS la jwenn "anyen pou
   * tounen sou li" epi li KITE app la — menm si gen yon ekran ki te
   * ouvri anndan app la.
   *
   * Solisyon: nou kenbe TOUJOU yon "antre gad" anplis nan istwa a. Chak
   * fwa yon "tounen" rive, nou fèmen bagay ki pi "anlè" a (modal, detay
   * koli, oswa vi aktyèl la) epi nou remete yon nouvo antre gad — jiskaske
   * nou rive sou akèy san anyen louvri, kote nou kite pwochen "tounen" an
   * kite app la vrèman (konpòtman nòmal yon app Android sou ekran rasin).
   */
  const closeTopmostScreen = (): boolean => {
    if (openAnnouncement) { closeAnnouncement(); return true; }
    if (menuOpen) { setMenuOpen(false); return true; }
    if (showPwd) { setShowPwd(false); return true; }
    if (showDelete) { setShowDelete(false); return true; }
    if (detail) { setDetail(null); return true; }
    if (retraitConfirmedCount !== null) { setRetraitConfirmedCount(null); return true; }
    if (showPushBanner) { dismissPushBanner(); return true; }
    if (view === "guideAdresse") { setView("infos"); return true; }
    if (view !== "home") { setView("home"); return true; }
    return false;
  };
  const closeTopmostScreenRef = useRef(closeTopmostScreen);
  closeTopmostScreenRef.current = closeTopmostScreen;

  useEffect(() => {
    history.pushState({ standaBackGuard: true }, "");
    const onPopState = () => {
      if (closeTopmostScreenRef.current()) history.pushState({ standaBackGuard: true }, "");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // ── Gad kondisyonèl (apre TOUT hooks) ───────────────────────────────────
  if (loading) return <Loader />;

  if (!client) return (
    <div className="min-h-screen bg-mist grid place-items-center p-6">
      <div className="card p-8 max-w-md text-center space-y-4">
        <p className="text-sm text-slate-600">Votre profil est introuvable. Contactez Standa Commercial.</p>
        <button className="btn justify-center w-full" onClick={logout}>Se déconnecter</button>
      </div>
    </div>
  );

  const non = [client.fullname, client.surname].filter(Boolean).join(" ").trim();

  if (client.account_status !== "Actif" || !client.customer_code) {
    return (
      <div className="min-h-screen bg-mist grid place-items-center p-6">
        <div className="card p-8 max-w-md w-full text-center space-y-4">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo.png" alt="" className="mx-auto h-14 object-contain" />
          <Clock className="mx-auto text-amber-500" size={44} />
          <h1 className="text-lg font-extrabold text-navy">Votre compte est en attente d&apos;activation</h1>
          <p className="text-sm text-slate-600">
            {non} : l&apos;équipe Standa Commercial vérifie vos informations. Dès que votre compte sera activé,
            vous recevrez votre adresse de dépôt aux USA et pourrez utiliser tous nos services.
          </p>
          <a className="btn btn-wa justify-center w-full" href={WA_LINK} target="_blank" rel="noreferrer">
            <WhatsAppIcon size={15} /> Contactez STANDA sur WhatsApp
          </a>
          <button className="btn btn-ghost justify-center w-full" onClick={logout}>
            <LogOut size={15} /> Se déconnecter
          </button>
          <button className="w-full text-center text-xs font-semibold text-red-600 hover:underline" onClick={() => setShowDelete(true)}>
            Supprimer mon compte
          </button>
        </div>
        {showDelete && <DeleteAccountModal whatsappHref={WA_LINK} onClose={() => setShowDelete(false)} />}
      </div>
    );
  }

  // ── Klasman koli yo ─────────────────────────────────────────────────────
  // Yon koli rete nan "Disponible" (menm si li deja facturé) tout tan li poko
  // Livré — se konsa ajan pwen de retrait la deja konsidere l tou (READY_STATUSES
  // = Disponible + Facturé nan PickupAgentPortal.tsx). Se PEMAN + LIVREZON ki fè
  // l soti, pa fakti a sèl. Li rete vizib TOU sou fakti li (onglet Factures).
  const historique = pkgs.filter(isDelivered);
  // Yon koli kliyan an mete nan yon demann retrait SOTI nan "Disponible" pou
  // l parèt nan "Retrait" — jiskaske admin nan fakti l (li janbe nan "Facturé"),
  // epi "Livré" voye l nan Historique. Se statut REYÈL koli a ki deside: yon
  // demann ki pa gen koli "Disponible" ankò pa parèt nan Retrait.
  const statusByTracking = new Map(pkgs.map((p) => [p.tracking_number, p.status]));
  const activeRetraits = retraits
    .filter((retrait) => retrait.status !== "Remis")
    .map((retrait) => {
      const items = (retrait.items ?? []).filter((item) => statusByTracking.get(item.tracking_number) === "Disponible");
      return { ...retrait, items, package_count: items.length, total_weight: round2(items.reduce((s, item) => s + (Number(item.weight) || 0), 0)) };
    })
    .filter((retrait) => retrait.items.length > 0);
  const retraitTrackings = new Set(activeRetraits.flatMap((retrait) => retrait.items.map((item) => item.tracking_number)));
  const receptionsAll = pkgs.filter((p) => !isDelivered(p));
  const disponibles = receptionsAll.filter((p) => p.status === "Disponible" || p.status === "Facturé");
  // Yon koli facturé pa dwe parèt nan "Miami" — l ap parèt SÈLMAN nan "Disponible".
  const nonFactures = disponibles.filter((p) => !isInvoiced(p));
  // "Arrivé en Haïti" (ak pi lwen) parèt ANLÈ "Reçu à Miami" — pwogrè a
  // detèmine lòd la tout tan, pa dat kreyasyon an.
  const progressRank = (status: string) => {
    const idx = INTERNAL_STATUSES.indexOf(status as (typeof INTERNAL_STATUSES)[number]);
    return idx < 0 ? -1 : idx;
  };
  const autres = receptionsAll
    .filter((p) => p.status !== "Disponible" && p.status !== "Facturé")
    .sort((a, b) => progressRank(b.status) - progressRank(a.status));

  const poidsDe = (list: Pkg[]) => round2(list.reduce((s, p) => s + (Number(p.weight) || 0), 0));
  const enGourdes = (value: number | null | undefined) => (taux > 0 && Number(value) > 0 ? round2(Number(value) * taux) : null);
  /** Estimation + taxes posées par STANDA sur ces colis. */
  const estimation = (list: Pkg[]) => {
    const est = estimateForPackages(list.map((p) => Number(p.weight) || 0), client.account_type, villeForClient(client), smallCfg);
    if (!est) return null;
    const perPackage = round2(list.reduce((s, p) => s + (Number(p.tax_usd) || 0), 0));
    return { ...est, taxes: perPackage, total: round2(est.total + perPackage) };
  };

  const clientName = non || client.customer_code;
  const activePackage = autres.find((p) => ["En transit", "Arrivé en Haïti", "En route vers agence"].includes(p.status))
    ?? autres[0]
    ?? disponibles[0]
    ?? null;
  // "Disponible" et "Facturé" comptés séparément sur l'accueil — un colis
  // facturé reste dans la liste "Disponibles" (règle métier inchangée),
  // mais les 2 tuiles de l'accueil doivent montrer chacune son propre compte.
  const disponiblesOnly = disponibles.filter((p) => p.status === "Disponible" && !retraitTrackings.has(p.tracking_number));
  const facturesOnly = disponibles.filter((p) => p.status === "Facturé");
  const dispoCount = disponiblesOnly.length;
  const factureCount = facturesOnly.length;
  const isSpecialPkg = (pkg: Pkg) => specialPackageInfo(pkg).isSpecial;
  const dispoPriced = disponiblesOnly.filter((pkg) => !isSpecialPkg(pkg));
  const dispoSpecialCount = disponiblesOnly.length - dispoPriced.length;
  const dispoEst = dispoPriced.length ? estimation(dispoPriced) : null;
  const dispoWeight = poidsDe(disponiblesOnly);
  const pkgEstimate = (pkg: Pkg): number | null => {
    if (!dispoEst || isSpecialPkg(pkg)) return null;
    const w = Number(pkg.weight) || 0;
    if (w <= 0) return null;
    return round2(w * dispoEst.perLb + (Number(pkg.tax_usd) || 0));
  };
  const trackQueryNorm = trackQuery.trim().toLowerCase();
  const trackMatches = trackQueryNorm.length < 2 ? [] : pkgs.filter((p) =>
    p.tracking_number?.toLowerCase().includes(trackQueryNorm)
    || p.tracking_manual?.toLowerCase().includes(trackQueryNorm)
    || (p.content ?? "").toLowerCase().includes(trackQueryNorm)
  ).slice(0, 5);
  const outstandingBalanceUsd = round2(invs.reduce((total, invoice) => (
    hasSignificantInvoiceBalance(invoice) ? total + invoiceRemainingAmounts(invoice).remainingUsd : total
  ), 0));
  const outstandingBalanceHtg = round2(invs.reduce((total, invoice) => (
    hasSignificantInvoiceBalance(invoice) ? total + invoiceRemainingAmounts(invoice).remainingHtg : total
  ), 0));
  // ── Sant notifikasyon (V13) ──────────────────────────────────────────────
  // Chak evènman VRE (yon fakti, yon demann retrait, yon koli ki disponib)
  // pran SA PWÒP LIY pou tèt li, epi li rete la pou tout tan — se sèlman
  // kantite fakti/demann/koli ki egziste ki chanje lis la, jamè yon nouvo
  // evènman ki "efase" yon ansyen. Se konsa mesaj yo pa disparèt.
  const clientNotifications: ClientNotice[] = [];

  for (const item of announcements) {
    clientNotifications.push({
      id: `announce-${item.id}`,
      key: noticeKey("announce", item.id),
      title: item.title,
      description: item.body ? item.body.slice(0, 120) : "Nouvelle annonce Standa Commercial",
      stamp: dateFr(item.created_at),
      to: "notifications",
      kind: "announce",
      announcementId: item.id
    });
  }
  if (nonFactures.length > 0) {
    clientNotifications.push({
      id: "available",
      key: noticeKey("available", ...nonFactures.map((pkg) => `${pkg.id}:${pkg.status}`).sort()),
      title: nonFactures.length === 1 ? "Votre colis est disponible" : `${nonFactures.length} colis sont disponibles`,
      description: "Venez à votre agence avec une pièce d'identité.",
      stamp: "À l'instant",
      to: "disponibles",
      kind: "available"
    });
  }
  // Yon liy PA fakti — pa sèlman dènye a. Yon fakti pa janm disparèt lis la.
  for (const invoice of invs) {
    clientNotifications.push({
      id: `invoice-${invoice.id}`,
      key: noticeKey("invoice", invoice.id ?? invoice.invoice_number, invoice.created_at),
      title: "Facture disponible",
      description: invoice.invoice_number ? `Facture ${invoice.invoice_number} disponible dans votre espace.` : "Une facture est disponible dans votre espace.",
      stamp: invoice.created_at ? dateFr(invoice.created_at) : "Récemment",
      to: "colisFactures",
      kind: "invoice"
    });
  }
  // Yon liy PA demann retrait — statut aktyèl la parèt, men demann lan
  // pa disparèt lis la lè statut li chanje, yon lòt demann rive, elatriye.
  for (const retrait of retraits) {
    clientNotifications.push({
      id: `pickup-${retrait.id}`,
      key: noticeKey("pickup", retrait.id, retrait.status, retrait.created_at),
      title: `Retrait · ${retrait.status}`,
      description: retrait.status === "Remis"
        ? `${retrait.package_count} colis remis.`
        : retrait.status === "Préparé"
          ? "Votre demande est préparée à l'agence."
          : "Votre demande de retrait est en cours de préparation.",
      stamp: retrait.created_at ? dateFr(retrait.created_at) : "Récemment",
      to: "retraits",
      kind: "pickup"
    });
  }
  if (activePackage) {
    clientNotifications.push({
      id: `shipment-${activePackage.id}`,
      key: noticeKey("shipment", activePackage.id, activePackage.status, activePackage.received_at ?? activePackage.created_date),
      title: "Colis en cours d'acheminement",
      description: `${activePackage.tracking_number || "Votre colis"} · ${activePackage.status || "Statut en cours"}`,
      stamp: "Actualisé",
      to: "receptions",
      kind: "shipment"
    });
  }
  // `invs` ak `retraits` deja triye pi resan an premye (getClientPackagesAndInvoices
  // / getClientRetraits) — nou pa bezwen re-triye, jis gwoupe pa kategori.

  const unreadNotifications = clientNotifications.filter((notice) => !readNoticeKeys.has(notice.key));

  const markNoticesRead = (notices: ClientNotice[]) => {
    if (!notices.length) return;
    const keys = notices.map((notice) => notice.key);
    const updated = new Set([...readNoticeKeys, ...keys]);
    setReadNoticeKeys(updated);

    if (!authUserId) return;
    saveLocalReadKeys(authUserId, updated);

    // Auth ne permet à un client de modifier que son propre user_metadata.
    // Les clés gardées ici ne sont que des accusés de lecture, jamais des
    // données de colis, d'identité ou de facturation.
    const nextMetadata = { ...authUserMetadata, [NOTICE_METADATA_KEY]: [...updated].slice(-40) };
    setAuthUserMetadata(nextMetadata);
    void supabase.auth.updateUser({ data: nextMetadata });
  };

  const openNotifications = () => {
    markNoticesRead(clientNotifications);
    setView("notifications");
  };

  const openNotice = (notice: ClientNotice) => {
    markNoticesRead([notice]);
    if (notice.announcementId) { setOpenAnnouncement(announcements.find((item) => item.id === notice.announcementId) ?? null); return; }
    setView(notice.to);
  };
  const closeAnnouncement = () => {
    if (openAnnouncement) {
      try {
        const seen: string[] = JSON.parse(localStorage.getItem("standa:announcements-seen") || "[]");
        localStorage.setItem("standa:announcements-seen", JSON.stringify([...new Set([...seen, openAnnouncement.id])].slice(-50)));
      } catch { /* noop */ }
    }
    setOpenAnnouncement(null);
  };

  const NotificationIcon = ({ kind, size = 18 }: { kind: NoticeKind; size?: number }) => {
    if (kind === "available") return <PackageCheck size={size} />;
    if (kind === "invoice") return <ReceiptText size={size} />;
    if (kind === "pickup") return <BellRing size={size} />;
    if (kind === "announce") return <Megaphone size={size} />;
    return <Route size={size} />;
  };

  /** Rezime yon lis koli: kantite, pwa total, epi pri (reyèl oswa estimasyon). */
  const Totaux = ({ list, reel }: { list: Pkg[]; reel?: boolean }) => {
    const w = poidsDe(list);
    // "Disponible" mélange désormais des colis déjà facturés (prix réel,
    // fixé — jamais une estimation) et des colis pas encore facturés (prix
    // seulement estimé). On sépare les deux pour ne jamais afficher un prix
    // "estimé" sur un colis dont le montant est en réalité déjà arrêté.
    const facturedItems = list.filter(isInvoiced);
    const nonFacturedItems = reel ? [] : list.filter((p) => !isInvoiced(p));
    const totalFacture = round2(facturedItems.reduce((s, p) => s + (Number(p.total_usd) || 0), 0));
    const nonFacturedPriced = nonFacturedItems.filter((pkg) => !specialPackageInfo(pkg).isSpecial);
    const totalFactureHtg = round2(facturedItems.reduce((s, p) => s + (Number(p.total_htg) || 0), 0));
    const est = nonFacturedPriced.length ? estimation(nonFacturedPriced) : null;
    return (
      <div className="rounded-3xl border border-sky-100 bg-white p-4 shadow-sm">
        <div className="grid grid-cols-2 gap-3">
          <div className="flex items-start gap-2.5">
            <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#eaf4ff] text-[#1466b8]"><PackageCheck size={17} /></span>
            <div>
            <p className="text-[10px] font-bold uppercase tracking-wide text-mute">Total des colis</p>
            <p className="text-2xl font-extrabold text-ink leading-tight">{list.length}</p>
            </div>
          </div>
          <div className="flex items-start justify-end gap-2.5 text-right">
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wide text-mute">Poids total</p>
              <p className="text-2xl font-extrabold text-ink leading-tight">{w.toFixed(2)} <span className="text-sm">lb</span></p>
            </div>
            <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#eaf4ff] text-[#1466b8]"><Route size={17} /></span>
          </div>
        </div>
        {facturedItems.length > 0 && totalFacture > 0 && (
          <div className="mt-3 pt-3 border-t border-line flex items-center justify-between">
            <span className="text-[12px] text-mute">Total facturé{!reel ? ` (${facturedItems.length} colis)` : ""}</span>
            <span className="text-xl font-extrabold text-navy text-right">{usd(totalFacture)}<Gourdes value={totalFactureHtg || enGourdes(totalFacture)} /></span>
          </div>
        )}
        {est && (
          <div className="mt-3 pt-3 border-t border-line space-y-1.5">
            <p className="text-[11px] font-bold uppercase tracking-wide text-mute">Estimation · {nonFacturedItems.length} colis pas encore facturés</p>
            <div className="flex items-center justify-between text-[13px]">
              <span className="text-mute">Transport estimé</span>
              <span className="font-semibold text-ink">{usd(est.subtotal)}</span>
            </div>
            <div className="flex items-center justify-between text-[13px]">
              <span className="text-mute">Taxe</span>
              <span className="font-semibold text-ink">{est.taxes > 0 ? usd(est.taxes) : "·"}</span>
            </div>
            <div className="flex items-center justify-between pt-1.5 border-t border-line">
              <span className="text-[13px] font-bold text-ink">Total estimé</span>
              <span className="text-xl font-extrabold text-navy text-right">{usd(est.total)}<Gourdes value={enGourdes(est.total)} /></span>
            </div>
          </div>
        )}
        {!est && !reel && !facturedItems.length && (
          <p className="mt-3 pt-3 border-t border-line text-[11px] text-amber-700">
            Le tarif de votre ville n&apos;est pas encore configuré. Contactez STANDA sur WhatsApp.
          </p>
        )}
      </div>
    );
  };

  const AvailableEmpty = () => (
    <div className="relative overflow-hidden rounded-[28px] border border-sky-100 bg-gradient-to-b from-sky-50 to-white px-6 py-10 text-center shadow-sm">
      <div className="relative mx-auto grid h-20 w-20 place-items-center rounded-[26px] border border-white bg-white text-[#1466b8] shadow-[0_15px_28px_-16px_rgba(14,83,172,.45)]">
        <PackageCheck size={36} strokeWidth={1.55} />
      </div>
      <h2 className="relative mt-5 text-[17px] font-extrabold text-navy">Aucun colis disponible</h2>
      <p className="relative mx-auto mt-2 max-w-[260px] text-[13px] leading-relaxed text-mute">
        Dès que vos colis seront prêts à votre agence, ils apparaîtront ici.
      </p>
    </div>
  );

  /** Bouton « Activer les notifications » : eta reyèl telefòn nan + aksyon. */
  const NotificationButton = ({ compact = false }: { compact?: boolean }) => {
    if (pushState === "unsupported") {
      return compact ? <p className="rounded-2xl bg-mist px-4 py-3 text-xs text-mute">Ce téléphone ou ce navigateur ne reçoit pas les notifications. Sur iPhone, installez d&apos;abord l&apos;application sur l&apos;écran d&apos;accueil.</p> : null;
    }
    if (pushState === "on") {
      return <p className="flex min-h-[52px] items-center gap-3 rounded-2xl bg-emerald-50 px-4 text-sm font-bold text-emerald-800"><BellRing size={18} /> Notifications activées sur ce téléphone</p>;
    }
    if (pushState === "denied") {
      return <div className={`rounded-2xl bg-amber-50 px-4 py-3 text-amber-900 ${compact ? "" : "client-enter"}`}>
        <p className="flex items-center gap-2 text-sm font-bold"><Bell size={17} /> Notifications bloquées</p>
        <p className="mt-1 text-xs leading-relaxed">Pour les activer : touchez le cadenas à côté de l&apos;adresse du site (ou les réglages de l&apos;application), puis autorisez les notifications. Revenez ensuite ici.</p>
      </div>;
    }
    return <button type="button" onClick={activatePush} disabled={pushBusy}
      className={`flex w-full items-center justify-center gap-2 rounded-2xl bg-navy font-bold text-white disabled:opacity-60 ${compact ? "min-h-[52px] text-[15px]" : "client-enter min-h-12 text-sm"}`}>
      {pushBusy ? <Spinner size={16} /> : <BellRing size={17} />} {pushBusy ? "Activation…" : "Activer les notifications"}
    </button>;
  };

  /** Lis demann retrait yo — sèvi ni sou Akèy (rezime), ni sou paj Retrait la. */
  const RetraitsList = ({ list = retraits }: { list?: Retrait[] }) => (
    <>
      {list.map((r) => {
        const open = openRetrait === r.id;
        return (
          <div key={r.id} className="card overflow-hidden">
            <button className="w-full p-4 flex items-center justify-between gap-3 text-left"
              onClick={() => setOpenRetrait(open ? null : r.id)}>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-ink">
                  {r.package_count} colis · {Number(r.total_weight).toFixed(2)} lb
                </p>
                <p className="text-xs text-mute mt-0.5">{dateFr(r.created_at)}</p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className={`pill ${r.status === "Remis" ? "pill-green" : r.status === "Préparé" ? "pill-blue" : "pill-amber"}`}>
                  <span className="pill-dot" /> {r.status}
                </span>
                <ChevronDown size={15} className={`text-slate-400 transition-transform ${open ? "rotate-180" : ""}`} />
              </div>
            </button>
            {open && (
              <div className="border-t border-line divide-y divide-line">
                {(r.items ?? []).length === 0
                  ? <p className="px-4 py-3 text-xs text-mute">Le détail des colis n&apos;est pas disponible.</p>
                  : (r.items ?? []).map((it, i) => (
                    <div key={it.id ?? i} className="px-4 py-2.5">
                      <div className="flex items-center justify-between gap-3">
                        <p className="font-mono text-[12px] font-bold text-ink truncate">{it.tracking_number || "·"}</p>
                        <span className="text-[12px] font-semibold text-ink shrink-0">
                          {Number(it.weight) > 0 ? `${Number(it.weight).toFixed(2)} lb` : "·"}
                        </span>
                      </div>
                      <p className="text-[11px] text-mute truncate mt-0.5">
                        {it.tracking_manual || "·"} · {it.content || "·"}
                      </p>
                    </div>
                  ))}
              </div>
            )}
          </div>
        );
      })}
    </>
  );

  const PkgCard = ({ p, check, price }: { p: Pkg; check?: boolean; price?: number | null }) => {
    const facture = Number(p.total_usd) > 0 && isInvoiced(p);
    // Un colis déjà facturé reste visible dans "Disponible" (il attend d'être
    // payé et retiré), mais ne peut pas entrer dans une NOUVELLE demande de retrait.
    // Un colis spécial attend son prix (fixé par STANDA sur la facture) avant de pouvoir être retiré.
    const special = specialPackageInfo(p).isSpecial;
    const specialPending = special && !facture;
    const selectable = !check || (p.status === "Disponible" && !specialPending);
    const shownHtg = facture ? (Number(p.total_htg) > 0 ? Number(p.total_htg) : enGourdes(Number(p.total_usd))) : enGourdes(price);
    return <ParcelCard p={p} htg={shownHtg} conduce={p.conduce_id ? conduceNums[p.conduce_id] : null} onOpen={() => setDetail(p)} price={price} invoicedPrice={facture ? Number(p.total_usd) : null}
      special={special}
      selector={check ? { selected: sel.has(p.id), disabled: !selectable, title: selectable ? undefined : specialPending ? "Colis spécial · en attente du prix fixé par STANDA." : "Colis déjà facturé · réglez la facture pour le retirer.", onToggle: () => toggleSel(p.id) } : undefined} />;
  };

  const Empty = ({ t }: { t: string }) => (
    <div className="card p-10 text-center text-mute text-sm">{t}</div>
  );

  // ── Kalkilatris ─────────────────────────────────────────────────────────
  const w = Number(calcW.replace(",", "."));
  const calcOk = Number.isFinite(w) && w > 0;
  const calcRes = calcOk ? estimateForPackages([w], client.account_type, villeForClient(client), smallCfg) : null;

  // ── Bare navigasyon anba ────────────────────────────────────────────────
  const NavBtn = ({ icon: Icon, label, to, href }: {
    icon: typeof FileText; label: string; to?: View; href?: string;
  }) => {
    const active = to && view === to;
    const cls = `client-nav-item flex-1 flex flex-col items-center gap-0.5 py-2 ${active ? "text-navy" : "text-slate-400"}`;
    const inner = <><Icon size={20} /><span className="text-[10px] font-semibold">{label}</span></>;
    return href
      ? <a href={href} target="_blank" rel="noreferrer" className={cls}>{inner}</a>
      : <button className={cls} onClick={() => to && setView(to)}>{inner}</button>;
  };

  return (
    <div className="client-app min-h-screen pb-24">

      {/* ══ EN-TÊTE CLIENT ══ */}
      <header className="client-app-header sticky top-0 z-30">
        <div className="client-header-inner mx-auto flex h-[78px] items-center gap-2.5 px-4">
          <div className="relative flex min-w-0 flex-1 items-center gap-3">
            <button aria-label="Mon compte" onClick={() => setMenuOpen((v) => !v)}
              className="client-header-profile p-1.5" style={{ background: "#fff" }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/logo.png" alt="Standa Commercial" className="h-full w-full object-contain" />
            </button>
            <div className="min-w-0">
              <p className="truncate text-sm font-extrabold text-white">{clientName}</p>
              <p className="mt-0.5 truncate text-[11px] font-medium tracking-wide text-white/70">{client.customer_code}</p>
            </div>
          </div>

          <button onClick={refresh} disabled={refreshing} aria-label="Actualiser"
            title="Mettre à jour toutes les données"
            className="client-header-icon">
            {refreshing
              ? <Spinner size={19} />
              : toast ? <SuccessCheck size={20} /> : <RefreshCw size={19} />}
          </button>

          <button onClick={() => setView("infos")} aria-label="Messages et aide" title="Messages et aide"
            className="client-header-icon">
            <MessageCircle size={20} />
          </button>

          <PwaInstallButton appName="STANDA" className="client-header-icon !h-10 !w-9 !rounded-xl" />

          <button onClick={openNotifications} aria-label="Notifications" title="Notifications"
            className="client-header-icon relative">
            <BellRing size={19} />
            {unreadNotifications.length > 0 && <span className="client-notification-count">{Math.min(unreadNotifications.length, 9)}</span>}
          </button>
        </div>
      </header>

      {/* ══ ANNONCE — flyer + message de l'administration ══ */}
      {openAnnouncement && (
        <div className="fixed inset-0 z-[85] flex items-end justify-center bg-slate-950/60 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label={openAnnouncement.title} onClick={closeAnnouncement}>
          <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-t-[28px] bg-white sm:rounded-[28px]" onClick={(e) => e.stopPropagation()}>
            <AnnouncementMediaSlider media={announcementMedia(openAnnouncement)} title={openAnnouncement.title} />
            <div className="p-5">
              <p className="text-lg font-extrabold text-navy">{openAnnouncement.title}</p>
              {openAnnouncement.body && <p className="mt-2 whitespace-pre-line text-[15px] leading-relaxed text-ink">{openAnnouncement.body}</p>}
              <button type="button" onClick={closeAnnouncement} className="mt-5 flex min-h-12 w-full items-center justify-center rounded-2xl bg-navy text-[15px] font-bold text-white">Fermer</button>
            </div>
          </div>
        </div>
      )}

      {/* ══ PARAMÈTRES — écran plein, lignes groupées façon réglages Android ══ */}
      {menuOpen && (() => {
        const pushOn = pushState === "on";
        const pushLocked = pushState === "denied" || pushState === "unsupported";
        const pushSub = pushState === "unsupported"
          ? "Non disponible sur ce navigateur. Sur iPhone, installez d'abord l'application sur l'écran d'accueil."
          : pushState === "denied"
            ? "Bloquées dans les réglages du téléphone"
            : pushOn ? "Colis reçus à Miami, colis disponibles" : "Désactivées sur ce téléphone";
        const initials = clientName.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "S";
        const Row = ({ icon, label, sub, onClick, right, danger = false, checked }: {
          icon: ReactNode; label: string; sub?: string; onClick?: () => void; right?: ReactNode; danger?: boolean; checked?: boolean;
        }) => {
          const inner = <>
            <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-full ${danger ? "bg-red-50 text-red-600" : "bg-navy/[.07] text-navy"}`}>{icon}</span>
            <span className="min-w-0 flex-1">
              <span className={`block text-[15px] font-semibold ${danger ? "text-red-600" : "text-ink"}`}>{label}</span>
              {sub && <span className="mt-0.5 block text-[12.5px] leading-snug text-mute">{sub}</span>}
            </span>
            {right ?? (onClick ? <ChevronRight size={18} className="shrink-0 text-slate-300" /> : null)}
          </>;
          const cls = "flex min-h-[60px] w-full items-center gap-3.5 px-4 py-3 text-left";
          return onClick
            ? <button type="button" onClick={onClick} className={`${cls} transition active:bg-mist`}
                {...(checked === undefined ? {} : { role: "switch", "aria-checked": checked })}>{inner}</button>
            : <div className={cls}>{inner}</div>;
        };
        const Group = ({ title, children }: { title: string; children: ReactNode }) => (
          <section>
            <h3 className="px-4 pb-1.5 text-[13px] font-semibold text-navy">{title}</h3>
            <div className="divide-y divide-line overflow-hidden rounded-2xl bg-white">{children}</div>
          </section>
        );
        const themes: { id: Theme; label: string }[] = [{ id: "auto", label: "Auto" }, { id: "light", label: "Clair" }, { id: "dark", label: "Sombre" }];
        return (
          <div className="fixed inset-0 z-[80] overflow-y-auto bg-[#f2f3f7]" role="dialog" aria-modal="true" aria-label="Paramètres">
            <div className="sticky top-0 z-10 flex h-14 items-center gap-1 bg-[#f2f3f7] px-2">
              <button type="button" aria-label="Retour" onClick={() => setMenuOpen(false)} className="grid h-11 w-11 place-items-center rounded-full text-ink transition active:bg-black/5">
                <ArrowLeft size={22} />
              </button>
              <h2 className="text-[19px] font-bold text-ink">Paramètres</h2>
            </div>

            <div className="mx-auto max-w-md space-y-6 px-3 pb-10 pt-2">
              {/* Profil */}
              <div className="flex items-center gap-3.5 rounded-2xl bg-white px-4 py-4">
                <span aria-hidden="true" className="grid h-14 w-14 shrink-0 place-items-center rounded-full bg-navy text-lg font-extrabold text-white">{initials}</span>
                <div className="min-w-0">
                  <p className="truncate text-[17px] font-bold text-ink">{clientName}</p>
                  <p className="mt-0.5 font-mono text-[13px] font-semibold text-mute">{client.customer_code}</p>
                </div>
              </div>

              <Group title="Notifications">
                <Row icon={<BellRing size={18} />} label="Notifications" sub={pushSub}
                  onClick={pushLocked ? undefined : () => void togglePush()} checked={pushLocked ? undefined : pushOn}
                  right={<Switch on={pushOn} busy={pushBusy} disabled={pushLocked} />} />
                {pushState === "denied" && (
                  <p className="px-4 py-3 text-[12.5px] leading-relaxed text-mute">
                    Pour les réactiver : touchez le cadenas à côté de l&apos;adresse du site (ou ouvrez les réglages du téléphone, puis Applications, puis STANDA), autorisez les notifications et revenez ici.
                  </p>
                )}
                <Row icon={<MessageCircle size={18} />} label="Courriels" sub="Toujours envoyés à chaque étape de vos colis" />
              </Group>

              <Group title="Affichage">
                <div className="px-4 py-3.5">
                  <div className="flex items-center gap-3.5">
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-navy/[.07] text-navy">{theme === "dark" ? <Moon size={18} /> : <Sun size={18} />}</span>
                    <span className="flex-1 text-[15px] font-semibold text-ink">Thème</span>
                  </div>
                  <div role="radiogroup" aria-label="Thème" className="mt-3 grid grid-cols-3 gap-1 rounded-xl bg-mist p-1">
                    {themes.map((option) => (
                      <button key={option.id} type="button" role="radio" aria-checked={theme === option.id} onClick={() => setTheme(option.id)}
                        className={`min-h-10 rounded-lg text-[14px] font-semibold transition ${theme === option.id ? "bg-white text-navy shadow-sm" : "text-mute"}`}>
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
              </Group>

              <Group title="Compte">
                <Row icon={<MapPin size={18} />} label="Mon adresse à Miami" sub="À copier sur Amazon, SHEIN et les autres sites"
                  onClick={() => { setMenuOpen(false); setView("adresse"); }} />
                <Row icon={<KeyRound size={18} />} label="Mot de passe" sub="Modifier le mot de passe de votre compte"
                  onClick={() => { setMenuOpen(false); setShowPwd(true); }} />
              </Group>

              <Group title="Aide">
                <Row icon={<HelpCircle size={18} />} label="Guide et questions fréquentes"
                  onClick={() => { setMenuOpen(false); setView("infos"); }} />
                <a href={WA_LINK} target="_blank" rel="noreferrer" className="flex min-h-[60px] w-full items-center gap-3.5 px-4 py-3 text-left transition active:bg-mist">
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-navy/[.07] text-navy"><WhatsAppIcon size={18} /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[15px] font-semibold text-ink">Écrire à STANDA sur WhatsApp</span>
                    <span className="mt-0.5 block text-[12.5px] text-mute">{SUPPORT_PHONE}</span>
                  </span>
                  <ChevronRight size={18} className="shrink-0 text-slate-300" />
                </a>
              </Group>

              <div className="divide-y divide-line overflow-hidden rounded-2xl bg-white">
                <Row icon={<LogOut size={18} />} label="Se déconnecter" onClick={logout} right={<span />} />
                <Row icon={<Trash2 size={18} />} label="Supprimer mon compte" danger right={<span />}
                  onClick={() => { setMenuOpen(false); setShowDelete(true); }} />
              </div>

              <p className="pt-2 text-center text-[12px] text-slate-400">Standa Commercial</p>
            </div>
          </div>
        );
      })()}

      <div className="client-app-content mx-auto space-y-4 px-4 pb-5 pt-5 sm:px-5">

        {/* ═══════════ ACCUEIL ═══════════ */}
        {view === "home" && (
          <>
            {announcements.length > 0 && <AnnouncementCarousel announcements={announcements} onOpen={setOpenAnnouncement} />}
            {challenge?.campaign && (
              <button type="button" onClick={() => setView("challenge")} className="flex w-full items-center justify-between gap-3 rounded-2xl bg-accent px-4 py-3.5 text-left text-white">
                <span className="min-w-0">
                  <span className="block text-[15px] font-extrabold">{challenge.campaign.name}</span>
                  <span className="block text-[12px] text-white/85">{challenge.sponsored ? "Vos livres comptent pour votre parrain" : `${Number(challenge.balances?.available ?? 0).toLocaleString("fr-FR")} lb disponibles`}</span>
                </span>
                <ChevronRight size={18} className="shrink-0" />
              </button>
            )}
            <div className="relative z-20 client-enter">
              <Search size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                value={trackQuery}
                onChange={(e) => setTrackQuery(e.target.value)}
                placeholder="Rechercher un colis (numéro de suivi, contenu)…"
                className="input w-full pl-10"
                aria-label="Rechercher un colis"
              />
              {trackQueryNorm.length >= 2 && (
                <div className="absolute inset-x-0 top-[calc(100%+6px)] z-20 overflow-hidden rounded-2xl border border-line bg-white shadow-lift">
                  {trackMatches.length === 0 ? (
                    <p className="px-3.5 py-3 text-xs text-mute">Aucun colis trouvé pour « {trackQuery.trim()} ».</p>
                  ) : trackMatches.map((p) => (
                    <button key={p.id} type="button"
                      onClick={() => { setDetail(p); setTrackQuery(""); }}
                      className="flex w-full items-center justify-between gap-2 border-b border-line px-3.5 py-2.5 text-left last:border-0 hover:bg-mist">
                      <span className="min-w-0">
                        <span className="block truncate font-mono text-xs font-bold text-ink">{p.tracking_number || p.tracking_manual || "·"}</span>
                        <span className="block truncate text-[11px] text-mute">{p.content || "·"}</span>
                      </span>
                      <StatusBadge status={p.status} />
                    </button>
                  ))}
                </div>
              )}
            </div>

            <ClientLogisticsDashboard
              availableCount={dispoCount}
              invoicedCount={factureCount}
              receptionCount={autres.length}
              retraitCount={activeRetraits.length}
              deliveredCount={historique.length}
              unreadNotifications={unreadNotifications.length}
              onNavigate={(destination) => destination === "notifications" ? openNotifications() : setView(destination)}
            />

            {showPushBanner && (
              <div role="dialog" aria-modal="true" aria-labelledby="push-permission-title" className="fixed inset-0 z-[70] flex items-end bg-slate-950/35 p-3 backdrop-blur-[2px] sm:items-center sm:justify-center sm:p-5">
                <section className="w-full max-w-sm overflow-hidden rounded-[30px] bg-white shadow-[0_28px_60px_rgba(4,33,78,.3)]">
                  <div className="relative overflow-hidden bg-gradient-to-br from-[#0b3977] via-[#145ca8] to-[#28a3bc] px-6 pb-7 pt-6 text-white">
                    <span className="relative grid h-14 w-14 place-items-center rounded-2xl border border-white/20 bg-white/15 shadow-lg shadow-blue-950/20"><BellRing size={27} /></span>
                    <p className="relative mt-5 text-[11px] font-bold uppercase tracking-[.14em] text-sky-100"><span className="normal-case">Standa Commercial</span></p>
                    <h2 id="push-permission-title" className="relative mt-1 text-[19px] font-black leading-tight">Activez les notifications</h2>
                  </div>
                  <div className="p-5">
                    <p className="text-sm leading-relaxed text-slate-600">Recevez une alerte dans la barre de notifications de votre téléphone dès qu&apos;un colis est reçu, disponible, facturé ou remis.</p>
                    <button onClick={activatePush} disabled={pushBusy} className="btn btn-brand mt-5 w-full justify-center !py-3 disabled:opacity-60">
                      {pushBusy ? <Spinner size={16} /> : <BellRing size={16} />} {pushBusy ? "Activation…" : "Autoriser les notifications"}
                    </button>
                    <button onClick={dismissPushBanner} disabled={pushBusy} className="mt-3 w-full py-2 text-sm font-semibold text-slate-500 transition hover:text-slate-700 disabled:opacity-50">Pas maintenant</button>
                  </div>
                </section>
              </div>
            )}

            {!pushOptOut && (pushState === "off" || pushState === "denied") && <NotificationButton />}

            <ClientInstallCard />

            <button onClick={() => setView("infos")} className="client-help-link client-enter client-enter-d4">
              <span><BookOpen size={19} /> Gid ak èd</span><ChevronRight size={17} />
            </button>

            {activeRetraits.length > 0 && (
              <section className="space-y-2 pt-1 client-enter client-enter-d4">
                <div className="flex items-center justify-between">
                  <h2 className="h-sec">Vos demandes de retrait</h2>
                  <button onClick={() => setView("retraits")} className="text-xs font-bold text-blue-600">Voir tout</button>
                </div>
                <RetraitsList list={activeRetraits} />
              </section>
            )}
          </>
        )}

        {/* ═══════════ RETRAIT ═══════════ */}
        {view === "retraits" && (
          <>
            {activeRetraits.length === 0
              ? <Empty t="Aucun colis en attente de retrait. Sélectionnez vos colis disponibles pour créer une demande." />
              : <div className="space-y-2"><RetraitsList list={activeRetraits} /></div>}
          </>
        )}

        {/* ═══════════ DISPONIBLES ═══════════ */}
        {view === "disponibles" && (
          <>
            {disponiblesOnly.length === 0 ? <AvailableEmpty /> : (
              <>
                <PickupPass agency={client.pickup_location || client.ville?.name || client.city || "Votre agence"} code={client.customer_code}
                  count={disponiblesOnly.length} weight={dispoWeight} total={dispoEst ? dispoEst.total : null} totalHtg={enGourdes(dispoEst?.total)}
                  shipping={dispoEst ? dispoEst.subtotal : null} fixedTax={dispoEst ? dispoEst.taxes : null} specialCount={dispoSpecialCount}
                  footer={!dispoEst && dispoSpecialCount === 0 ? <p className="border-t border-line px-5 py-3 text-xs text-amber-700">Le tarif de votre ville n&apos;est pas encore configuré. Contactez STANDA sur WhatsApp.</p> : undefined} />
                <div>
                  {disponiblesOnly.map((p) => <PkgCard key={p.id} p={p} check price={pkgEstimate(p)} />)}
                </div>
              </>
            )}
            {/* Bouton flottant : visible dès qu'un colis est coché, sans descendre en bas de la liste. */}
            {sel.size > 0 && <div className="h-20" aria-hidden="true" />}
            {sel.size > 0 && (
              <div className="retrait-floating fixed inset-x-0 bottom-24 z-40 mx-auto w-full max-w-[34rem] px-4 sm:px-5">
                <button className="flex h-14 w-full items-center justify-between gap-3 rounded-full bg-navy pl-6 pr-2 text-white shadow-[0_16px_34px_-14px_rgba(18,43,92,.7)] disabled:opacity-60" onClick={notifierRetrait} disabled={busy}>
                  <span className="text-left leading-tight"><span className="block text-[15px] font-semibold">{busy ? "Envoi…" : "Préparer mon retrait"}</span><span className="block text-[12px] text-white/65">{sel.size} colis sélectionné{sel.size > 1 ? "s" : ""}</span></span>
                  <span className="grid h-10 w-10 place-items-center rounded-full bg-accent">{busy ? <Spinner size={15} /> : <Bell size={16} />}</span>
                </button>
              </div>
            )}
          </>
        )}

        {/* ═══════════ COLIS FACTURÉS (pas encore remis) ═══════════ */}
        {view === "colisFactures" && (
          <>
            {outstandingBalanceUsd > 0 && (
              <div className="flex w-full items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-left">
                <div className="min-w-0">
                  <p className="text-[11px] font-bold uppercase tracking-wide text-amber-700">Solde de factures</p>
                  <p className="mt-1 text-xl font-black text-amber-800">{usd(outstandingBalanceUsd)}</p>
                  <Gourdes value={outstandingBalanceHtg} />
                  <p className="mt-0.5 text-[11px] text-amber-700">Montant restant à régler</p>
                </div>
              </div>
            )}
            {facturesOnly.length === 0 ? <Empty t="Aucun colis facturé en attente de remise." /> : (
              <div>
                {Array.from(new Set(facturesOnly.map((p) => p.invoice_id).filter((id): id is string => !!id))).map((invId) => {
                  const inv = invs.find((f) => f.id === invId);
                  const invoicePkgs = facturesOnly.filter((p) => p.invoice_id === invId);
                  const open = openInvoiceId === invId;
                  return (
                    <div key={invId} className="border-b border-line py-1 last:border-0">
                      <button type="button" onClick={() => setOpenInvoiceId(open ? null : invId)} className="flex w-full items-center justify-between gap-3 py-3 text-left">
                        <span className="min-w-0">
                          <span className="block text-sm font-bold text-navy">{inv?.invoice_number ?? "Facture"}</span>
                          <span className="mt-0.5 block text-xs text-mute">{invoicePkgs.length} colis</span>
                        </span>
                        <ChevronDown size={16} className={`shrink-0 text-slate-400 transition-transform ${open ? "rotate-180" : ""}`} />
                      </button>
                      {open && (
                        <div className="border-l-2 border-sky-200 pl-3.5 pb-3">
                          {invoicePkgs.map((p) => <PkgCard key={p.id} p={p} />)}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* ═══════════ RÉCEPTIONS ═══════════ */}
        {view === "receptions" && (
          <>
            {autres.length === 0 ? <Empty t="Aucun colis reçu à Miami ou en acheminement pour le moment." /> : (
              <>
                <ManifestCard list={autres} />
                <div>
                  {autres.map((p) => <PkgCard key={p.id} p={p} />)}
                </div>
              </>
            )}
          </>
        )}

        {/* ═══════════ HISTORIQUE ═══════════ */}
        {view === "historique" && (() => {
          // Colis arrivés pendant la période choisie (du plus récent au plus ancien) — seulement après la recherche.
          const inRange = histRange ? pkgs
            .filter((p) => { const d = arrivalDateOf(p); return d !== null && d >= new Date(histRange.from + "T00:00:00") && d <= new Date(histRange.to + "T23:59:59"); })
            .sort((x, y) => (arrivalDateOf(y)?.getTime() ?? 0) - (arrivalDateOf(x)?.getTime() ?? 0)) : [];
          return <>
            <form onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); const nf = String(f.get("from") || todayIso); const nt = String(f.get("to") || todayIso); setHistRange(nf <= nt ? { from: nf, to: nt } : { from: nt, to: nf }); }}
              className="mb-4 flex items-end gap-2 rounded-[22px] bg-white p-3 ring-1 ring-navy/[.07]">
              <label className="min-w-0 flex-1"><span className="block px-1 text-[10px] font-medium tracking-[.16em] text-navy/45">DEPUIS</span>
                <input type="date" name="from" defaultValue={histRange?.from ?? todayIso} max={todayIso} className="mt-1 h-11 w-full rounded-xl bg-[#f2f5fa] px-3 font-semibold text-navy focus:outline-none focus:ring-2 focus:ring-navy/70" /></label>
              <label className="min-w-0 flex-1"><span className="block px-1 text-[10px] font-medium tracking-[.16em] text-navy/45">JUSQU'AU</span>
                <input type="date" name="to" defaultValue={histRange?.to ?? todayIso} max={todayIso} className="mt-1 h-11 w-full rounded-xl bg-[#f2f5fa] px-3 font-semibold text-navy focus:outline-none focus:ring-2 focus:ring-navy/70" /></label>
              <button type="submit" aria-label="Rechercher" className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-navy text-white"><Search size={18} /></button>
            </form>
            {!histRange
              ? <div className="rounded-[22px] bg-white px-6 py-12 text-center ring-1 ring-navy/[.07]"><p className="text-[15px] font-semibold text-navy">Choisissez une période</p><p className="mx-auto mt-1.5 max-w-xs text-[13px] leading-relaxed text-navy/55">Indiquez les dates « Depuis » et « Jusqu&apos;au », puis touchez la loupe pour voir les colis arrivés pendant cette période.</p></div>
              : inRange.length === 0
              ? <Empty t="Aucun colis arrivé pendant cette période. Choisissez d'autres dates." />
              : <>
                  <p className="mb-3 px-1 text-[13px] text-navy/60"><b className="text-navy">{inRange.length}</b> colis arrivé{inRange.length > 1 ? "s" : ""} · {poidsDe(inRange).toFixed(2)} lb</p>
                  <div>{inRange.map((p) => <PkgCard key={p.id} p={p} />)}</div>
                </>}
          </>;
        })()}

        {/* ═══════════ NOTIFICATIONS ═══════════ */}
        {view === "notifications" && (
          <>
            {clientNotifications.length === 0 ? (
              <Empty t="Aucune notification pour le moment." />
            ) : (
              <div className="client-notification-list">
                {clientNotifications.map((notice) => (
                  <button key={notice.id} onClick={() => openNotice(notice)} className="client-notification-row client-notification-row-full">
                    <span className={`client-notice-icon client-notice-icon-${notice.kind}`}><NotificationIcon kind={notice.kind} size={20} /></span>
                    <span className="min-w-0 flex-1 text-left">
                      <strong>{notice.title}</strong>
                      <small>{notice.description}</small>
                    </span>
                    <span className="client-notice-time">{notice.stamp}</span>
                    {!readNoticeKeys.has(notice.key) && <span className="client-notice-unread-dot" aria-label="Non lu" />}
                    <ChevronRight size={16} className="text-slate-300 shrink-0" />
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {/* ═══════════ GUIDE & AIDE ═══════════ */}
        {view === "infos" && (
          <>
            <button type="button" onClick={() => setView("guideAdresse")} className="client-help-link">
              <span><MapPin size={19} /> Kijan pou m mete adrès mwen sou SHEIN ak Amazon</span><ChevronRight size={17} />
            </button>

            {/* Kòd MC a : kisa li ye, poukisa li enpòtan */}
            <div className="card p-5">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide flex items-center gap-2">
                <KeyRound size={15} /> Kòd kliyan MC ou
              </h2>
              {client.customer_code && (
                <p className="mt-3 rounded-xl bg-navy/5 px-3 py-2.5 text-center">
                  <span className="block text-[11px] text-mute">Kòd ou</span>
                  <span className="block font-mono text-xl font-extrabold tracking-wide text-navy">{client.customer_code}</span>
                </p>
              )}
              <p className="text-[12px] text-mute mt-3 leading-relaxed">
                Kòd MC a (pa egzanp MC-37335) se <b>nimewo pa w nan sistèm nan</b>. Nou ba ou li lè kont ou aktive, epi li pa janm chanje. Se avè l tou ou <b>konekte</b> nan aplikasyon an.
              </p>
              <h3 className="mt-3 text-[13px] font-bold text-ink">Poukisa li enpòtan konsa</h3>
              <ul className="mt-1.5 space-y-2">
                {([
                  ["Li konekte koli a ak kont ou", "Nan Miami, depo nou an resevwa plizyè santèn koli chak jou. Kòd MC ki ekri nan adrès la se sèl fason nou konnen koli a se pou ou."],
                  ["San kòd, koli a bloke", "Yon koli ki pa gen kòd (oswa ki gen yon move kòd) pa ka anrejistre sou non w : fòk nou fè yon reklamasyon anvan nou voye l Ayiti, sa ki fè l pran plis tan."],
                  ["Ki kote pou w ekri l", "Sou Amazon, mete l bò kote non w (« Full name »). Sou SHEIN, mete l nan liy « Apt, suite ». Ekri l egzakteman : MC, yon tirè, epi chif yo."],
                  ["Lè w vin chèche koli", "Bay kòd MC ou epi montre yon pyès idantite : ajan an louvri dosye w epi li remèt ou koli yo."],
                  ["Pa prete l", "Tout koli ki rive ak kòd ou anrejistre epi fakture sou kont ou. Pa bay lòt moun kòd ou pou yo fè acha."]
                ] as const).map(([t, d]) => (
                  <li key={t} className="flex gap-2.5">
                    <CircleCheck size={15} className="mt-0.5 shrink-0 text-accent" />
                    <div className="min-w-0">
                      <p className="text-[12.5px] font-bold text-ink leading-tight">{t}</p>
                      <p className="text-[12px] text-mute leading-relaxed mt-0.5">{d}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>

            {/* Kijan sa mache */}
            <div className="card p-5">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide flex items-center gap-2">
                <Truck size={15} /> Kijan voyaj koli w la mache
              </h2>
              <ol className="mt-3 space-y-3">
                {([
                  ["Achte sou entènèt", `Sou Amazon, SHEIN, eBay… sèvi ak adrès depo nou an Miami epi ajoute kòd ${client.customer_code} ou a : bò kote non w sou Amazon, nan liy « Apt, suite » sou SHEIN.`],
                  ["Nou resevwa l Miami", "Depo nou an anrejistre koli a epi li peze l. Apre sa, ou resevwa yon notifikasyon pa imel oswa WhatsApp."],
                  ["Koli a vwayaje", "Koli w la kite Miami pou Ayiti, li pase nan ladwàn, epi li rive nan ajans ou a."],
                  ["Ou vin chèche l nan ajans lan", "Lè estati a vin « Disponible », peze « Préparer mon retrait » pou koli w la ka pare lè w rive."]
                ] as const).map(([t, d], i) => (
                  <li key={t} className="flex gap-3">
                    <span className="w-6 h-6 rounded-full bg-navy text-white text-[11px] font-bold grid place-items-center shrink-0">
                      {i + 1}
                    </span>
                    <div className="min-w-0">
                      <p className="text-[13px] font-bold text-ink leading-tight">{t}</p>
                      <p className="text-[12px] text-mute leading-relaxed mt-0.5">{d}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </div>

            {/* Delè */}
            <div className="card p-5">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide flex items-center gap-2">
                <Clock size={15} /> Konbyen tan koli a pran
              </h2>
              <p className="text-[12px] text-mute mt-2 leading-relaxed">
                Depi depo nou an Miami resevwa koli w la, li pran an jeneral <b>ant 3 ak 7 jou travay</b> pou l rive nan ajans ou an Ayiti.
              </p>
              <p className="text-[12px] text-mute mt-2 leading-relaxed">
                Yon <b>jou travay</b> se lendi rive vandredi : samdi ak dimanch pa konte. Kidonk yon koli nou resevwa yon vandredi ka rive madi oswa mèkredi apre a, san li pa an reta.
              </p>
              <p className="text-[11px] text-mute mt-2 leading-relaxed">
                Delè a ka chanje sèlman akoz ladwàn, oswa si kòd kliyan ou pa nan adrès koli a : lè sa a, fòk nou fè yon reklamasyon anvan nou voye koli a Ayiti, sa ki pran tan. Ou ka swiv chak etap dirèkteman nan aplikasyon an, san ou pa bezwen rele nou.
              </p>
            </div>

            {/* Adrès la : jan pou w ekri l */}
            <div className="card p-5">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide flex items-center gap-2">
                <MapPin size={15} /> Kijan pou w ekri adrès ou
              </h2>
              <p className="text-[12px] text-mute mt-2 leading-relaxed">
                Kopye enfòmasyon sa yo <b>egzakteman</b> jan yo ye lè w ap achte. Se kòd kliyan ou ki pèmèt nou konekte koli a ak kont ou.
              </p>
              <div className="mt-3 rounded-xl border border-line divide-y divide-line">
                {([["Full Name", `${non || ""} ${client.customer_code}`.trim()],
                   ["Address Line 1", DEPOT.address1],
                   ["Address Line 2 (Suite / Apt / Building)", client.customer_code],
                   ["City", DEPOT.city],
                   ["State", DEPOT.state],
                   ["ZIP Code", DEPOT.zip],
                   ["Phone", DEPOT.phone]] as const).map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-3 px-3 py-2">
                    <span className="min-w-0 text-[12px] text-mute">{k}</span>
                    <span className={`text-[12px] font-semibold text-right break-all ${k.startsWith("Address Line 2") || k === "Full Name" ? "text-navy" : "text-ink"}`}>{v}</span>
                  </div>
                ))}
              </div>
              <button onClick={() => setView("adresse")} className="btn btn-ghost border border-line w-full justify-center mt-3 !text-xs">
                Wè adrès konplè mwen
              </button>
            </div>

            {/* Ajans yo */}
            <div className="card p-5">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide flex items-center gap-2">
                <Store size={15} /> Ajans nou yo
              </h2>
              <p className="text-[12px] text-mute mt-2 leading-relaxed">
                Vin chèche koli w la nan ajans ki pi pre w la.
              </p>
              {agences.length === 0 ? (
                <p className="text-[12px] text-mute mt-3">Ekri STANDA sou WhatsApp pou w konnen ki ajans ki pi pre w.</p>
              ) : (
                <div className="mt-3 divide-y divide-line">
                  {agences.map((a) => (
                    <div key={a.id ?? a.nom} className="py-2.5">
                      <p className="text-[13px] font-bold text-ink">{a.nom}</p>
                      <p className="text-[12px] text-mute mt-0.5">{a.adresse}</p>
                      {a.horaire_1 && <p className="text-[11px] text-mute mt-0.5">{a.horaire_1}{a.horaire_2 ? ` · ${a.horaire_2}` : ""}</p>}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Pri */}
            <div className="card p-5">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide flex items-center gap-2">
                <Calculator size={15} /> Kijan nou kalkile pri a
              </h2>
              <ul className="mt-3 space-y-2 text-[12px] text-mute leading-relaxed">
                <li className="flex gap-2"><span className="text-navy">•</span>
                  <span>Pri a se <b>pwa koli a × pri vil ou a</b>{client.ville?.name ? <> ({client.ville.name})</> : null}.</span></li>
                <li className="flex gap-2"><span className="text-navy">•</span>
                  <span>Kèk koli ka gen yon taks. STANDA mete l sou koli a oswa sou fakti w la.</span></li>
                <li className="flex gap-2"><span className="text-navy">•</span>
                  <span>Kèk atik tankou telefòn, laptop ak kamera gen yon <b>pri fiks</b> : pwa a pa konte pou yo.</span></li>
                <li className="flex gap-2"><span className="text-navy">•</span>
                  <span>Pri ou wè nan aplikasyon an se yon <b>estimasyon</b>. Pri final la fikse apre nou fin peze koli a nan depo a.</span></li>
              </ul>
              <button onClick={() => setView("calc")} className="btn btn-ghost border border-line w-full justify-center mt-3 !text-xs">
                <Calculator size={14} /> Louvri kalkilatè a
              </button>
            </div>

            {/* Prensip nou */}
            <div className="card p-5">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide flex items-center gap-2">
                <ShieldCheck size={15} /> Prensip nou yo
              </h2>
              <ul className="mt-3 space-y-2 text-[12px] text-mute leading-relaxed">
                <li className="flex gap-2"><span className="text-navy">•</span>
                  <span><b>Transparans</b> · pri final la toujou baze sou vrè pwa nou peze nan depo a, pa sou yon estimasyon.</span></li>
                <li className="flex gap-2"><span className="text-navy">•</span>
                  <span><b>Sekirite</b> · nou swiv chak koli depi nou resevwa l Miami jiskaske nou remèt li nan ajans ou.</span></li>
                <li className="flex gap-2"><span className="text-navy">•</span>
                  <span><b>Rapidite</b> · koli yo pati pou Ayiti regilyèman, nou pa tann pou yon chajman plen.</span></li>
                <li className="flex gap-2"><span className="text-navy">•</span>
                  <span><b>Toupre w</b> · yon ekip ou ka jwenn pa telefòn ak WhatsApp pou reponn kesyon w.</span></li>
              </ul>
              <a href={`tel:${WA_NUM}`} className="mt-3 flex items-center justify-center gap-2 rounded-xl border border-line px-3 py-2.5 text-[13px] font-bold text-navy">
                <Phone size={15} /> {SUPPORT_PHONE}
              </a>
            </div>

            {/* Atik entèdi */}
            <div className="card p-5 border-red-200">
              <h2 className="text-sm font-bold text-red-700 uppercase tracking-wide flex items-center gap-2">
                <Ban size={15} /> Atik ki entèdi
              </h2>
              <p className="text-[12px] text-mute mt-2 leading-relaxed">
                Konpayi avyon yo ak ladwàn entèdi atik sa yo. Nou pa ka voye yo :
              </p>
              <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1.5">
                {["Zam ak bal", "Pwodui ki ka pran dife", "Eksplozif", "Pwodui ki ka boule (asid)",
                  "Batri lityòm ki pou kont yo", "Dwòg", "Bagay pònografi", "Bèt vivan",
                  "Lajan kach", "Manje ki ka gate"].map((a) => (
                  <p key={a} className="text-[12px] text-ink flex gap-1.5">
                    <span className="text-red-500 shrink-0">✕</span>{a}
                  </p>
                ))}
              </div>
              <p className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5 mt-3 leading-relaxed">
                <AlertTriangle size={12} className="inline mr-1" />
                Se ou ki responsab sa ki nan koli w la. Ladwàn ka sezi yon atik ki entèdi, epi ou pap ka reklame l.
                Si w gen dout, ekri STANDA sou WhatsApp anvan ou achte.
              </p>
            </div>

            {/* Kesyon */}
            <div className="card p-5">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide flex items-center gap-2">
                <HelpCircle size={15} /> Kesyon moun poze souvan
              </h2>
              <div className="mt-3 divide-y divide-line">
                {([
                  // Repons yo reflete règ sistèm nan EGZAKTEMAN (delè pibliye anwo a,
                  // règ antrepozaj /confidentialite, lib/pricing.ts, flux retrait).
                  // Si youn nan règ sa yo chanje, mete repons lan ajou tou.
                  ["Konbyen tan koli m pran pou l rive ?",
                   "Depi depo nou an Miami resevwa koli w la, li pran an jeneral ant 3 ak 7 jou travay pou l rive nan ajans ou an Ayiti. Delè a ka chanje sèlman akoz ladwàn, oswa si kòd kliyan ou pa nan adrès koli a : lè sa a, fòk nou fè yon reklamasyon anvan nou voye koli a Ayiti, sa ki pran tan. Louvri koli a nan aplikasyon an pou w wè ki etap li ye : Reçu à Miami, En préparation, En transit, Arrivé en Haïti, En route vers agence, epi Disponible."],
                  ["Koli m nan poko parèt : poukisa ?",
                   "Koli w la parèt depi depo nou an Miami fin resevwa l epi anrejistre l, pa anvan. Si konpayi livrezon an di koli a « livré », tann kèk èdtan pou nou anrejistre l. Aplikasyon an mete tèt li ajou chak minit ; ou ka peze bouton ↻ anlè ekran an tou. Si koli w la pa parèt, souvan se paske adrès la pa t byen ekri lè w t ap achte, oswa kòd kliyan MC ou pa t ladan l : san kòd sa a, nou pa ka konekte koli a ak kont ou. Toujou kopye adrès ki nan paj « Mon adresse » la egzakteman. Si sa rive, ekri STANDA sou WhatsApp ak nimewo swivi koli a pou n fè yon reklamasyon."],
                  ["Èske m ka voye plizyè koli ansanm ?",
                   "Wi. Ou ka achte nan plizyè boutik : nou resevwa epi peze chak koli apa nan Miami, epi tout koli ki gen kòd kliyan ou mete ansanm nan kont ou. Koli ki disponib an menm tan ka mete sou yon sèl fakti."],
                  ["Kisa « Préparer mon retrait » vle di ?",
                   "Lè yon koli pase « Disponible », louvri « Disponibles », make koli ou pral vin chèche yo epi peze « Préparer mon retrait ». Ajans lan ap pare koli yo anvan ou rive : demann ou an pase « En attente », apre sa « Préparé », epi « Remis » lè w fin pran koli yo. Fòk ou peye fakti ki poko peye yo nan ajans lan anvan yo remèt ou koli yo. Ou gen 15 jou pou vin chèche yon koli ki disponib ; apati 16yèm jou a, gen frè depo 5 $ US pa jou."],
                  ["Mwen bliye modpas mwen.",
                   "Ekri STANDA sou WhatsApp : n ap voye yon nouvo modpas ba ou. Konekte ak kòd kliyan MC-XXXXX ou a ak modpas sa a. Apre sa ou ka chanje l : peze non w anlè ekran an, epi « Changer mon mot de passe »."],
                  ["Èske pri final la ka chanje ?",
                   "Wi : kalkilatè a ba ou yon estimasyon. Pri final la se sa ki sou fakti w la, kalkile sou vrè pwa koli a nan depo nou an Miami, dapre pri vil ou a. Li ka diferan de estimasyon an si vrè pwa a pa sa w te mete a, si koli a gen yon atik ki gen pri espesyal tankou telefòn, laptop, tablèt, kamera oswa televizyon, oswa si gen frè depo paske w vin chèche l apre 15 jou. Montan an goud la kalkile ak to jou fakti a."]
                ] as const).map(([q, a]) => (
                  <details key={q} className="py-2.5 group">
                    <summary className="text-[13px] font-semibold text-ink cursor-pointer list-none flex items-start gap-2">
                      <ChevronRight size={14} className="text-slate-400 shrink-0 mt-0.5 transition-transform group-open:rotate-90" />
                      <span>{q}</span>
                    </summary>
                    <p className="text-[12px] text-mute leading-relaxed mt-1.5 pl-6">{a}</p>
                  </details>
                ))}
              </div>
            </div>

            <a href={WA_LINK} target="_blank" rel="noreferrer" className="btn btn-wa w-full justify-center">
              <WhatsAppIcon size={15} /> Ou gen yon kesyon ? Ekri STANDA sou WhatsApp
            </a>
          </>
        )}

        {/* ═══════════ MON ADRESSE ═══════════ */}
        {view === "challenge" && challenge?.campaign && <ChallengeView data={challenge} onChanged={loadChallenge} />}

        {view === "guideAdresse" && (
          <AddressGuide code={client.customer_code || undefined} fullName={non || undefined} />
        )}

        {view === "adresse" && (
          <>
            <button type="button" onClick={() => setView("guideAdresse")} className="client-help-link">
              <span><MapPin size={19} /> Kijan pou m mete adrès mwen sou SHEIN ak Amazon</span><ChevronRight size={17} />
            </button>

            <div className="card p-5">
              {([["Full Name / Nombre completo", non || "·"],
                 ["Address Line 1", DEPOT.address1],
                 ["Address Line 2 (Suite / Apt / Building)", client.customer_code],
                 ["City", DEPOT.city],
                 ["State", DEPOT.state],
                 ["ZIP Code", DEPOT.zip],
                 ["Phone", DEPOT.phone]] as const).map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4 border-b border-line py-2.5 last:border-0">
                  <span className="text-mute text-sm">{k}</span>
                  <span className={`font-semibold text-sm text-right ${k.startsWith("Address Line 2") ? "text-navy" : "text-ink"}`}>{v}</span>
                </div>
              ))}
            </div>
          </>
        )}

        {/* ═══════════ CALCULATRICE ═══════════ */}
        {view === "calc" && (
          <>
            <div className="card p-5 space-y-4">
              <label className="block">
                <span className="text-xs font-semibold text-mute">Poids du colis (lb)</span>
                <input className="input mt-1.5 text-lg font-semibold" inputMode="decimal" placeholder="Ex: 4.5"
                  value={calcW} onChange={(e) => setCalcW(e.target.value)} />
              </label>

              {calcOk && !calcRes && (
                <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
                  Le tarif de votre ville n&apos;est pas encore configuré. Contactez STANDA sur WhatsApp.
                </p>
              )}

              {calcRes && (
                <div className="rounded-xl border border-line divide-y divide-line">
                  <div className="flex justify-between px-4 py-2.5 text-sm">
                    <span className="text-mute">
                      Transport · {calcRes.totalWeight.toFixed(2)} lb
                    </span>
                    <span className="font-semibold text-ink">{usd(calcRes.subtotal)}</span>
                  </div>
                  <div className="flex justify-between px-4 py-3 bg-mist rounded-b-xl">
                    <span className="font-bold text-ink text-sm">Total estimé</span>
                    <span className="font-extrabold text-navy text-lg text-right">{usd(calcRes.total)}<Gourdes value={enGourdes(calcRes.total)} /></span>
                  </div>
                </div>
              )}

              <p className="text-[11px] text-mute">
                Il s&apos;agit d&apos;une <b>estimation</b> · le prix final est fixé après la pesée à l&apos;entrepôt.
              </p>
            </div>
          </>
        )}
      </div>

      {/* ══ DETAY KOLI ══ */}
      {detail && (
        <ClientTrackingDetails
          pkg={detail}
          customerName={non || client.customer_code}
          destination={client.pickup_location || client.ville?.name || client.city || "Votre agence"}
          onClose={() => setDetail(null)}
          onContact={() => window.open(waPkgLink(detail, client.customer_code), "_blank", "noopener,noreferrer")}
        />
      )}

      {showDelete && <DeleteAccountModal whatsappHref={WA_LINK} onClose={() => setShowDelete(false)} />}

      {/* ══ Modal: chanje modpas ══ */}
      {showPwd && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setShowPwd(false)}>
          <div className="card p-6 max-w-sm w-full space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="h-sec">Changer mon mot de passe</h2>
              <button className="text-slate-400 hover:text-navy" onClick={() => setShowPwd(false)}><X size={18} /></button>
            </div>
            <label className="block">
              <span className="text-xs font-semibold text-mute">Nouveau mot de passe</span>
              <input type="password" className="input mt-1" value={pwd1} onChange={(e) => setPwd1(e.target.value)} />
            </label>
            <label className="block">
              <span className="text-xs font-semibold text-mute">Confirmer le mot de passe</span>
              <input type="password" className="input mt-1" value={pwd2}
                onChange={(e) => setPwd2(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && changePassword()} />
            </label>
            <BusyButton className="btn w-full justify-center" onClick={changePassword} busy={pwdBusy}
              busyLabel="Modification en cours…">
              Enregistrer
            </BusyButton>
          </div>
        </div>
      )}

      {/* ══ ✅ CONFIRMATION (pwen 3) — apre chak anrejistreman reyisi ══ */}
      {toast && <SavedToast message={toast} onClose={() => setToast(null)} />}

      {/* ══ Demande de retrait confirmée — gwo tchèk vèt ══ */}
      {retraitConfirmedCount !== null && (
        <div className="fixed inset-0 z-[80] grid place-items-center bg-navy/40 p-5"
          onClick={() => setRetraitConfirmedCount(null)}>
          <div className="card w-full max-w-xs p-7 text-center space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-center"><SuccessCheck size={88} /></div>
            <h2 className="text-lg font-extrabold text-ink">Demande envoyée</h2>
            <p className="text-sm text-mute leading-relaxed">
              {retraitConfirmedCount} colis · notre équipe a été prévenue et prépare votre retrait à l&apos;agence.
            </p>
            <button className="btn btn-brand w-full justify-center mt-1" onClick={() => setRetraitConfirmedCount(null)}>
              OK
            </button>
          </div>
        </div>
      )}

      {/* ══ BARE NAVIGASYON ANBA ══ */}
      <nav className="client-bottom-nav fixed bottom-0 inset-x-0 z-40 border-t">
        <div className="max-w-3xl mx-auto flex items-stretch px-2 pb-[env(safe-area-inset-bottom)]">
          <NavBtn icon={Clock} label="Historique" to="historique" />
          <NavBtn icon={MapPin} label="Adresse" to="adresse" />
          <button onClick={() => setView("home")} aria-label="Accueil"
            className="flex-1 flex flex-col items-center -mt-5">
            <span className={`client-bottom-home w-14 h-14 rounded-full grid place-items-center p-2
              ${view === "home" ? "ring-2 ring-navy" : ""}`} style={{ background: "#fff" }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/logo.png" alt="Accueil" className="h-full w-full object-contain" />
            </span>
            <span className="text-[10px] font-semibold text-navy mt-0.5">Accueil</span>
          </button>
          <NavBtn icon={Calculator} label="Calcul" to="calc" />
          <a href={WA_LINK} target="_blank" rel="noreferrer" className="client-nav-item flex-1 flex flex-col items-center gap-0.5 py-2 text-slate-400">
            <WhatsAppIcon size={20} /><span className="text-[10px] font-semibold">WhatsApp</span>
          </a>
        </div>
      </nav>
    </div>
  );
}

/** Interrupteur visuel façon Android (le clic est géré par la ligne entière). */
function Switch({ on, busy = false, disabled = false }: { on: boolean; busy?: boolean; disabled?: boolean }) {
  return (
    <span aria-hidden="true"
      className={`relative inline-flex h-8 w-[52px] shrink-0 items-center rounded-full transition-colors duration-200 ${on ? "bg-navy" : "bg-slate-300"} ${disabled ? "opacity-40" : ""}`}>
      <span className={`grid h-6 w-6 place-items-center rounded-full bg-white shadow transition-transform duration-200 ${on ? "translate-x-[24px]" : "translate-x-[4px]"}`}>
        {busy && <Spinner size={12} />}
      </span>
    </span>
  );
}
