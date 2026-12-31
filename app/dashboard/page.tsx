"use client";
/*
 * Standa Commercial — TABLO DE BÒ ADMIN
 * ═════════════════════════════════════
 * Paj sa a te sou "/" anvan. Nou deplase l sou "/dashboard" paske rasin
 * domèn nan (standacommercialsa.com) dwe montre SIT PIBLIK la: yon kliyan
 * ki tape adrès la pa dwe tonbe sou yon ekran koneksyon staff.
 *
 * Redireksyon "/" -> "/accueil" fèt nan middleware.ts, AVAN React monte —
 * konsa pa gen okenn flash ni chajman initil.
 */
import { useEffect, useMemo, useState } from "react";
import Loader from "@/components/Loader";
import Link from "next/link";
import { ChartsData, getChartsData, getClients, getRetraits, getStats } from "@/lib/db";
import { Client, DashboardStats, Retrait } from "@/lib/types";
import RefreshButton from "@/components/RefreshButton";
import StaffNotifications from "@/components/StaffNotifications";
import TimeSeriesBarChart from "@/components/TimeSeriesBarChart";
import StatusStackedBar from "@/components/StatusStackedBar";
import McpackPayableCard from "@/components/McpackPayableCard";
import { bucketByDay, bucketByMonth, splitClientActivity } from "@/lib/dashboard-charts";
import { dateFr, usd } from "@/lib/utils";
import { useRole } from "@/lib/authx";
import { getPendingClaims, type Claim } from "@/lib/claims";
import ReportResetPanel from "@/components/ReportResetPanel";
import { PaymentModal } from "@/components/ClientPaymentForm";
import { getReportResets, periodLabel, resetStandaReport, type ReportReset } from "@/lib/report-reset";

import { notify, useNoticeToast } from "@/lib/notify";
/**
 * Données du tableau de bord partagées entre les montages de la page.
 * • Une seule lecture à la fois (les appels simultanés attendent la même).
 * • Résultat réutilisé pendant 15 s : même si l'écran est recréé en boucle,
 *   Supabase reçoit au plus une série de lectures toutes les 15 s
 *   (le 22/11/2026 il en recevait 3 à 6 par seconde).
 */
type DashboardSnap = {
  stats: DashboardStats | null; nouvo: Client[]; retraits: Retrait[];
  charts: ChartsData | null; error: string | null; claims: Claim[];
};
const DASHBOARD_FRESH_MS = 15_000;
let dashboardCache: { at: number; snap: DashboardSnap } | null = null;
let dashboardInFlight: Promise<DashboardSnap> | null = null;

function loadDashboard(): Promise<DashboardSnap> {
  if (dashboardCache && Date.now() - dashboardCache.at < DASHBOARD_FRESH_MS) return Promise.resolve(dashboardCache.snap);
  if (dashboardInFlight) return dashboardInFlight;
  dashboardInFlight = (async () => {
    const prev = dashboardCache?.snap;
    let error: string | null = null;
    const stats = await getStats().catch((e) => { error = e?.message ?? String(e); return prev?.stats ?? null; });
    // Notifikasyon: nouvo kliyan (En attente d'activation) + demandes de retrait
    const nouvo = await getClients()
      .then((cs) => cs.filter((c) => c.import_new || c.account_status === "En attente d'activation"))
      .catch(() => prev?.nouvo ?? []);
    const retraits = await getRetraits()
      .then((rs) => rs.filter((r) => r.status === "En attente"))
      .catch(() => prev?.retraits ?? []);
    const charts = await getChartsData().catch(() => prev?.charts ?? null);
    const claims = await getPendingClaims()
      .catch(() => prev?.claims ?? []);
    const snap: DashboardSnap = { stats, nouvo, retraits, charts, error, claims };
    dashboardCache = { at: Date.now(), snap };
    return snap;
  })().finally(() => { dashboardInFlight = null; });
  return dashboardInFlight;
}

