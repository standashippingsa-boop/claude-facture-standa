"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ChevronLeft, ChevronRight, Download, LogOut, Plus, RefreshCw, Trash2, X } from "@/components/icons";
import Logo from "@/components/Logo";
import { Spinner } from "@/components/Loader";
import StaffNotifications from "@/components/StaffNotifications";
import { ExpenseForm, accountingPost } from "@/components/ConduceExpenses";
import { supabase } from "@/lib/supabase";
import {
  ENTITY_LABEL, periodRange, shiftAnchor, todayLocal,
  type AccountingReport, type Entity, type Ledger
} from "@/lib/accounting";

/**
 * COMPTABILITÉ — modèle « B + D » approuvé : deux cartes de compte (Standa,
 * Dokasav) tenues séparément, une feuille de calcul à formules pour le compte
 * actif, et le fil des mouvements en direct.
 */
type Period = "day" | "week" | "month";
type Sheet = "resultat" | "depenses" | "clients" | "soldes" | "mcpack" | "livres";

const ORANGE = "#E2580F";
const NAVY = "#1F2A52";
const GOLD = "#E8C35A";
const INK = "#0E1222";
const MUTE = "#6A7086";

const fmt = (n: number, d = 2) => (Number(n) || 0).toLocaleString("fr-FR", { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = (n: number) => `${fmt(n)} $`;
const lb = (n: number) => `${fmt(n, 1)} lb`;
const dayFr = (d: string) => d ? d.split("-").reverse().join("/") : "—";
const MONTHS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
function periodLabel(kind: Period, from: string, to: string) {
  if (kind === "month") return `${MONTHS[Number(from.slice(5, 7)) - 1]} ${from.slice(0, 4)}`;
  if (kind === "day") return from === todayLocal() ? `Aujourd'hui · ${dayFr(from)}` : dayFr(from);
  return `${dayFr(from)} → ${dayFr(to)}`;
}
const timeFr = (iso: string) => {
  const d = new Date(iso); if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("fr-FR", { timeZone: "America/Port-au-Prince", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);
};

async function fetchReport(from: string, to: string) {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Session expirée : reconnectez-vous.");
  const res = await fetch(`/api/accounting?from=${from}&to=${to}`, { cache: "no-store", headers: { Authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => null);
  if (!json?.ok) throw new Error(json?.reason || "Rapport indisponible.");
  return json as { report: AccountingReport; role: string };
}

export default function AccountingDashboard() {
  const router = useRouter();
  const [period, setPeriod] = useState<Period>("month");
  const [anchor, setAnchor] = useState(todayLocal());
  const [entity, setEntity] = useState<Entity>("standa");
  const [sheet, setSheet] = useState<Sheet>("resultat");
  const [report, setReport] = useState<AccountingReport | null>(null);
  const [role, setRole] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expenseOpen, setExpenseOpen] = useState(false);
  const range = useMemo(() => periodRange(period, anchor), [period, anchor]);

  const load = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true); else setLoading(true);
    try {
      const json = await fetchReport(range.from, range.to);
      setReport(json.report); setRole(json.role); setError(null);
    } catch (e) { setError((e as Error).message); }
    finally { setLoading(false); setRefreshing(false); }
  }, [range.from, range.to]);
  useEffect(() => { load(); }, [load]);
  // Mouvements « en direct » : rafraîchissement discret toutes les 60 s.
  useEffect(() => {
    const t = window.setInterval(() => { if (document.visibilityState === "visible") load(true); }, 60_000);
    return () => window.clearInterval(t);
  }, [load]);

  const logout = async () => { await supabase.auth.signOut({ scope: "local" }); router.replace("/comptable-login"); };
  const standalone = role === "comptable";
  const L = report?.ledgers[entity];
  const periodWord = period === "day" ? "du jour" : period === "week" ? "de la semaine" : "du mois";

  const exportXlsx = async () => {
    if (!report) return;
    const XLSX: any = await import("xlsx");
    const wb = XLSX.utils.book_new();
    const lines = (l: Ledger) => [
      ["L1", "Ventes (factures émises)", l.ventes, "=SOMME(factures)"],
      ["L2", "Achats MCPACK", -l.achatsMcpack, `=livres × ${report.rate} $`],
      ["L3", "Marge brute", l.margeBrute, "=L1 − L2"],
      ["L4", "Dépenses des conduces", -l.depConduces, "=SOMME(dépenses conduces)"],
      ["L5", "Frais généraux", -l.fraisGeneraux, "=SOMME(frais)"],
      ["L6", "Résultat net", l.resultat, "=L3 − L4 − L5"],
      ["L7", "Résultat par livre", l.parLivre, `=L6 ÷ ${fmt(l.livres, 1)} lb`],
      [], ["", "Encaissé", l.encaisse, ""], ["", "Payé à MCPACK", -l.payeMcpack, ""], ["", "Trésorerie de la période", l.tresorerie, "=Encaissé − MCPACK − dépenses"]
    ];
    const res = [["Période", `${report.from} → ${report.to}`], ["Tarif MCPACK ($/lb)", report.rate], []];
    for (const e of ["standa", "dokasav"] as Entity[]) res.push([ENTITY_LABEL[e].toUpperCase()], ["#", "Poste", "Montant (USD)", "Formule"], ...lines(report.ledgers[e]) as any[], []);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(res), "Résultat");
    for (const e of ["standa", "dokasav"] as Entity[]) {
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(report.profits[e].map((p) => ({ Code: p.code, Client: p.name, Colis: p.colis, Livres: p.livres, "Ventes $": p.ventes, "Coût MCPACK $": p.coutMcpack, "Dépenses $": p.depenses, "Marge $": p.marge, "Colis non facturés": p.nonFactures }))), `Clients ${ENTITY_LABEL[e]}`);
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(report.balances[e].map((b) => ({ Code: b.code, Client: b.name, Factures: b.invoices, "Solde $": b.balanceUsd, "Plus ancienne": b.oldest }))), `Soldes ${ENTITY_LABEL[e]}`);
    }
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(report.expenses.map((x) => ({ Date: x.spent_on, Nature: x.category, Conduce: x.conduce_number, Note: x.label, Montant: x.amount, Devise: x.currency, "USD": x.amount_usd, "Part Standa $": x.split.standa, "Part Dokasav $": x.split.dokasav, "Saisi par": x.created_by_name }))), "Dépenses");
    XLSX.writeFile(wb, `comptabilite-${report.from}_${report.to}.xlsx`);
  };

  return (
    <div className={`${standalone ? "min-h-screen bg-[#F5F6FA] px-3 pb-12 pt-4 sm:px-6 lg:px-10" : ""} text-[#0E1222]`}>
      <div className="mx-auto flex max-w-[1240px] flex-col gap-4">
        {standalone && (
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5"><Logo size={34} rounded="rounded-full" /><div><p className="text-sm font-extrabold">STANDA</p><p className="text-[11px] font-semibold text-[#6A7086]">Comptabilité</p></div></div>
            <div className="flex items-center gap-1.5">
              <StaffNotifications variant="icon" />
              <button type="button" onClick={logout} aria-label="Déconnexion" className="grid h-10 w-10 place-items-center rounded-xl border border-[#DCDFEA] bg-white text-[#6A7086] hover:text-[#0E1222]"><LogOut size={16} /></button>
            </div>
          </div>
        )}

        {/* ── En-tête ── */}
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[#6A7086]">Comptabilité · {periodLabel(period, range.from, range.to)}</p>
            <h1 className="mt-0.5 text-[clamp(24px,3vw,30px)] font-extrabold tracking-tight">Vos deux comptes</h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div role="tablist" aria-label="Période" className="flex rounded-xl border border-[#DCDFEA] bg-white p-[3px]">
              {(["day", "week", "month"] as Period[]).map((p) => (
                <button key={p} type="button" role="tab" aria-selected={period === p} onClick={() => setPeriod(p)}
                  className={`min-h-[38px] rounded-[9px] px-3 text-[13px] ${period === p ? "bg-[#0E1222] font-bold text-white" : "font-semibold text-[#6A7086]"}`}>
                  {p === "day" ? "Jour" : p === "week" ? "Semaine" : "Mois"}
                </button>
              ))}
            </div>
            <div className="flex rounded-xl border border-[#DCDFEA] bg-white p-[3px]">
              <button type="button" aria-label="Période précédente" onClick={() => setAnchor((a) => shiftAnchor(period, a, -1))} className="grid h-[38px] w-9 place-items-center rounded-[9px] text-[#6A7086] hover:bg-[#F5F6FA]"><ChevronLeft size={16} /></button>
              <button type="button" onClick={() => setAnchor(todayLocal())} className="min-h-[38px] rounded-[9px] px-2.5 text-[13px] font-semibold text-[#6A7086] hover:bg-[#F5F6FA]">Auj.</button>
              <button type="button" aria-label="Période suivante" onClick={() => setAnchor((a) => shiftAnchor(period, a, 1))} className="grid h-[38px] w-9 place-items-center rounded-[9px] text-[#6A7086] hover:bg-[#F5F6FA]"><ChevronRight size={16} /></button>
            </div>
            <button type="button" aria-label="Actualiser" onClick={() => load(true)} className="grid h-[44px] w-[44px] place-items-center rounded-xl border border-[#DCDFEA] bg-white text-[#6A7086]">
              {refreshing ? <Spinner /> : <RefreshCw size={16} />}
            </button>
            <button type="button" onClick={() => setExpenseOpen(true)} className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[#E2580F] px-4 text-sm font-bold text-white shadow-sm hover:brightness-95">
              <Plus size={16} /> Dépense
            </button>
          </div>
        </header>

        {loading && !report ? <div className="grid place-items-center rounded-2xl bg-white p-16"><Spinner /></div>
          : error && !report ? <div className="rounded-2xl border border-red-200 bg-red-50 p-6 text-sm font-semibold text-red-800">{error} <button type="button" className="ml-2 underline" onClick={() => load()}>Réessayer</button></div>
          : report && L && (
          <>
            {/* ── Cartes de compte ── */}
            <section className="grid gap-3.5 md:grid-cols-2 xl:grid-cols-[1fr_1fr_0.8fr]">
              {(["standa", "dokasav"] as Entity[]).map((e) => {
                const l = report.ledgers[e];
                const active = entity === e;
                const isStanda = e === "standa";
                return (
                  <button key={e} type="button" onClick={() => setEntity(e)} aria-pressed={active}
                    className="relative flex min-w-0 flex-col gap-3.5 overflow-hidden rounded-[22px] p-5 text-left text-white transition"
                    style={{ background: isStanda ? ORANGE : NAVY, outline: active ? `3px solid ${INK}` : "none", outlineOffset: 3 }}>
                    <svg aria-hidden="true" viewBox="0 0 200 200" className="pointer-events-none absolute -right-12 -top-12 w-[210px]" style={{ opacity: isStanda ? 0.18 : 0.16 }}>
                      {isStanda ? <circle cx="100" cy="100" r="88" fill="none" stroke="#fff" strokeWidth="22" /> : <rect x="22" y="22" width="156" height="156" rx="40" fill="none" stroke={GOLD} strokeWidth="22" />}
                    </svg>
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-lg font-extrabold">{ENTITY_LABEL[e]}</p>
                      <span className="rounded-full px-2.5 py-1 text-xs font-bold" style={{ background: isStanda ? "rgba(255,255,255,.22)" : "rgba(232,195,90,.25)", color: isStanda ? "#fff" : "#F5DC8E" }}>
                        {active ? "affiché ci-dessous" : "voir ce compte"}
                      </span>
                    </div>
                    <div>
                      <p className="text-[13px] opacity-90">Résultat {periodWord}</p>
                      <p className="mt-0.5 text-[30px] font-extrabold tracking-tight">{l.resultat < 0 ? "− " : ""}{usd(Math.abs(l.resultat))}</p>
                      <p className="text-xs font-semibold opacity-85">{l.resultat >= 0 ? "Bénéfice" : "Perte"} · {lb(l.livres)} · {l.colis} colis</p>
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-[13px]">
                      <div className="rounded-xl px-2.5 py-2" style={{ background: isStanda ? "rgba(255,255,255,.16)" : "rgba(255,255,255,.1)" }}><span className="opacity-85">Facturé</span><b className="block text-[15px]">{usd(l.ventes)}</b></div>
                      <div className="rounded-xl px-2.5 py-2" style={{ background: isStanda ? "rgba(255,255,255,.16)" : "rgba(255,255,255,.1)" }}><span className="opacity-85">Encaissé</span><b className="block text-[15px]">{usd(l.encaisse)}</b></div>
                    </div>
                  </button>
                );
              })}
              <LivresCard report={report} />
            </section>

            {/* ── Feuille + colonne droite ── */}
            <section className="grid items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(300px,2fr)]">
              <div className="min-w-0 overflow-hidden rounded-[20px] border border-[#E4E6EF] bg-white">
                <div role="tablist" aria-label={`Feuilles ${ENTITY_LABEL[entity]}`} className="flex gap-0.5 overflow-x-auto border-b border-[#E6E8F0] px-3">
                  {([["resultat", "Résultat"], ["depenses", "Dépenses"], ["clients", "Bénéfice / client"], ["soldes", "Soldes"], ["mcpack", "MCPACK"], ["livres", "Livres"]] as [Sheet, string][]).map(([k, label]) => (
                    <button key={k} type="button" role="tab" aria-selected={sheet === k} onClick={() => setSheet(k)}
                      className={`min-h-[44px] shrink-0 whitespace-nowrap border-b-[3px] px-3.5 text-[13px] ${sheet === k ? "border-[#3B4BDB] font-bold text-[#0E1222]" : "border-transparent font-semibold text-[#6A7086]"}`}>{label}</button>
                  ))}
                  <span className="ml-auto hidden shrink-0 items-center pl-3 text-xs font-bold sm:flex" style={{ color: entity === "standa" ? ORANGE : NAVY }}>● {ENTITY_LABEL[entity]}</span>
                </div>
                {sheet === "resultat" && <ResultSheet l={L} rate={report.rate} report={report} entity={entity} />}
                {sheet === "depenses" && <ExpensesSheet report={report} entity={entity} canDelete={role === "admin" || role === "comptable"} onChanged={() => load(true)} />}
                {sheet === "clients" && <ProfitSheet report={report} entity={entity} />}
                {sheet === "soldes" && <BalancesSheet report={report} entity={entity} />}
                {sheet === "mcpack" && <McpackSheet report={report} entity={entity} />}
                {sheet === "livres" && <LivresSheet report={report} />}
                <div className="flex flex-wrap items-center gap-2.5 border-t border-[#E6E8F0] bg-[#FAFBFD] px-4 py-3.5">
                  <Chips report={report} entity={entity} />
                  <button type="button" onClick={exportXlsx} className="ml-auto inline-flex min-h-[38px] items-center gap-2 rounded-[10px] border border-[#DCDFEA] bg-white px-3.5 text-[13px] font-bold"><Download size={15} /> Exporter .xlsx</button>
                </div>
              </div>

              <div className="flex min-w-0 flex-col gap-4">
                <Movements report={report} entity={entity} />
                <TopBalances report={report} entity={entity} onAll={() => setSheet("soldes")} />
              </div>
            </section>
          </>
        )}
      </div>

      {expenseOpen && <ExpenseDialog report={report} onClose={() => setExpenseOpen(false)} onSaved={() => { load(true); }} />}
    </div>
  );
}

/* ───────────────────────── Cartes / feuilles ───────────────────────── */

function LivresCard({ report }: { report: AccountingReport }) {
  const days = report.series.day;
  const sum = (n: number) => days.slice(-n).reduce((s, p) => ({ standa: s.standa + p.standa, dokasav: s.dokasav + p.dokasav }), { standa: 0, dokasav: 0 });
  const d1 = sum(1), d7 = sum(7), d30 = sum(30);
  const tot = d30.standa + d30.dokasav;
  const pctS = tot > 0 ? Math.round((d30.standa / tot) * 100) : 0;
  return (
    <article className="flex min-w-0 flex-col gap-2.5 rounded-[22px] border border-[#E4E6EF] bg-white p-5 md:col-span-2 xl:col-span-1">
      <p className="font-extrabold">Livres MCPACK</p>
      {[["Aujourd'hui", d1], ["7 jours", d7], ["30 jours", d30]].map(([label, v]) => {
        const val = v as { standa: number; dokasav: number };
        return <div key={label as string} className="flex justify-between text-sm"><span className="text-[#6A7086]">{label as string}</span><b className="font-mono">{lb(val.standa + val.dokasav)}</b></div>;
      })}
      <div className="flex h-2 overflow-hidden rounded bg-[#EEF0F6]"><div style={{ width: `${pctS}%`, background: ORANGE }} /><div style={{ width: `${tot > 0 ? 100 - pctS : 0}%`, background: NAVY }} /></div>
      <p className="text-xs text-[#6A7086]">Standa {pctS} % · Dokasav {tot > 0 ? 100 - pctS : 0} % <span className="opacity-70">(30 j)</span></p>
    </article>
  );
}

function FxBar({ cell, formula }: { cell: string; formula: string }) {
  return (
    <div className="flex items-center gap-2.5 overflow-x-auto border-b border-[#E6E8F0] bg-[#FAFBFD] px-4 py-2.5 text-[13px]">
      <span className="font-mono font-bold text-[#6A7086]">{cell}</span><span className="font-mono font-bold text-[#3B4BDB]">fx</span>
      <span className="whitespace-nowrap font-mono">{formula}</span>
    </div>
  );
}

const TH = "border-b border-r border-[#E6E8F0] bg-[#F5F6FA] px-3 py-2.5 text-left text-[11px] font-bold uppercase tracking-[.06em] text-[#6A7086]";
const TD = "border-b border-r border-[#E6E8F0] px-3 py-2.5";

function ResultSheet({ l, rate, report, entity }: { l: Ledger; rate: number; report: AccountingReport; entity: Entity }) {
  const [sel, setSel] = useState(6);
  const rows: Array<{ n: number; label: string; v: number; f: string; kind?: "sub" | "total"; neg?: boolean; unit?: string }> = [
    { n: 1, label: "Ventes (factures émises)", v: l.ventes, f: `=SOMME(${l.facturesCount} factures)` },
    { n: 2, label: "Achats MCPACK", v: l.achatsMcpack, f: `=${fmt(l.livres, 1)} lb × ${rate} $`, neg: true },
    { n: 3, label: "Marge brute", v: l.margeBrute, f: "=L1 − L2", kind: "sub" },
    { n: 4, label: "Dépenses des conduces", v: l.depConduces, f: "=SOMME(dépenses conduces)", neg: true },
    { n: 5, label: "Frais généraux", v: l.fraisGeneraux, f: "=SOMME(frais sans conduce)", neg: true },
    { n: 6, label: "Résultat net", v: l.resultat, f: "=L3 − L4 − L5", kind: "total" },
    { n: 7, label: "Résultat par livre", v: l.parLivre, f: `=L6 ÷ ${fmt(l.livres, 1)} lb`, kind: "sub", unit: "$/lb" }
  ];
  const cur = rows.find((r) => r.n === sel) ?? rows[5];
  const cash = [
    { label: "Encaissé (paiements reçus)", v: l.encaisse, f: `${l.paiementsCount} paiements` },
    { label: "Payé à MCPACK", v: -l.payeMcpack, f: "Conduces marqués payés" },
    { label: "Dépenses + frais", v: -(l.depConduces + l.fraisGeneraux), f: "=L4 + L5" },
    { label: "Trésorerie de la période", v: l.tresorerie, f: "=Encaissé − MCPACK − dépenses", total: true }
  ];
  const margin = l.ventes > 0 ? (l.resultat / l.ventes) * 100 : 0;
  return (
    <>
      <FxBar cell={`L${cur.n}`} formula={`${cur.f}  ·  ${cur.label}`} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[540px] border-separate border-spacing-0 text-sm">
          <thead><tr><th className={`${TH} w-[7%] text-center`}>#</th><th className={`${TH} w-[41%]`}>Poste</th><th className={`${TH} w-[22%] text-right`}>Montant</th><th className={`${TH} w-[30%]`}>Formule</th></tr></thead>
          <tbody>
            {rows.map((r) => {
              const bg = r.kind === "total" ? (r.v >= 0 ? "#E9F7EF" : "#FDECEA") : r.kind === "sub" ? "#F3F6FF" : "#fff";
              const color = r.kind === "total" ? (r.v >= 0 ? "#12784A" : "#B42318") : r.neg ? "#B42318" : INK;
              return (
                <tr key={r.n} onClick={() => setSel(r.n)} className="cursor-pointer">
                  <th scope="row" className={`${TD} bg-[#F5F6FA] text-center font-semibold text-[#6A7086]`}>{r.n}</th>
                  <td className={`${TD} ${r.kind ? "font-extrabold" : "font-medium"}`} style={{ background: bg }}>{r.label}</td>
                  <td className={`${TD} whitespace-nowrap text-right font-mono ${r.kind ? "font-extrabold" : "font-medium"}`} style={{ background: bg, color, outline: sel === r.n ? "2px solid #3B4BDB" : "none", outlineOffset: -2 }}>
                    {r.neg && r.v > 0 ? "− " : ""}{r.unit ? `${fmt(r.v)} ${r.unit}` : fmt(r.v)}
                  </td>
                  <td className={`${TD} font-mono text-xs text-[#3B4BDB]`} style={{ background: bg }}>{r.f}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="grid gap-px border-t border-[#E6E8F0] bg-[#E6E8F0] sm:grid-cols-3">
        {[["Taux de marge nette", `${fmt(margin, 1)} %`, "=L6 ÷ L1"], ["Vente moyenne / lb", `${fmt(l.livres > 0 ? l.ventes / l.livres : 0)} $`, "=L1 ÷ livres"], ["Coût MCPACK / lb", `${fmt(report.rate)} $`, "tarif Paramètres"]].map(([k, v, f]) => (
          <div key={k} className="bg-white px-4 py-3"><p className="text-[11px] font-bold uppercase tracking-wide text-[#6A7086]">{k}</p><p className="font-mono text-lg font-bold">{v}</p><p className="font-mono text-[11px] text-[#3B4BDB]">{f}</p></div>
        ))}
      </div>
      <div className="border-t border-[#E6E8F0]">
        <p className="px-4 pb-1 pt-3 text-[11px] font-bold uppercase tracking-[.06em] text-[#6A7086]">Vue trésorerie · {ENTITY_LABEL[entity]}</p>
        <div className="overflow-x-auto"><table className="w-full min-w-[480px] border-separate border-spacing-0 text-sm"><tbody>
          {cash.map((c) => (
            <tr key={c.label} style={{ background: c.total ? (c.v >= 0 ? "#E9F7EF" : "#FDECEA") : "#fff" }}>
              <td className={`${TD} ${c.total ? "font-extrabold" : "font-medium"}`}>{c.label}</td>
              <td className={`${TD} whitespace-nowrap text-right font-mono ${c.total ? "font-extrabold" : ""}`} style={{ color: c.v < 0 ? "#B42318" : c.total ? "#12784A" : INK }}>{c.v < 0 ? "− " : ""}{fmt(Math.abs(c.v))}</td>
              <td className={`${TD} font-mono text-xs text-[#3B4BDB]`}>{c.f}</td>
            </tr>
          ))}
        </tbody></table></div>
      </div>
    </>
  );
}

function ExpensesSheet({ report, entity, canDelete, onChanged }: { report: AccountingReport; entity: Entity; canDelete: boolean; onChanged: () => void }) {
  const rows = report.expenses.filter((x) => x.split[entity] > 0);
  const total = rows.reduce((s, x) => s + x.split[entity], 0);
  const byCat = new Map<string, number>();
  for (const x of rows) byCat.set(x.category, (byCat.get(x.category) ?? 0) + x.split[entity]);
  const remove = async (id: string) => {
    if (!confirm("Supprimer cette dépense ?")) return;
    try { await accountingPost({ action: "delete_expense", id }); onChanged(); } catch (e) { alert((e as Error).message); }
  };
  return (
    <>
      <FxBar cell="Σ" formula={`=SOMME(part ${ENTITY_LABEL[entity]}) = ${fmt(total)} $  ·  répartition aux livres du conduce`} />
      {byCat.size > 0 && (
        <div className="flex flex-wrap gap-2 border-b border-[#E6E8F0] px-4 py-3">
          {Array.from(byCat.entries()).sort((a, b) => b[1] - a[1]).map(([c, v]) => (
            <span key={c} className="rounded-full bg-[#F5F6FA] px-3 py-1 text-xs font-semibold">{c} · <b className="font-mono">{fmt(v)} $</b></span>
          ))}
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] border-separate border-spacing-0 text-sm">
          <thead><tr>{["Date", "Nature", "Conduce", "Montant saisi", `Part ${ENTITY_LABEL[entity]}`, ""].map((h, i) => <th key={i} className={`${TH} ${i >= 3 && i <= 4 ? "text-right" : ""}`}>{h}</th>)}</tr></thead>
          <tbody>
            {rows.length === 0 ? <tr><td colSpan={6} className="px-4 py-10 text-center text-[#6A7086]">Aucune dépense sur la période.</td></tr>
              : rows.map((x) => (
                <tr key={x.id}>
                  <td className={`${TD} whitespace-nowrap font-mono text-xs`}>{dayFr(x.spent_on)}</td>
                  <td className={TD}><p className="font-semibold">{x.category}</p><p className="text-xs text-[#6A7086]">{[x.label, x.created_by_name].filter(Boolean).join(" · ")}</p></td>
                  <td className={`${TD} font-mono text-xs`}>{x.conduce_number || <span className="text-[#6A7086]">Frais généraux</span>}</td>
                  <td className={`${TD} text-right font-mono`}>{fmt(x.amount)} {x.currency}</td>
                  <td className={`${TD} text-right font-mono font-bold text-[#B42318]`}>− {fmt(x.split[entity])}</td>
                  <td className={`${TD} w-10 text-center`}>{canDelete && <button type="button" aria-label="Supprimer" onClick={() => remove(x.id)} className="text-[#6A7086] hover:text-[#B42318]"><Trash2 size={15} /></button>}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function ProfitSheet({ report, entity }: { report: AccountingReport; entity: Entity }) {
  const [q, setQ] = useState("");
  const rows = report.profits[entity].filter((p) => !q || `${p.code} ${p.name}`.toLowerCase().includes(q.toLowerCase()));
  const tot = rows.reduce((s, p) => ({ v: s.v + p.ventes, c: s.c + p.coutMcpack, d: s.d + p.depenses, m: s.m + p.marge }), { v: 0, c: 0, d: 0, m: 0 });
  return (
    <>
      <FxBar cell="M" formula="=Vente du colis − livres × tarif MCPACK − part des dépenses du conduce" />
      <div className="border-b border-[#E6E8F0] px-4 py-2.5"><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Chercher un client…" className="w-full rounded-lg border border-[#DCDFEA] px-3 py-2 text-sm focus:border-[#3B4BDB] focus:outline-none sm:max-w-xs" /></div>
      <div className="max-h-[560px] overflow-auto">
        <table className="w-full min-w-[720px] border-separate border-spacing-0 text-sm">
          <thead className="sticky top-0 z-10"><tr>{["Client", "Colis", "Livres", "Ventes", "MCPACK", "Dépenses", "Marge"].map((h, i) => <th key={h} className={`${TH} ${i ? "text-right" : ""}`}>{h}</th>)}</tr></thead>
          <tbody>
            {rows.length === 0 ? <tr><td colSpan={7} className="px-4 py-10 text-center text-[#6A7086]">Aucun colis reçu sur la période.</td></tr> : rows.map((p) => (
              <tr key={p.code}>
                <td className={TD}><p className="font-mono text-xs font-bold">{p.code}</p><p className="max-w-[220px] truncate text-xs text-[#6A7086]">{p.name}{p.nonFactures > 0 && <span className="ml-1 font-semibold text-amber-700">· {p.nonFactures} non facturé{p.nonFactures > 1 ? "s" : ""}</span>}</p></td>
                <td className={`${TD} text-right font-mono`}>{p.colis}</td>
                <td className={`${TD} text-right font-mono`}>{fmt(p.livres, 1)}</td>
                <td className={`${TD} text-right font-mono`}>{fmt(p.ventes)}</td>
                <td className={`${TD} text-right font-mono text-[#B42318]`}>− {fmt(p.coutMcpack)}</td>
                <td className={`${TD} text-right font-mono text-[#B42318]`}>{p.depenses > 0 ? `− ${fmt(p.depenses)}` : "0,00"}</td>
                <td className={`${TD} text-right font-mono font-bold`} style={{ color: p.marge >= 0 ? "#12784A" : "#B42318", background: p.marge >= 0 ? "#F2FAF5" : "#FEF4F3" }}>{fmt(p.marge)}</td>
              </tr>
            ))}
          </tbody>
          {rows.length > 0 && <tfoot><tr className="bg-[#F3F6FF] font-extrabold"><td className={TD}>Total ({rows.length})</td><td className={TD} /><td className={TD} /><td className={`${TD} text-right font-mono`}>{fmt(tot.v)}</td><td className={`${TD} text-right font-mono`}>− {fmt(tot.c)}</td><td className={`${TD} text-right font-mono`}>− {fmt(tot.d)}</td><td className={`${TD} text-right font-mono`} style={{ color: tot.m >= 0 ? "#12784A" : "#B42318" }}>{fmt(tot.m)}</td></tr></tfoot>}
        </table>
      </div>
    </>
  );
}

function BalancesSheet({ report, entity }: { report: AccountingReport; entity: Entity }) {
  const rows = report.balances[entity];
  const total = rows.reduce((s, b) => s + b.balanceUsd, 0);
  return (
    <>
      <FxBar cell="Σ" formula={`=SOMME(factures − paiements) = ${fmt(total)} $  ·  ${rows.length} clients · toutes dates`} />
      <div className="max-h-[560px] overflow-auto">
        <table className="w-full min-w-[520px] border-separate border-spacing-0 text-sm">
          <thead className="sticky top-0 z-10"><tr>{["Client", "Factures", "Plus ancienne", "Solde dû"].map((h, i) => <th key={h} className={`${TH} ${i ? "text-right" : ""}`}>{h}</th>)}</tr></thead>
          <tbody>
            {rows.length === 0 ? <tr><td colSpan={4} className="px-4 py-10 text-center text-[#6A7086]">Aucun solde client.</td></tr> : rows.map((b) => (
              <tr key={b.code}>
                <td className={TD}><p className="font-mono text-xs font-bold">{b.code}</p><p className="max-w-[260px] truncate text-xs text-[#6A7086]">{b.name}</p></td>
                <td className={`${TD} text-right font-mono`}>{b.invoices}</td>
                <td className={`${TD} text-right font-mono text-xs`}>{dayFr(b.oldest)}</td>
                <td className={`${TD} text-right font-mono font-bold text-[#B42318]`}>{fmt(b.balanceUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function McpackSheet({ report, entity }: { report: AccountingReport; entity: Entity }) {
  const l = report.ledgers[entity];
  const payments = report.movements.filter((m) => m.kind === "mcpack" && m.entity === entity);
  return (
    <>
      <FxBar cell="M" formula={`=livres × ${report.rate} $  ·  dû = Conduces non payés`} />
      <div className="grid gap-px bg-[#E6E8F0] sm:grid-cols-3">
        {[["Achats de la période", l.achatsMcpack, `${fmt(l.livres, 1)} lb × ${report.rate} $`], ["Payé sur la période", l.payeMcpack, "Conduces marqués payés"], ["Reste dû à MCPACK", report.mcpackDue[entity], "toutes dates"]].map(([k, v, f]) => (
          <div key={k as string} className="bg-white px-4 py-4"><p className="text-[11px] font-bold uppercase tracking-wide text-[#6A7086]">{k as string}</p><p className="font-mono text-xl font-bold">{usd(v as number)}</p><p className="font-mono text-[11px] text-[#3B4BDB]">{f as string}</p></div>
        ))}
      </div>
      <p className="border-t border-[#E6E8F0] px-4 pb-1 pt-3 text-[11px] font-bold uppercase tracking-[.06em] text-[#6A7086]">Derniers paiements MCPACK</p>
      <ul className="divide-y divide-[#F0F1F6] px-4 pb-2">
        {payments.length === 0 ? <li className="py-6 text-center text-sm text-[#6A7086]">Aucun paiement MCPACK récent.</li> : payments.slice(0, 15).map((m, i) => (
          <li key={i} className="flex items-center justify-between gap-3 py-2.5 text-sm"><div><p className="font-semibold">{m.label}</p><p className="text-xs text-[#6A7086]">{m.detail} · {timeFr(m.at)}</p></div><b className="font-mono text-[#B42318]">− {fmt(Math.abs(m.amountUsd))}</b></li>
        ))}
      </ul>
    </>
  );
}

function LivresSheet({ report }: { report: AccountingReport }) {
  const [scale, setScale] = useState<"day" | "week" | "month">("day");
  const data = report.series[scale];
  const tot = data.reduce((s, p) => ({ s: s.s + p.standa, d: s.d + p.dokasav }), { s: 0, d: 0 });
  return (
    <>
      <FxBar cell="lb" formula={`=SOMME(livres des Conduces)  ·  Standa ${fmt(tot.s, 1)} lb · Dokasav ${fmt(tot.d, 1)} lb`} />
      <div className="flex gap-1 px-4 pt-3">
        {([["day", "30 jours"], ["week", "12 semaines"], ["month", "12 mois"]] as const).map(([k, label]) => (
          <button key={k} type="button" onClick={() => setScale(k)} className={`rounded-lg px-3 py-1.5 text-xs font-bold ${scale === k ? "bg-[#0E1222] text-white" : "bg-[#F5F6FA] text-[#6A7086]"}`}>{label}</button>
        ))}
      </div>
      <div className="h-[300px] px-2 pb-3 pt-2">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
            <CartesianGrid vertical={false} stroke="#EEF0F6" />
            <XAxis dataKey="label" tick={{ fontSize: 11, fill: MUTE }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={8} />
            <YAxis tick={{ fontSize: 11, fill: MUTE }} tickLine={false} axisLine={false} width={48} />
            <Tooltip formatter={(v, name) => [`${fmt(Number(v), 1)} lb`, name === "standa" ? "Standa" : "Dokasav"]} cursor={{ fill: "#F5F6FA" }} />
            <Bar dataKey="standa" stackId="a" fill={ORANGE} radius={[0, 0, 0, 0]} />
            <Bar dataKey="dokasav" stackId="a" fill={NAVY} radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </>
  );
}

function Chips({ report, entity }: { report: AccountingReport; entity: Entity }) {
  const inPeriod = report.conduces.filter((c) => c.date >= report.from && c.date <= report.to && c.colis > 0);
  const noExpense = inPeriod.filter((c) => c.depensesUsd <= 0).length;
  const l = report.ledgers[entity];
  const chip = (ok: boolean, text: string) => <span key={text} className={`rounded-full px-2.5 py-1.5 text-[13px] font-semibold ${ok ? "bg-[#E6F6EE] text-[#12784A]" : "bg-[#FDECEA] text-[#B42318]"}`}>{ok ? "✓" : "!"} {text}</span>;
  return (
    <>
      {chip(true, "Dokasav séparé de Standa")}
      {chip(l.resultat >= 0, l.resultat >= 0 ? "Résultat positif" : "Période en perte")}
      {chip(noExpense === 0, noExpense === 0 ? "Dépenses saisies sur chaque conduce" : `${noExpense} conduce${noExpense > 1 ? "s" : ""} sans dépense`)}
    </>
  );
}

function Movements({ report, entity }: { report: AccountingReport; entity: Entity }) {
  const rows = report.movements.filter((m) => m.entity === entity).slice(0, 12);
  return (
    <div className="rounded-[20px] border border-[#E4E6EF] bg-white px-[18px] py-4">
      <div className="flex items-center justify-between gap-2"><h2 className="text-[17px] font-extrabold">Mouvements</h2><span className="rounded-full bg-[#E6F6EE] px-2.5 py-1 text-[11px] font-extrabold text-[#12784A]">● EN DIRECT</span></div>
      <ul className="mt-1">
        {rows.length === 0 ? <li className="py-6 text-center text-sm text-[#6A7086]">Aucun mouvement.</li> : rows.map((m, i) => {
          const inflow = m.amountUsd >= 0;
          return (
            <li key={i} className="flex items-center gap-3 border-b border-[#F0F1F6] py-2.5 last:border-0">
              <span className={`grid h-[38px] w-[38px] shrink-0 place-items-center rounded-xl font-extrabold ${inflow ? "bg-[#E6F6EE] text-[#12784A]" : "bg-[#FDECEA] text-[#B42318]"}`}>{inflow ? "↓" : "↑"}</span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-bold">{m.kind === "paiement" ? "Paiement · " : m.kind === "depense" ? "Dépense · " : ""}{m.label}</p>
                <p className="truncate text-xs text-[#6A7086]">{m.detail} · {timeFr(m.at)}</p>
              </div>
              <b className={`whitespace-nowrap font-mono text-sm ${inflow ? "text-[#12784A]" : "text-[#B42318]"}`}>{inflow ? "+ " : "− "}{fmt(Math.abs(m.amountUsd))}</b>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function TopBalances({ report, entity, onAll }: { report: AccountingReport; entity: Entity; onAll: () => void }) {
  const rows = report.balances[entity];
  const total = rows.reduce((s, b) => s + b.balanceUsd, 0);
  return (
    <div className="rounded-[20px] border border-[#E4E6EF] bg-white px-[18px] py-4">
      <div className="flex items-center justify-between gap-2"><h2 className="text-[17px] font-extrabold">Clients avec solde</h2><b className="font-mono text-sm text-[#B42318]">{usd(total)}</b></div>
      <ul className="mt-2">
        {rows.slice(0, 6).map((b) => (
          <li key={b.code} className="flex items-center justify-between gap-3 border-b border-[#F0F1F6] py-2 text-sm last:border-0">
            <div className="min-w-0"><p className="font-mono text-xs font-bold">{b.code}</p><p className="truncate text-xs text-[#6A7086]">{b.name} · {b.invoices} facture{b.invoices > 1 ? "s" : ""}</p></div>
            <b className="font-mono">{fmt(b.balanceUsd)}</b>
          </li>
        ))}
        {rows.length === 0 && <li className="py-4 text-center text-sm text-[#6A7086]">Aucun solde.</li>}
      </ul>
      {rows.length > 6 && <button type="button" onClick={onAll} className="mt-2 text-sm font-bold text-[#3B4BDB]">Voir les {rows.length} clients →</button>}
    </div>
  );
}

function ExpenseDialog({ report, onClose, onSaved }: { report: AccountingReport | null; onClose: () => void; onSaved: () => void }) {
  const [conduceId, setConduceId] = useState<string>(report?.conduces[0]?.id ?? "");
  const [q, setQ] = useState("");
  const list = (report?.conduces ?? []).filter((c) => !q || c.number.toLowerCase().includes(q.toLowerCase())).slice(0, 80);
  const current = report?.conduces.find((c) => c.id === conduceId);
  return (
    <div className="fixed inset-0 z-[120] flex items-end justify-center bg-[#0E1222]/50 p-0 sm:items-center sm:p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Nouvelle dépense" onClick={(e) => e.stopPropagation()}
        className="max-h-[92dvh] w-full overflow-y-auto rounded-t-3xl bg-white sm:max-w-xl sm:rounded-3xl">
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[#E6E8F0] bg-white px-5 py-4">
          <div><h2 className="text-lg font-extrabold">Nouvelle dépense</h2><p className="text-xs text-[#6A7086]">Sur un dossier de Conduce ou en frais généraux</p></div>
          <button type="button" aria-label="Fermer" onClick={onClose} className="grid h-10 w-10 place-items-center rounded-xl hover:bg-[#F5F6FA]"><X size={18} /></button>
        </div>
        <div className="space-y-4 p-5">
          <div>
            <span className="text-xs font-semibold text-slate-500">Dossier</span>
            <div className="mt-1 flex gap-2">
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="N° de Conduce…" className="w-36 rounded-xl border border-slate-200 px-3 py-2.5 font-mono text-sm focus:border-orange-400 focus:outline-none" />
              <select value={conduceId} onChange={(e) => setConduceId(e.target.value)} className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm focus:border-orange-400 focus:outline-none">
                <option value="">Frais généraux (sans Conduce)</option>
                {list.map((c) => <option key={c.id} value={c.id}>{c.number} · {dayFr(c.date)} · {c.colis} colis · {fmt(c.livres, 1)} lb</option>)}
              </select>
            </div>
            {current && <p className="mt-1.5 text-xs text-[#6A7086]">Répartie sur {current.colis} colis ({fmt(current.livres, 1)} lb){current.depensesUsd > 0 ? ` · déjà ${usd(current.depensesUsd)} saisis` : ""}.</p>}
          </div>
          <ExpenseForm key={conduceId || "general"} conduceId={conduceId || null} allowGeneral onSaved={onSaved} />
        </div>
      </div>
    </div>
  );
}
