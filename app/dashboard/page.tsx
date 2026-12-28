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
import PageHeader from "@/components/PageHeader";
import StaffNotifications from "@/components/StaffNotifications";
import TimeSeriesBarChart from "@/components/TimeSeriesBarChart";
import StatusStackedBar from "@/components/StatusStackedBar";
import McpackPayableCard from "@/components/McpackPayableCard";
import { bucketByDay, bucketByMonth, splitClientActivity } from "@/lib/dashboard-charts";
import { dateFr, usd } from "@/lib/utils";
import { useRole } from "@/lib/authx";

import { useNoticeToast } from "@/lib/notify";
/**
 * Données du tableau de bord partagées entre les montages de la page.
 * • Une seule lecture à la fois (les appels simultanés attendent la même).
 * • Résultat réutilisé pendant 15 s : même si l'écran est recréé en boucle,
 *   Supabase reçoit au plus une série de lectures toutes les 15 s
 *   (le 22/11/2026 il en recevait 3 à 6 par seconde).
 */
type DashboardSnap = {
  stats: DashboardStats | null; nouvo: Client[]; retraits: Retrait[];
  charts: ChartsData | null; error: string | null;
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
    const snap: DashboardSnap = { stats, nouvo, retraits, charts, error };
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
  const [charts, setCharts] = useState<ChartsData | null>(null);
  const [pkgGranularity, setPkgGranularity] = useState<"month" | "day">("month");
  const [err, setErr] = useState<string | null>(null);
  useNoticeToast(err, setErr, { tone: "error", title: "Connexion à la base impossible" });

  const load = async () => {
    const snap = await loadDashboard();
    if (snap.stats) setStats(snap.stats);
    else if (snap.error) setErr(snap.error);
    setNouvo(snap.nouvo);
    setRetraits(snap.retraits);
    if (snap.charts) setCharts(snap.charts);
  };
  useEffect(() => {
    // Si l'écran est recréé (retour sur la page, remontage), on montre tout de
    // suite les dernières données au lieu de roues de chargement.
    if (dashboardCache) {
      const snap = dashboardCache.snap;
      if (snap.stats) setStats(snap.stats);
      setNouvo(snap.nouvo);
      setRetraits(snap.retraits);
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
  const tile = "card card-hover block p-5";
  /** « 1 234,5 lb » — liv yo akote kantite koli yo (absan si done ansyen yo pa gen pwa). */
  const lbOf = (p?: { weight?: number }) => p?.weight === undefined ? "" : `${p.weight.toLocaleString("fr-FR", { maximumFractionDigits: 1 })} lb`;
  const pkgTip = (p: { label: string; value: number; weight?: number }) => `${p.label} : ${p.value} colis${lbOf(p) ? ` · ${lbOf(p)}` : ""}`;

  return (
    <div className="space-y-5">
      <PageHeader title="Tableau de bord" before={<span className="capitalize">{today}</span>}>
        <RefreshButton onRefresh={load} />
        <Link href="/sync" className="btn btn-ghost">Synchroniser MCPACK</Link>
        <Link href="/packages" className="btn">Facturer des colis</Link>
      </PageHeader>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* Volume reçu à Miami */}
        <section className="flex flex-col rounded-[20px] bg-navy p-6 text-white sm:col-span-2 xl:row-span-2">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-sm text-[#b9c8e6]">Colis reçus · {current?.label ?? "·"} (en cours)</p>
              <p className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="text-[44px] font-semibold leading-none tracking-tight">{charts ? (current?.value ?? 0).toLocaleString("fr-FR") : "·"}</span>
                {charts && lbOf(current) && <span className="text-[22px] font-semibold leading-none text-[#b9c8e6]">· {lbOf(current)}</span>}
              </p>
              {previous && <p className="mt-2 text-[13px] text-[#b9c8e6]">{previous.label} : {previous.value.toLocaleString("fr-FR")} colis{lbOf(previous) ? ` · ${lbOf(previous)}` : ""}</p>}
            </div>
            <div className="inline-flex rounded-[10px] bg-white/10 p-1 text-[13px]">
              {(["month", "day"] as const).map((g) => (
                <button key={g} type="button" onClick={() => setPkgGranularity(g)}
                  className={`rounded-lg px-3 py-1.5 transition-colors ${pkgGranularity === g ? "bg-white font-semibold text-navy" : "text-white/80 hover:text-white"}`}>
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
                    className={`dash-bar min-w-0 flex-1 rounded-t-md ${i === pkgSeries.length - 1 ? "bg-white" : "bg-white/25"}`}
                    style={{ height: `${Math.max(2, (p.value / barMax) * 100)}%`, animationDelay: `${0.15 + i * 0.03}s` }} />
                ))}
              </div>
              <div className="mt-2 flex justify-between text-xs text-[#b9c8e6]">
                <span>{pkgSeries[0]?.label}</span><span>{current?.label}</span>
              </div>
            </>
          ) : <div className="grid flex-1 place-items-center"><Loader inline size={40} /></div>}
        </section>

        <Link href="/packages" className={tile}>
          <p className="text-sm text-[#475467]">Prêts au retrait</p>
          <p className="mt-2.5 text-4xl font-semibold">{stats ? stats.disponibles.toLocaleString("fr-FR") : "·"}</p>
        </Link>
        <Link href="/packages" className={tile}>
          <p className="text-sm text-[#475467]">Colis facturés</p>
          <p className="mt-2.5 text-4xl font-semibold">{stats ? stats.factures.toLocaleString("fr-FR") : "·"}</p>
        </Link>
        <Link href="/clients" className={tile}>
          <p className="text-sm text-[#475467]">Clients</p>
          <p className="mt-2.5 text-4xl font-semibold">{stats ? stats.totalClients.toLocaleString("fr-FR") : "·"}</p>
        </Link>
        <Link href="/invoices" className={tile}>
          {isAdmin ? (<>
            <p className="text-sm text-[#475467]">Total facturé STANDA</p>
            <p className="mt-2.5 text-[28px] font-semibold leading-tight">{stats ? usd(stats.revenue) : "·"}</p>
            <p className="mt-1 text-[13px] text-[#667085]">{stats ? `${stats.totalInvoices.toLocaleString("fr-FR")} factures` : ""}</p>
          </>) : (<>
            <p className="text-sm text-[#475467]">Factures</p>
            <p className="mt-2.5 text-4xl font-semibold">{stats ? stats.totalInvoices.toLocaleString("fr-FR") : "·"}</p>
          </>)}
        </Link>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <section className="card overflow-hidden xl:col-span-2">
          <div className="flex items-baseline justify-between px-5 py-4">
            <h2 className="h-sec">À traiter</h2>
            <span className="text-[13px] text-[#667085]">{nouvo.length + retraits.length}</span>
          </div>
          {nouvo.length + retraits.length === 0 ? (
            <p className="border-t border-[#eef0f4] px-5 py-6 text-sm text-[#667085]">Aucune demande en attente.</p>
          ) : (
            <div className="max-h-[420px] overflow-y-auto border-t border-[#eef0f4]">
              {retraits.map((r) => (
                <Link key={`r${r.id}`} href="/retraits" className="dash-row flex items-center gap-3 border-b border-[#f2f4f7] px-5 py-3 text-sm hover:bg-[#f7f9fc]">
                  <span className="badge shrink-0 bg-blue-50 text-blue-700">Demande de retrait</span>
                  <span className="min-w-0 flex-1 truncate"><b className="font-semibold">{r.customer_code}</b> {r.customer_name}</span>
                  <span className="hidden shrink-0 text-[#475467] sm:inline">{r.package_count} colis · {Number(r.total_weight).toFixed(2)} lb{r.ville ? ` · ${r.ville}` : ""}</span>
                  <span className="shrink-0 text-[#667085]">{dateFr(r.created_at)}</span>
                </Link>
              ))}
              {nouvo.map((c) => (
                <Link key={`c${c.id}`} href={c.customer_code ? `/clients/${encodeURIComponent(c.customer_code)}` : "/clients"}
                  className="dash-row flex items-center gap-3 border-b border-[#f2f4f7] px-5 py-3 text-sm hover:bg-[#f7f9fc]">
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
          {charts ? <TimeSeriesBarChart series={clientSeries} color="#122B5C" unit="clients" height={130} /> : <Loader inline size={40} />}
        </section>
        <section className="card p-5">
          <h2 className="h-sec mb-4">Clients actifs et inactifs</h2>
          {charts ? <StatusStackedBar slices={clientStatusSlices} /> : <Loader inline size={40} />}
        </section>
      </div>
      {!stats && err && <p className="text-sm text-red-700">{err}</p>}
    </div>
  );
}