export default function Dashboard() {
  // Le chiffre d'affaires reste réservé à l'administration.
  const { role } = useRole();
  const isAdmin = role === "admin";
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [nouvo, setNouvo] = useState<Client[]>([]);       // nouvo kliyan annatant
  const [retraits, setRetraits] = useState<Retrait[]>([]); // demandes de retrait annatant
  const [claims, setClaims] = useState<Claim[]>([]);       // réclamations en attente
  const [charts, setCharts] = useState<ChartsData | null>(null);
  const [pkgGranularity, setPkgGranularity] = useState<"month" | "day">("month");
  const [err, setErr] = useState<string | null>(null);
  // Fenêtre « Remise à zéro » du rapport STANDA (administration seulement).
  const [resetOpen, setResetOpen] = useState(false);
  const [resetHistory, setResetHistory] = useState<ReportReset[]>([]);
  useNoticeToast(err, setErr, { tone: "error", title: "Connexion à la base impossible" });

  const load = async () => {
    const snap = await loadDashboard();
    if (snap.stats) setStats(snap.stats);
    else if (snap.error) setErr(snap.error);
    setNouvo(snap.nouvo);
    setRetraits(snap.retraits);
    setClaims(snap.claims);
    if (snap.charts) setCharts(snap.charts);
  };
  const openReset = () => {
    setResetOpen(true);
    void getReportResets("standa").then(setResetHistory);
  };
  const resetReport = async () => {
    try {
      await resetStandaReport("standa", stats?.periodStart ?? null);
      notify.success("La période fermée est gardée dans l’historique.", { title: "Rapport remis à zéro" });
      setResetOpen(false);
      dashboardCache = null;
      dashboardInFlight = null;
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : "Remise à zéro impossible.");
    }
  };

  useEffect(() => {
    // Si l'écran est recréé (retour sur la page, remontage), on montre tout de
    // suite les dernières données au lieu de roues de chargement.
    if (dashboardCache) {
      const snap = dashboardCache.snap;
      if (snap.stats) setStats(snap.stats);
      setNouvo(snap.nouvo);
      setRetraits(snap.retraits);
      setClaims(snap.claims);
      if (snap.charts) setCharts(snap.charts);
    }
    void load();
    /* eslint-disable-next-line */
  }, []);

  // ===== Grafik: volim koli (mwa oswa jou), kwasans kliyan, estati kliyan =====
  const pkgSeries = useMemo(() => {
    if (!charts) return [];
    return pkgGranularity === "month"
      ? bucketByMonth(charts.packageDates, 12, charts.packageWeights)
      : bucketByDay(charts.packageDates, 30, charts.packageWeights);
  }, [charts, pkgGranularity]);
  const clientSeries = useMemo(
    () => (charts ? bucketByMonth(charts.clientSignups.map((c) => c.created_at), 12) : []),
    [charts]
  );
  const clientStatusSlices = useMemo(
    () => (charts ? splitClientActivity(charts.clientSignups, charts.packageCustomerCodes) : []),
    [charts]
  );

  const current = pkgSeries[pkgSeries.length - 1];
  const previous = pkgSeries[pkgSeries.length - 2];
  const barMax = Math.max(1, ...pkgSeries.map((p) => p.value));
  const today = new Date().toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  /** « 1 234,5 lb » — liv yo akote kantite koli yo (absan si done ansyen yo pa gen pwa). */
  const lbOf = (p?: { weight?: number }) => p?.weight === undefined ? "" : `${p.weight.toLocaleString("fr-FR", { maximumFractionDigits: 1 })} lb`;
  const pkgTip = (p: { label: string; value: number; weight?: number }) => `${p.label} : ${p.value} colis${lbOf(p) ? ` · ${lbOf(p)}` : ""}`;

  return (
    <div className="space-y-5">
      {/* Bande « Affiche » : prolonge la barre bleue du haut, gros titre + chiffres clés. */}
      <section aria-label="Tableau de bord" className="staff-hero -mx-4 -mt-6 bg-[#1640D6] px-4 pb-9 pt-5 text-white sm:-mx-6 sm:px-6 lg:-mx-8 lg:-mt-8 lg:px-8">
        <div className="flex flex-wrap items-center gap-2">
          <p className="mr-auto text-[15px] font-semibold capitalize text-white/85">{today}</p>
          <RefreshButton onRefresh={load} />
          <Link href="/sync" className="btn btn-ghost">Synchroniser MCPACK</Link>
          <Link href="/packages" className="btn bg-white !text-[#141414] hover:bg-[#F1EFEA]">Facturer des colis</Link>
        </div>
        <div className="mt-6 flex flex-wrap items-end gap-x-12 gap-y-7">
          <h1 className="staff-display min-w-0 flex-[2_1_440px] text-[44px] font-extrabold leading-[.95] tracking-[-.025em] sm:text-[64px] 2xl:text-[80px]">
            <span className="sr-only">Tableau de bord · </span>{stats ? <>{stats.disponibles.toLocaleString("fr-FR")} colis {stats.disponibles > 1 ? "attendent" : "attend"} au comptoir.</> : "Tableau de bord"}
          </h1>
          <div className="grid min-w-0 flex-[1_1_320px] grid-cols-2 gap-x-6 gap-y-5">
            <Link href="/packages" className="block border-t-2 border-white pt-2 hover:opacity-90">
              <span className="staff-display block text-[36px] font-extrabold leading-none">{stats ? stats.factures.toLocaleString("fr-FR") : "·"}</span>
              <span className="mt-1 block text-[15px]">colis facturés</span>
            </Link>
            <Link href="/clients" className="block border-t-2 border-white pt-2 hover:opacity-90">
              <span className="staff-display block text-[36px] font-extrabold leading-none">{stats ? stats.totalClients.toLocaleString("fr-FR") : "·"}</span>
              <span className="mt-1 block text-[15px]">clients</span>
            </Link>
            <div className="border-t-2 border-white pt-2">
              <Link href="/invoices" className="block hover:opacity-90">
                <span className="staff-display block break-words text-[36px] font-extrabold leading-none">{stats ? (isAdmin ? usd(stats.revenue) : stats.totalInvoices.toLocaleString("fr-FR")) : "·"}</span>
                <span className="mt-1 block text-[15px]">{isAdmin ? `facturé · ${stats ? stats.totalInvoices.toLocaleString("fr-FR") : "·"} factures` : "factures"}</span>
              </Link>
              {isAdmin && stats && <button type="button" onClick={openReset} className="mt-1 text-left text-[13px] text-white/80 underline underline-offset-2 hover:text-white">{periodLabel(stats.periodStart)} · Remettre à zéro</button>}
            </div>
            <Link href="/packages" className="block border-t-2 border-white pt-2 hover:opacity-90">
              <span className="staff-display block text-[36px] font-extrabold leading-none">{stats ? stats.disponibles.toLocaleString("fr-FR") : "·"}</span>
              <span className="mt-1 block text-[15px]">prêts au retrait →</span>
            </Link>
          </div>
        </div>
      </section>

      {/* Volume reçu à Miami */}
        <section className="card flex flex-col p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="h-sec">Colis reçus · {current?.label ?? "·"} (en cours)</h2>
              <p className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="staff-display text-[44px] font-extrabold leading-none">{charts ? (current?.value ?? 0).toLocaleString("fr-FR") : "·"}</span>
                {charts && lbOf(current) && <span className="text-[22px] font-semibold leading-none text-[#5A574F]">· {lbOf(current)}</span>}
              </p>
              {previous && <p className="mt-2 text-[14px] text-[#5A574F]">{previous.label} : {previous.value.toLocaleString("fr-FR")} colis{lbOf(previous) ? ` · ${lbOf(previous)}` : ""}</p>}
            </div>
            <div className="inline-flex rounded-full border-2 border-[#1640D6] p-1 text-[14px]">
              {(["month", "day"] as const).map((g) => (
                <button key={g} type="button" onClick={() => setPkgGranularity(g)} aria-pressed={pkgGranularity === g}
                  className={`min-h-[40px] rounded-full px-4 font-semibold transition-colors ${pkgGranularity === g ? "bg-[#1640D6] text-white" : "text-[#141414] hover:bg-[#F1EFEA]"}`}>
                  {g === "month" ? "12 mois" : "30 jours"}
                </button>
              ))}
            </div>
          </div>
          {charts ? (
            <>
              <div className="mt-6 flex min-h-[170px] flex-1 items-end gap-[3px]" role="img"
                aria-label={pkgSeries.map(pkgTip).join(", ")}>
                {pkgSeries.map((p, i) => (
                  <div key={p.key} title={pkgTip(p)}
                    className={`dash-bar min-w-0 flex-1 rounded-t-[3px] ${i === pkgSeries.length - 1 ? "bg-[#1640D6]" : "bg-[#9E9A90]"}`}
                    style={{ height: `${Math.max(2, (p.value / barMax) * 100)}%`, animationDelay: `${0.15 + i * 0.03}s` }} />
                ))}
              </div>
              <div className="mt-2 flex justify-between text-[13px] text-[#5A574F]">
                <span>{pkgSeries[0]?.label}</span><span>{current?.label}</span>
              </div>
            </>
          ) : <div className="grid flex-1 place-items-center"><Loader inline size={40} /></div>}
        </section>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <section className="card overflow-hidden xl:col-span-2">
          <div className="flex items-baseline justify-between px-5 py-4">
            <h2 className="h-sec">À traiter</h2>
            <span className="text-[13px] text-[#667085]">{nouvo.length + retraits.length + claims.length}</span>
          </div>
          {nouvo.length + retraits.length + claims.length === 0 ? (
            <p className="border-t border-[#eef0f4] px-5 py-6 text-sm text-[#667085]">Aucune demande en attente.</p>
          ) : (
            <div className="max-h-[420px] overflow-y-auto border-t border-[#eef0f4]">
              {claims.map((claim) => (
                <Link key={`q${claim.id}`} href="/reclamations" className="dash-row flex items-center gap-3 border-b border-[#f2f4f7] px-5 py-3 text-sm hover:bg-[#F7F6F2]">
                  <span className="badge shrink-0 bg-amber-50 text-amber-800">Réclamation</span>
                  <span className="min-w-0 flex-1 truncate"><b className="font-semibold">{claim.customer_code}</b> {claim.customer_name}</span>
                  <span className="hidden shrink-0 font-mono text-[13px] text-[#475467] sm:inline">{claim.tracking_number}</span>
                  <span className="shrink-0 text-[#667085]">{dateFr(claim.created_at)}</span>
                </Link>
              ))}
              {retraits.map((r) => (
                <Link key={`r${r.id}`} href="/retraits" className="dash-row flex items-center gap-3 border-b border-[#f2f4f7] px-5 py-3 text-sm hover:bg-[#F7F6F2]">
                  <span className="badge shrink-0 bg-blue-50 text-blue-700">Demande de retrait</span>
                  <span className="min-w-0 flex-1 truncate"><b className="font-semibold">{r.customer_code}</b> {r.customer_name}</span>
                  <span className="hidden shrink-0 text-[#475467] sm:inline">{r.package_count} colis · {Number(r.total_weight).toFixed(2)} lb{r.ville ? ` · ${r.ville}` : ""}</span>
                  <span className="shrink-0 text-[#667085]">{dateFr(r.created_at)}</span>
                </Link>
              ))}
              {nouvo.map((c) => (
                <Link key={`c${c.id}`} href={c.customer_code ? `/clients/${encodeURIComponent(c.customer_code)}` : "/clients"}
                  className="dash-row flex items-center gap-3 border-b border-[#f2f4f7] px-5 py-3 text-sm hover:bg-[#F7F6F2]">
                  <span className={`badge shrink-0 ${c.import_new ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-800"}`}>{c.import_new ? "Destinataire non inscrit" : "Compte à activer"}</span>
                  <span className="min-w-0 flex-1 truncate">{c.customer_code && <b className="font-semibold">{c.customer_code} </b>}{[c.fullname, c.surname].filter(Boolean).join(" ")}</span>
                  <span className="hidden shrink-0 text-[#475467] sm:inline">{c.city ?? ""}</span>
                  <span className="shrink-0 text-[#667085]">{c.created_at ? dateFr(c.created_at) : ""}</span>
                </Link>
              ))}
            </div>
          )}
        </section>

        <section className="card p-5">
          <h2 className="h-sec">Dernière synchronisation MCPACK</h2>
          {stats?.lastImport ? (
            <dl className="mt-3 grid grid-cols-2 text-sm">
              <dt className="border-t border-[#f2f4f7] py-2 text-[#667085]">Date</dt><dd className="border-t border-[#f2f4f7] py-2 text-right font-medium">{dateFr(stats.lastImport.created_at)}</dd>
              <dt className="border-t border-[#f2f4f7] py-2 text-[#667085]">Nouveaux colis</dt><dd className="border-t border-[#f2f4f7] py-2 text-right font-medium">{stats.lastImport.new_packages}</dd>
              <dt className="border-t border-[#f2f4f7] py-2 text-[#667085]">Colis existants</dt><dd className="border-t border-[#f2f4f7] py-2 text-right font-medium">{stats.lastImport.existing_packages}</dd>
              <dt className="border-t border-[#f2f4f7] py-2 text-[#667085]">Nouveaux clients</dt><dd className="border-t border-[#f2f4f7] py-2 text-right font-medium">{stats.lastImport.new_clients}</dd>
              <dt className="border-t border-[#f2f4f7] py-2 text-[#667085]">Erreurs</dt><dd className="border-t border-[#f2f4f7] py-2 text-right font-medium">{stats.lastImport.errors}</dd>
            </dl>
          ) : (
            <p className="mt-3 text-sm text-[#667085]"><Link className="font-medium text-navy underline" href="/sync">Synchroniser MCPACK</Link></p>
          )}
        </section>
      </div>

      <StaffNotifications variant="section" />

      <McpackPayableCard />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="card p-5">
          <h2 className="h-sec mb-4">Nouveaux clients par mois</h2>
          {charts ? <TimeSeriesBarChart series={clientSeries} color="#1640D6" unit="clients" height={130} /> : <Loader inline size={40} />}
        </section>
        <section className="card p-5">
          <h2 className="h-sec mb-4">Clients actifs et inactifs</h2>
          {charts ? <StatusStackedBar slices={clientStatusSlices} /> : <Loader inline size={40} />}
        </section>
      </div>
      {!stats && err && <p className="text-sm text-red-700">{err}</p>}
      {resetOpen && stats && <PaymentModal onClose={() => setResetOpen(false)}>
        <ReportResetPanel label="Budget STANDA (tableau de bord et Encaissements)" start={stats.periodStart} current={{ invoices: stats.totalInvoices, invoiced_usd: stats.revenue }} history={resetHistory} onReset={resetReport} onClose={() => setResetOpen(false)} />
      </PaymentModal>}
    </div>
  );
}
