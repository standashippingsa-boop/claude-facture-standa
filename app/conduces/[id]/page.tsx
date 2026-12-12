"use client";
/*
 * Standa Commercial — Fiche Conduce (Faz 3)
 * ══════════════════════════════════════════════════════════
 * PA yon kopi Section Package la. Header spesifik Conduce +
 * MENM PackagesEngine la, filtre pa conduce_id. Zewo dwaplikaj kòd.
 */
import { use, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, Truck, Package, Receipt, Clock, CheckCircle2, Sparkles } from "@/components/icons";
import PackagesEngine from "@/components/PackagesEngine";
import ConduceSummaryPanel from "@/components/ConduceSummaryPanel";
import ConduceManualPaste from "@/components/ConduceManualPaste";
import ConducePaymentControl from "@/components/ConducePaymentControl";
import RefreshButton from "@/components/RefreshButton";
import ConduceReportButton from "@/components/ConduceReportButton";
import ConduceExpenses from "@/components/ConduceExpenses";
import Loader from "@/components/Loader";
import { getConduceById, getConduceStats } from "@/lib/db";
import { dateFr, usd } from "@/lib/utils";
import type { Conduce } from "@/lib/types";
import { returnToOr } from "@/lib/list-context";

import { MessageScreen } from "@/components/Toaster";
export default function ConduceDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const searchParams = useSearchParams();
  const backHref = returnToOr(searchParams.get("returnTo"), "/conduces");
  const [conduce, setConduce] = useState<Conduce | null>(null);
  const [stats, setStats] = useState<Awaited<ReturnType<typeof getConduceStats>> | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [packageListFilter, setPackageListFilter] = useState<"all" | "special" | null>(null);

  /** Chèche conduce a DIRÈKTEMAN pa ID. Vrè erè yo remonte — pa "introuvable" an blan. */
  const load = async () => {
    setErr(null);
    try {
      const c = await getConduceById(id);
      setConduce(c);
      if (c) setStats(await getConduceStats(c.id));
    } catch (e: unknown) {
      setErr((e as Error)?.message ?? "Erreur de chargement.");
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [id]);

  if (loading) return <Loader inline />;
  if (!conduce) return (
    <div className="space-y-3">
      <Link href={backHref} className="text-navy inline-flex items-center gap-1 hover:underline text-sm">
        <ArrowLeft size={14} /> Retour aux Manifestes
      </Link>
      <div className="card p-6 space-y-3">
        {err ? (
          <>
            <MessageScreen tone="error" title="Erreur de chargement" text={err} />
          </>
        ) : (
          <>
            <p className="text-sm font-bold text-ink">Manifeste introuvable</p>
            <p className="text-xs text-mute break-all">
              Aucun manifeste avec l&apos;identifiant <span className="font-mono">{id}</span>.
              Elle a sans doute été supprimée.
            </p>
          </>
        )}
        <button className="btn btn-ghost border border-line !text-xs" onClick={() => { setLoading(true); load(); }}>
          Réessayer
        </button>
      </div>
    </div>
  );

  const restant = stats ? Math.max(0, stats.count - stats.facturedCount) : 0;

  return (
    <div className="space-y-5">
      <Link href={backHref} className="text-navy inline-flex items-center gap-1 hover:underline text-sm">
        <ArrowLeft size={14} /> Retour aux Manifestes
      </Link>

      {/* ===== Header Conduce (spèk: numéro, date, office, poids, facturé, restant, progression) ===== */}
      <div className="card p-5">
        <div className="flex items-start justify-between flex-wrap gap-3 mb-4">
          <div className="flex items-center gap-2">
            <Truck size={22} className="text-navy" />
            <div>
              <h1 className="h-page">Manifeste {conduce.conduce_number}</h1>
              <p className="text-sm text-mute mt-0.5">
                {conduce.office || "Office · "} · {conduce.conduce_date ? dateFr(conduce.conduce_date) : dateFr(conduce.created_at)}
                {stats && stats.count > 0 && conduce.updated_at && (
                  <> · Dernière synchronisation : {new Date(conduce.updated_at).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })}</>
                )}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <RefreshButton onRefresh={load} />
            {stats && stats.count > 0 && <ConduceReportButton conduceIds={[conduce.id]} />}
            <span className="pill pill-gray"><span className="pill-dot" />{conduce.status}</span>
            <ConducePaymentControl conduce={conduce} onChanged={setConduce} />
          </div>
        </div>

        {stats && stats.count === 0 && (
          <div className="rounded-lg bg-amber-50 text-amber-800 text-xs font-semibold px-3 py-2 mb-4 flex items-center gap-2">
            <Clock size={14} /> En attente d&apos;import · sur MCPACK, ouvrez le manifeste
            <span className="font-mono">{conduce.conduce_number}</span>, exportez le fichier Excel et importez ce fichier plus bas.
          </div>
        )}

        {stats && stats.count > 0 && (
          <div className="grid grid-cols-2 gap-2.5 mb-2.5">
            <div className="rounded-xl border border-navy/20 bg-navy/5 p-3">
              <div className="text-mute text-[11px]">Livres STANDA</div>
              <div className="text-lg font-extrabold text-navy mt-0.5 tabular-nums">{stats.standaWeight.toFixed(2)} lb</div>
              <div className="text-[10px] font-bold text-navy/70">{stats.standaCount} colis</div>
            </div>
            <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3">
              <div className="text-mute text-[11px]">Livres Dokasav (Ergens, Blic inclus)</div>
              <div className="text-lg font-extrabold text-amber-800 mt-0.5 tabular-nums">{stats.dokasavWeight.toFixed(2)} lb</div>
              <div className="text-[10px] font-bold text-amber-800/80">{stats.dokasavCount} colis</div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 lg:grid-cols-6 gap-2.5 mb-4">
          {[
            [<Package size={14} />, "Colis", stats?.count ?? 0],
            [<Sparkles size={14} />, "Colis spéciaux", stats?.specialCount ?? 0],
            [<Truck size={14} />, "Poids total", `${(stats?.weight ?? 0).toFixed(1)} lb`],
            [<Receipt size={14} />, "Total facturé", usd(stats?.facturedTotal ?? 0)],
            [<Clock size={14} />, "Restant à facturer", restant],
            [<CheckCircle2 size={14} />, "Vérifiés MCPACK", `${stats?.verifiedCount ?? 0}/${stats?.count ?? 0}`],
          ].map(([icon, label, val], i) => {
            const isPackagesCard = label === "Colis";
            const isSpecialCard = label === "Colis spéciaux";
            return isPackagesCard || isSpecialCard ? (
            <button key={i} type="button" onClick={() => {
              const filter = isSpecialCard ? "special" : "all";
              setPackageListFilter(filter);
              window.setTimeout(() => document.getElementById(filter === "special" ? "colis-speciaux" : "packages-results")?.scrollIntoView({ behavior: "smooth", block: "start" }), 0);
            }} className={isSpecialCard
              ? "rounded-xl border border-amber-200 bg-amber-50/50 p-3 text-left transition hover:border-amber-400 hover:bg-amber-50 focus:outline-none focus:ring-2 focus:ring-amber-400"
              : "rounded-xl border border-blue-200 bg-blue-50/50 p-3 text-left transition hover:border-blue-400 hover:bg-blue-50 focus:outline-none focus:ring-2 focus:ring-blue-400"}
              title={isSpecialCard ? "Afficher les colis spéciaux de cette Conduce" : "Afficher tous les colis de cette Conduce"}>
              <div className="flex items-center gap-1.5 text-mute text-[11px]">{icon as any} {label as string}</div>
              <div className="text-lg font-extrabold text-navy mt-0.5">{val as any}</div>
              <div className={isSpecialCard ? "mt-1 text-[10px] font-bold text-amber-800" : "mt-1 text-[10px] font-bold text-blue-800"}>
                {isSpecialCard ? "Voir les colis et les modifier" : "Voir tous les colis"}
              </div>
            </button>
            ) : (
            <div key={i} className="rounded-xl border border-line p-3">
              <div className="flex items-center gap-1.5 text-mute text-[11px]">{icon as any} {label as string}</div>
              <div className="text-lg font-extrabold text-navy mt-0.5">{val as any}</div>
            </div>
            );
          })}
        </div>
      </div>

      {/* ===== Tablo Packages (menm motè) + Summary Panel (Faz 4) ===== */}
      <ConduceManualPaste conduceId={conduce.id} conduceNumber={conduce.conduce_number} onLinked={load} />

      {/* Rezime — PLEINE LARGEUR, anlè tablo a (li te twò sere nan kwen an) */}
      <ConduceSummaryPanel conduceId={conduce.id} />

      {/* Dépenses du dossier (camion, DGA, manutention…) → comptabilité */}
      <div className="mb-4"><ConduceExpenses conduceId={conduce.id} conduceNumber={conduce.conduce_number} /></div>

      <PackagesEngine conduceId={conduce.id} hideHeader packageListFilter={packageListFilter} />
    </div>
  );
}
