"use client";

import PageHeader from "@/components/PageHeader";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, CalendarDays, ChevronDown, CheckCircle2, CircleDollarSign, Download, FileText, History, RefreshCw, UsersRound, WalletCards } from "@/components/icons";
import Loader, { Spinner } from "@/components/Loader";
import ClientPaymentForm, { PaymentModal, type ClientPaymentSubmit } from "@/components/ClientPaymentForm";
import { invoiceStatusLines } from "@/lib/payment-allocation";
import { notify, useNoticeToast } from "@/lib/notify";
import { supabase } from "@/lib/supabase";
import { ergensMatcher } from "@/lib/invoice-brand";
import { hasSignificantInvoiceBalance, invoiceRemainingAmounts, paymentStatusFromAmounts } from "@/lib/invoice-payable";
import { sendWithDuplicateGuard } from "@/lib/duplicate-payment";
import ReportResetPanel from "@/components/ReportResetPanel";
import { periodLabel, resetStandaReport, type ReportReset, type ResetTotals } from "@/lib/report-reset";

type InvoiceRow = {
  id: string; invoice_number: string; customer_code: string; grand_total: number; total_usd: number; total_htg: number;
  exchange_rate_used: number; order_deposit: number; balance_due: number; has_pdf: boolean;
  payment_status: string; payment_paid_usd: number; payment_paid_htg: number; created_at: string;
};
type PaymentRow = {
  id: string; invoice_id: string; amount: number; currency: "USD" | "HTG"; amount_usd: number; amount_htg: number;
  applied_usd: number; applied_htg: number; overpayment_amount: number; payment_method: string;
  payment_reference: string; received_by_name: string; received_by_staff_id: string | null; recorded_by_role: string; created_at: string;
  settled_at?: string | null; settled_by?: string;
};
type ClientRow = { customer_code: string; fullname: string; surname: string; ville_id: string | null };
type CityRow = { id: string; name: string; active: boolean };
type AgentRow = { id: string; pickup_ville_id: string | null };
type ReportData = { invoices: InvoiceRow[]; payments: PaymentRow[]; clients: ClientRow[]; villes: CityRow[]; agents: AgentRow[]; settlement_ready: boolean; resets?: ReportReset[];
  periods?: Record<"standa" | "ergens", { start: string | null; totals: ResetTotals }> | null };
type BalanceRow = { customerCode: string; customerName: string; invoiceCount: number; usd: number; htg: number; latestAt: string; oldestInvoiceId: string; oldestInvoiceNumber: string; oldestAt: string };

const money = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100;
const usd = (value: unknown) => `$${money(value).toFixed(2)}`;
const htg = (value: unknown) => `${new Intl.NumberFormat("fr-HT", { maximumFractionDigits: 2 }).format(money(value))} HTG`;
const dateText = (value: string) => value ? new Date(value).toLocaleDateString("fr-CA", { day: "numeric", month: "short", year: "numeric" }) : "·";
const dateInput = (value: Date) => value.toISOString().slice(0, 10);
const PAYMENT_METHODS = ["Espèces", "MonCash", "NatCash", "Zelle", "Virement bancaire"];
const ROLE_LABEL: Record<string, string> = { admin: "Administration", employe: "Employé", agent_retrait: "Agence", agent_reception: "Réception" };
const roleLabel = (role: string | null | undefined) => ROLE_LABEL[role ?? ""] ?? "Non précisé";
/** Argent réellement reçu, dans la devise donnée par le client. */
const cashOf = (rows: Array<{ currency: string; amount: number }>) => rows.reduce((total, row) => ({
  usd: total.usd + (row.currency === "USD" ? money(row.amount) : 0),
  htg: total.htg + (row.currency === "HTG" ? money(row.amount) : 0)
}), { usd: 0, htg: 0 });
const cashText = (cash: { usd: number; htg: number }) => [cash.usd ? `${usd(cash.usd)} reçus en dollars` : "", cash.htg ? `${htg(cash.htg)} reçus en gourdes` : ""].filter(Boolean).join(" · ") || "Aucun encaissement";

function csvCell(value: unknown) {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

/** Rapport financier central : encaissements, soldes et reçus vérifiables. */
export default function RapportsFinanciersPage() {
  const [data, setData] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("");
  const [villeId, setVilleId] = useState("");
  // Deux budgets séparés : STANDA, et Ergens (Dokasav, Blic, clients Dokasav).
  const [business, setBusiness] = useState<"standa" | "ergens">("standa");
  const [ergensCodes, setErgensCodes] = useState("");
  const [from, setFrom] = useState(() => dateInput(new Date(new Date().getFullYear(), new Date().getMonth(), 1)));
  const [to, setTo] = useState(() => dateInput(new Date()));
  const [paymentCustomer, setPaymentCustomer] = useState<string | null>(null);
  // Une seule section de détail ouverte à la fois ; toutes fermées au départ.
  const [openSection, setOpenSection] = useState<string | null>(null);
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [showSettled, setShowSettled] = useState(false);
  // Après une remise à zéro, le rapport ne montre que la période en cours, sauf sur demande.
  const [beforeReset, setBeforeReset] = useState(false);
  const [settleConfirm, setSettleConfirm] = useState(false);
  const [settleBusy, setSettleBusy] = useState(false);
  const [settleNotice, setSettleNotice] = useState<{ type: "ok" | "error"; text: string } | null>(null);
  useNoticeToast(notice, setNotice);
  useNoticeToast(settleNotice, setSettleNotice);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const session = await supabase.auth.getSession();
      const token = session.data.session?.access_token ?? "";
      const response = await fetch("/api/admin-financial-report", { cache: "no-store", headers: { Authorization: `Bearer ${token}` } });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.reason || "Chargement impossible.");
      setData(result as ReportData);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Rapport financier indisponible.");
      setData(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    supabase.from("app_settings").select("value").eq("key", "mcpack_ergens_codes").maybeSingle()
      .then(({ data: row }: { data: { value?: string } | null }) => setErgensCodes(row?.value ?? ""));
  }, []);

  const customerByCode = useMemo(() => new Map((data?.clients ?? []).map((client) => [client.customer_code, client])), [data?.clients]);
  const invoiceById = useMemo(() => new Map((data?.invoices ?? []).map((invoice) => [invoice.id, invoice])), [data?.invoices]);
  const cityById = useMemo(() => new Map((data?.villes ?? []).map((city) => [city.id, city.name])), [data?.villes]);
  const isErgens = useMemo(() => ergensMatcher(ergensCodes), [ergensCodes]);
  // Filtre central : ville choisie ET budget choisi (STANDA ou Ergens).
  const customerMatchesCity = useCallback((customerCode: string) => {
    const client = customerByCode.get(customerCode);
    const ergens = isErgens(customerCode, client ? [client.fullname, client.surname].filter(Boolean).join(" ") : "");
    if (ergens !== (business === "ergens")) return false;
    return !villeId || client?.ville_id === villeId;
  }, [business, customerByCode, isErgens, villeId]);

  // Remises à zéro du budget affiché, la plus récente en premier.
  const resets = useMemo(() => (data?.resets ?? []).filter((row) => row.scope === business)
    .sort((left, right) => Date.parse(right.reset_at) - Date.parse(left.reset_at)), [business, data?.resets]);
  const cutoff = resets[0]?.reset_at ?? null;
  const cutoffMs = cutoff ? Date.parse(cutoff) : 0;
  const inPeriod = useCallback((createdAt: string) => !cutoffMs || beforeReset || Date.parse(createdAt) >= cutoffMs, [beforeReset, cutoffMs]);

  // Un paiement clôturé sort du rapport (il n'est jamais supprimé) : on le montre seulement sur demande.
  const payments = useMemo(() => (data?.payments ?? []).filter((payment) => {
    if (payment.settled_at && !showSettled) return false;
    if (!inPeriod(payment.created_at)) return false;
    const invoice = invoiceById.get(payment.invoice_id);
    if (!invoice || !customerMatchesCity(invoice.customer_code)) return false;
    const day = String(payment.created_at ?? "").slice(0, 10);
    return (!from || day >= from) && (!to || day <= to);
  }), [customerMatchesCity, data?.payments, from, inPeriod, invoiceById, showSettled, to]);

  // Paiements encaissés par les points de retrait de la ville choisie et pas encore clôturés,
  // quelle que soit la période affichée : c'est la caisse que les agents remettent.
  const cityName = cityById.get(villeId) ?? "";
  const settleCandidates = useMemo(() => {
    if (!villeId) return [];
    const agentCity = new Map((data?.agents ?? []).map((agent) => [agent.id, agent.pickup_ville_id]));
    return (data?.payments ?? []).filter((payment) => {
      if (payment.recorded_by_role !== "agent_retrait" || payment.settled_at) return false;
      const invoice = invoiceById.get(payment.invoice_id);
      const inCity = invoice ? customerByCode.get(invoice.customer_code)?.ville_id === villeId : false;
      return inCity || agentCity.get(payment.received_by_staff_id ?? "") === villeId;
    });
  }, [customerByCode, data?.agents, data?.payments, invoiceById, villeId]);
  const settleTotals = useMemo(() => settleCandidates.reduce((total, payment) => ({
    usd: total.usd + (payment.currency === "USD" ? money(payment.amount) : 0),
    htg: total.htg + (payment.currency === "HTG" ? money(payment.amount) : 0)
  }), { usd: 0, htg: 0 }), [settleCandidates]);

  const zoneInvoices = useMemo(() => (data?.invoices ?? []).filter((invoice) => customerMatchesCity(invoice.customer_code)), [customerMatchesCity, data?.invoices]);
  const receivedUsd = useMemo(() => payments.reduce((total, payment) => total + money(payment.amount_usd), 0), [payments]);
  const cash = useMemo(() => cashOf(payments), [payments]);
  // Factures émises dans la période et entièrement réglées.
  const periodInvoices = useMemo(() => zoneInvoices.filter((invoice) => {
    const day = String(invoice.created_at ?? "").slice(0, 10);
    return invoice.has_pdf && inPeriod(invoice.created_at) && (!from || day >= from) && (!to || day <= to);
  }), [from, inPeriod, to, zoneInvoices]);
  // Totaux de la période en cours : calculés par le serveur (toutes les lignes, mêmes
  // règles que l'enregistrement), donc identiques à ce qui sera gardé dans l'historique.
  const period = data?.periods?.[business] ?? null;
  const paidInvoices = useMemo(() => periodInvoices.filter((invoice) => paymentStatusFromAmounts(invoice) === "Payé").length, [periodInvoices]);

  const balances = useMemo(() => {
    const rows = new Map<string, BalanceRow>();
    for (const invoice of zoneInvoices) {
      if (!invoice.has_pdf) continue;
      const remaining = invoiceRemainingAmounts(invoice);
      if (!hasSignificantInvoiceBalance(invoice)) continue;
      const customer = customerByCode.get(invoice.customer_code);
      const current = rows.get(invoice.customer_code);
      const isOlder = !current || String(invoice.created_at ?? "") < String(current.oldestAt ?? "");
      rows.set(invoice.customer_code, {
        customerCode: invoice.customer_code,
        customerName: current?.customerName || [customer?.fullname, customer?.surname].filter(Boolean).join(" "),
        invoiceCount: (current?.invoiceCount ?? 0) + 1,
        usd: money((current?.usd ?? 0) + remaining.remainingUsd),
        htg: money((current?.htg ?? 0) + remaining.remainingHtg),
        latestAt: String(invoice.created_at ?? "") > String(current?.latestAt ?? "") ? invoice.created_at : current?.latestAt ?? invoice.created_at,
        oldestInvoiceId: isOlder ? invoice.id : current!.oldestInvoiceId,
        oldestInvoiceNumber: isOlder ? invoice.invoice_number : current!.oldestInvoiceNumber,
        oldestAt: isOlder ? invoice.created_at : current!.oldestAt
      });
    }
    return Array.from(rows.values()).sort((left, right) => right.usd - left.usd || right.htg - left.htg || left.customerCode.localeCompare(right.customerCode));
  }, [customerByCode, zoneInvoices]);

  const totalBalanceUsd = useMemo(() => balances.reduce((total, row) => total + row.usd, 0), [balances]);
  const totalBalanceHtg = useMemo(() => balances.reduce((total, row) => total + row.htg, 0), [balances]);
  const byMethod = useMemo(() => PAYMENT_METHODS.map((method) => {
    const rows = payments.filter((payment) => payment.payment_method === method);
    return { method, count: rows.length, usd: rows.reduce((total, row) => total + money(row.amount_usd), 0), cash: cashOf(rows) };
  }).filter((row) => row.count), [payments]);
  const byCollector = useMemo(() => {
    const rows = new Map<string, { name: string; source: string; count: number; usd: number; cash: { usd: number; htg: number } }>();
    for (const payment of payments) {
      const name = payment.received_by_name || "Non précisé";
      const key = `${name}::${payment.recorded_by_role || ""}`;
      const current = rows.get(key) ?? { name, source: roleLabel(payment.recorded_by_role), count: 0, usd: 0, cash: { usd: 0, htg: 0 } };
      current.count += 1; current.usd = money(current.usd + money(payment.amount_usd));
      current.cash = { usd: money(current.cash.usd + (payment.currency === "USD" ? money(payment.amount) : 0)), htg: money(current.cash.htg + (payment.currency === "HTG" ? money(payment.amount) : 0)) };
      rows.set(key, current);
    }
    return Array.from(rows.values()).sort((left, right) => right.usd - left.usd || left.name.localeCompare(right.name));
  }, [payments]);

  const customerHistory = useMemo(() => {
    const rows = new Map<string, { code: string; name: string; city: string; invoiceCount: number; paidUsd: number; paidHtg: number; balanceUsd: number; balanceHtg: number; lastInvoiceAt: string; lastPaymentAt: string }>();
    for (const customer of data?.clients ?? []) {
      // Un profil en attente d'activation n'a pas encore de code client
      // (customer_code = null, cf. /api/register-client) — rien à montrer
      // ici tant qu'il n'a ni facture ni paiement, et code null ferait
      // planter le tri plus bas (.localeCompare sur null).
      if (!customer.customer_code) continue;
      if (!customerMatchesCity(customer.customer_code)) continue;
      rows.set(customer.customer_code, {
        code: customer.customer_code,
        name: [customer.fullname, customer.surname].filter(Boolean).join(" "),
        city: cityById.get(customer.ville_id ?? "") ?? "",
        invoiceCount: 0, paidUsd: 0, paidHtg: 0, balanceUsd: 0, balanceHtg: 0, lastInvoiceAt: "", lastPaymentAt: ""
      });
    }
    for (const invoice of zoneInvoices) {
      if (!invoice.has_pdf) continue;
      const current = rows.get(invoice.customer_code) ?? { code: invoice.customer_code, name: "", city: "", invoiceCount: 0, paidUsd: 0, paidHtg: 0, balanceUsd: 0, balanceHtg: 0, lastInvoiceAt: "", lastPaymentAt: "" };
      current.invoiceCount += 1;
      // Facture pas encore entièrement réglée : le solde qui reste doit
      // rester visible ici, sinon ce tableau donne l'impression à tort
      // qu'un acompte partiel a clôturé la facture.
      const remaining = invoiceRemainingAmounts(invoice);
      current.balanceUsd = money(current.balanceUsd + remaining.remainingUsd);
      current.balanceHtg = money(current.balanceHtg + remaining.remainingHtg);
      if (String(invoice.created_at) > current.lastInvoiceAt) current.lastInvoiceAt = invoice.created_at;
      rows.set(invoice.customer_code, current);
    }
    for (const payment of data?.payments ?? []) {
      const invoice = invoiceById.get(payment.invoice_id);
      if (!invoice || !customerMatchesCity(invoice.customer_code)) continue;
      const current = rows.get(invoice.customer_code) ?? { code: invoice.customer_code, name: "", city: "", invoiceCount: 0, paidUsd: 0, paidHtg: 0, balanceUsd: 0, balanceHtg: 0, lastInvoiceAt: "", lastPaymentAt: "" };
      current.paidUsd = money(current.paidUsd + money(payment.amount_usd));
      current.paidHtg = money(current.paidHtg + money(payment.amount_htg));
      if (String(payment.created_at) > current.lastPaymentAt) current.lastPaymentAt = payment.created_at;
      rows.set(invoice.customer_code, current);
    }
    return Array.from(rows.values()).sort((left, right) => {
      const leftDate = left.lastPaymentAt || left.lastInvoiceAt;
      const rightDate = right.lastPaymentAt || right.lastInvoiceAt;
      return String(rightDate).localeCompare(String(leftDate)) || left.code.localeCompare(right.code);
    });
  }, [cityById, customerMatchesCity, data?.clients, data?.payments, invoiceById, zoneInvoices]);

  const recordBalancePayment = async (payload: ClientPaymentSubmit) => {
    setPaymentBusy(true);
    setPaymentError(null);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData.session?.access_token ?? "";
      const { response, result } = await sendWithDuplicateGuard((allowDuplicate) => fetch("/api/admin-invoice-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          token,
          invoice_ids: payload.invoiceIds,
          allow_duplicate: allowDuplicate,
          lines: payload.lines.map((line) => ({ amount: line.amount, currency: line.currency, payment_method: line.method, payment_reference: line.reference }))
        })
      }), "Réponse du serveur illisible. Actualisez avant de réessayer.");
      if (!response.ok || !result.ok) throw new Error(result.reason || "Paiement impossible.");
      const lines = (result.payments ?? []) as Array<{ invoice_number: string; payment_status: string }>;
      notify.success(`${payload.summary}\n${invoiceStatusLines(lines)}`, { title: `Paiement enregistré · ${paymentCustomer}` });
      setPaymentCustomer(null);
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : "Paiement impossible.", { title: "Paiement non enregistré" });
    } finally {
      setPaymentBusy(false);
    }
  };

  const resetReport = async () => {
    try {
      await resetStandaReport(business, period?.start ?? null);
      notify.success("La période fermée est gardée dans l’historique.", { title: "Rapport remis à zéro" });
      setBeforeReset(false);
      await load();
    } catch (error) {
      notify.error(error instanceof Error ? error.message : "Remise à zéro impossible.");
    }
  };

  const settleReport = async () => {
    if (!settleCandidates.length || settleBusy) return;
    setSettleBusy(true);
    setSettleNotice(null);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const response = await fetch("/api/admin-settle-report", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionData.session?.access_token ?? ""}` },
        body: JSON.stringify({ payment_ids: settleCandidates.map((payment) => payment.id), ville_name: cityName })
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.reason || "Clôture impossible.");
      setSettleConfirm(false);
      setSettleNotice({ type: "ok", text: `Caisse ${cityName} clôturée : ${result.settled} paiement(s), ${usd(result.total_usd)} et ${htg(result.total_htg)}.` });
      await load();
    } catch (error) {
      setSettleNotice({ type: "error", text: error instanceof Error ? error.message : "Clôture impossible." });
    } finally {
      setSettleBusy(false);
    }
  };

  const exportPayments = () => {
    const lines: Array<Array<string | number>> = [["Date", "Reçu", "Facture", "Client", "Ville", "Montant", "Devise", "USD comptabilisé", "HTG comptabilisé", "Moyen", "Référence", "Reçu par", "Source", "Clôturé le"]];
    for (const payment of payments) {
      const invoice = invoiceById.get(payment.invoice_id);
      const customer = invoice ? customerByCode.get(invoice.customer_code) : undefined;
      lines.push([String(payment.created_at).slice(0, 10), payment.id, invoice?.invoice_number ?? "", invoice?.customer_code ?? "", cityById.get(customer?.ville_id ?? "") ?? "", payment.amount, payment.currency, payment.amount_usd, payment.amount_htg, payment.payment_method, payment.payment_reference, payment.received_by_name, payment.recorded_by_role, payment.settled_at ? String(payment.settled_at).slice(0, 10) : ""]);
    }
    const blob = new Blob(["\ufeff" + lines.map((line) => line.map(csvCell).join(",")).join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = `STANDA-encaissements-${from || "debut"}-${to || "aujourd-hui"}.csv`; link.click();
    URL.revokeObjectURL(url);
  };

  return <div className="space-y-5 pb-10">
    <PageHeader title="Encaissements"><div className="flex gap-2"><button type="button" onClick={() => window.location.reload()} className="btn btn-ghost inline-flex items-center gap-2"><RefreshCw size={16} /> Actualiser</button><button type="button" disabled={!payments.length} onClick={exportPayments} className="btn btn-primary inline-flex items-center gap-2 disabled:opacity-50"><Download size={16} /> Exporter</button></div></PageHeader>
    <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Budget">{([["standa", "Budget STANDA"], ["ergens", "Ergens (Dokasav, Blic)"]] as const).map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={business === key} onClick={() => setBusiness(key)} className={`min-h-10 rounded-[10px] px-4 text-sm transition ${business === key ? "bg-navy font-semibold text-white" : "border border-[#d0d5dd] bg-white text-ink hover:border-navy"}`}>{label}</button>)}</div>
    <section className="card grid gap-3 p-4 md:grid-cols-4"><label><span className="text-xs font-bold uppercase tracking-wide text-slate-500">Ville</span><select className="input mt-1" value={villeId} onChange={(event) => setVilleId(event.target.value)}><option value="">Toutes les villes</option>{(data?.villes ?? []).filter((city) => city.active).map((city) => <option value={city.id} key={city.id}>{city.name}</option>)}</select></label><label><span className="text-xs font-bold uppercase tracking-wide text-slate-500">Du</span><input className="input mt-1" type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} /></label><label><span className="text-xs font-bold uppercase tracking-wide text-slate-500">Au</span><input className="input mt-1" type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} /></label><div className="flex flex-col justify-end gap-1.5 pb-1.5"><label className="flex items-center gap-2 text-sm font-semibold text-slate-600"><input type="checkbox" className="h-4 w-4" checked={showSettled} onChange={(event) => setShowSettled(event.target.checked)} />Inclure les paiements clôturés</label>{cutoff && <label className="flex items-center gap-2 text-sm font-semibold text-slate-600"><input type="checkbox" className="h-4 w-4" checked={beforeReset} onChange={(event) => setBeforeReset(event.target.checked)} />Inclure avant la remise à zéro</label>}</div></section>
    {loading ? <div className="card py-16"><Loader inline size={56} /></div> : <>
      {data && !data.settlement_ready && <p className="card border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">Clôture de caisse indisponible.</p>}
      {data?.settlement_ready && <SettlementPanel cityName={cityName} count={settleCandidates.length} totalUsd={settleTotals.usd} totalHtg={settleTotals.htg} confirming={settleConfirm} busy={settleBusy} onAsk={() => { setSettleNotice(null); setSettleConfirm(true); }} onCancel={() => setSettleConfirm(false)} onConfirm={() => void settleReport()} />}
      {period && <ReportResetPanel label={business === "standa" ? "Budget STANDA" : "Budget Ergens"} start={period.start} current={period.totals} history={resets} onReset={resetReport} />}
      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4"><Metric navy label="Encaissé · équivalent USD" value={usd(receivedUsd)} hint={cashText(cash)} /><Metric label="Paiements" value={payments.length} hint={cutoff && !beforeReset && (!from || from <= cutoff.slice(0, 10)) ? `Période ${periodLabel(cutoff)}` : undefined} /><Metric label="Factures soldées" value={`${paidInvoices} / ${periodInvoices.length}`} hint="Émises sur la période" /><Metric warn label="Créances clients" value={usd(totalBalanceUsd)} hint={`${htg(totalBalanceHtg)} · ${balances.length} compte${balances.length > 1 ? "s" : ""}`} /></section>
      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <ReportSection id="methods" openId={openSection} onOpen={setOpenSection} icon={<WalletCards size={20} />} tone="bg-blue-50 text-blue-700" title="Par moyen de paiement" summary={`${byMethod.length} moyen${byMethod.length > 1 ? "s" : ""} · ${usd(receivedUsd)}`}>
          <BreakdownRows rows={byMethod.map((row) => ({ label: row.method, sublabel: `${row.count} paiement${row.count > 1 ? "s" : ""}`, usd: row.usd, cash: row.cash }))} empty="Aucun encaissement dans cette période." />
        </ReportSection>
        <ReportSection id="collectors" openId={openSection} onOpen={setOpenSection} icon={<UsersRound size={20} />} tone="bg-indigo-50 text-indigo-700" title="Par encaisseur" summary={`${byCollector.length} personne${byCollector.length > 1 ? "s" : ""}`}>
          <BreakdownRows rows={byCollector.map((row) => ({ label: row.name, sublabel: `${row.source} · ${row.count} paiement${row.count > 1 ? "s" : ""}`, usd: row.usd, cash: row.cash }))} empty="Aucun encaissement dans cette période." />
        </ReportSection>
        <ReportSection id="payments" openId={openSection} onOpen={setOpenSection} icon={<FileText size={20} />} tone="bg-emerald-50 text-emerald-700" title="Paiements" summary={`${payments.length} paiement${payments.length > 1 ? "s" : ""}`}>
          <div className="max-h-[500px] overflow-auto"><table className="w-full min-w-[850px] text-sm"><thead><tr>{["Date", "Facture", "Client", "Montant", "Moyen", "Reçu par", "Reçu"].map((title) => <th className="th" key={title}>{title}</th>)}</tr></thead><tbody>{payments.length ? payments.map((payment, index) => { const invoice = invoiceById.get(payment.invoice_id); const customer = invoice ? customerByCode.get(invoice.customer_code) : undefined; return <tr className={index % 2 ? "bg-mist" : ""} key={payment.id}><td className="td whitespace-nowrap">{dateText(payment.created_at)}</td><td className="td font-bold text-navy">{invoice?.invoice_number ?? "·"}</td><td className="td"><b>{invoice?.customer_code ?? "·"}</b>{customer && <span className="mt-0.5 block text-xs text-slate-500">{[customer.fullname, customer.surname].filter(Boolean).join(" ") || "·"}</span>}</td><td className="td text-right font-bold">{payment.currency === "USD" ? usd(payment.amount) : htg(payment.amount)}</td><td className="td">{payment.payment_method || "Espèces"}{payment.payment_reference && <span className="mt-0.5 block text-xs text-slate-500">{payment.payment_reference}</span>}</td><td className="td">{payment.received_by_name || "·"}<span className="mt-0.5 block text-xs text-slate-500">{roleLabel(payment.recorded_by_role)}</span>{payment.settled_at && <span className="mt-1 inline-block rounded-md bg-emerald-100 px-1.5 py-0.5 text-[11px] font-bold text-emerald-800">Clôturé le {dateText(payment.settled_at)}</span>}</td><td className="td"><Link className="inline-flex items-center gap-1 text-xs font-bold text-navy underline" href={`/rapports-financiers/recu/${payment.id}`}><FileText size={14} /> Reçu</Link></td></tr>; }) : <tr><td colSpan={7} className="py-10 text-center text-slate-400">Aucun paiement dans cette période.</td></tr>}</tbody></table></div>
        </ReportSection>
        <ReportSection id="balances" openId={openSection} onOpen={setOpenSection} icon={<CalendarDays size={20} />} tone="bg-amber-50 text-amber-700" title="Créances clients" summary={`${balances.length} client${balances.length > 1 ? "s" : ""} · ${usd(totalBalanceUsd)}`}>
          <div className="max-h-[430px] overflow-auto"><table className="w-full min-w-[760px] text-sm"><thead><tr>{["Client", "Ville", "Factures", "Solde USD", "Solde HTG", "Dernière facture", "Action"].map((title) => <th className="th" key={title}>{title}</th>)}</tr></thead><tbody>{balances.length ? balances.map((row, index) => { const customer = customerByCode.get(row.customerCode); return <tr key={row.customerCode} className={index % 2 ? "bg-mist" : ""}><td className="td"><b className="text-navy">{row.customerCode}</b>{row.customerName && <span className="mt-0.5 block text-xs text-slate-500">{row.customerName}</span>}</td><td className="td">{cityById.get(customer?.ville_id ?? "") ?? "·"}</td><td className="td">{row.invoiceCount}<span className="mt-0.5 block text-[11px] text-slate-500">À partir de {row.oldestInvoiceNumber}</span></td><td className="td text-right font-bold text-amber-800">{usd(row.usd)}</td><td className="td text-right font-bold text-amber-800">{htg(row.htg)}</td><td className="td whitespace-nowrap">{dateText(row.latestAt)}</td><td className="td"><button type="button" onClick={() => { setPaymentCustomer(row.customerCode); setPaymentError(null); }} className="inline-flex min-h-9 items-center gap-1.5 whitespace-nowrap rounded-lg bg-navy px-3 text-xs font-bold text-white hover:bg-navy-light"><CircleDollarSign size={14} /> Encaisser</button></td></tr>; }) : <tr><td colSpan={7} className="py-10 text-center text-slate-400">Aucun solde à recevoir pour cette sélection.</td></tr>}</tbody></table></div>
        </ReportSection>
        <ReportSection id="history" openId={openSection} onOpen={setOpenSection} icon={<History size={20} />} tone="bg-slate-100 text-slate-700" title="Historique des clients" summary={`${customerHistory.length} client${customerHistory.length > 1 ? "s" : ""}`}>
          <div className="max-h-[430px] overflow-auto"><table className="w-full min-w-[920px] text-sm"><thead><tr>{["Client", "Ville", "Factures", "Total payé (équiv. USD)", "Solde restant", "Dernière activité"].map((title) => <th className="th" key={title}>{title}</th>)}</tr></thead><tbody>{customerHistory.length ? customerHistory.map((row, index) => { const owes = row.balanceUsd > 0.009 || row.balanceHtg > 0.009; return <tr key={row.code} className={index % 2 ? "bg-mist" : ""}><td className="td"><b className="text-navy">{row.code}</b>{row.name && <span className="mt-0.5 block text-xs text-slate-500">{row.name}</span>}</td><td className="td">{row.city || "·"}</td><td className="td">{row.invoiceCount}</td><td className="td text-right font-semibold">{usd(row.paidUsd)}</td><td className="td text-right">{owes ? <span className="font-bold text-amber-800">{usd(row.balanceUsd)} <span className="block text-[11px] font-semibold">{htg(row.balanceHtg)}</span></span> : <span className="badge bg-emerald-100 text-emerald-700">Soldé</span>}</td><td className="td whitespace-nowrap">{dateText(row.lastPaymentAt || row.lastInvoiceAt)}</td></tr>; }) : <tr><td colSpan={6} className="py-10 text-center text-slate-400">Aucun historique pour cette sélection.</td></tr>}</tbody></table></div>
        </ReportSection>
      </section>
      {paymentCustomer && <PaymentModal onClose={() => { if (!paymentBusy) { setPaymentCustomer(null); setPaymentError(null); } }}>
        <ClientPaymentForm title="Règlement direct par l'administration" customerCode={paymentCustomer}
          customerName={[customerByCode.get(paymentCustomer)?.fullname, customerByCode.get(paymentCustomer)?.surname].filter(Boolean).join(" ")}
          invoices={(data?.invoices ?? []).filter((invoice) => invoice.customer_code === paymentCustomer && invoice.has_pdf && hasSignificantInvoiceBalance(invoice))}
          busy={paymentBusy} error={paymentError} onSubmit={(payload) => void recordBalancePayment(payload)}
          onClose={() => { setPaymentCustomer(null); setPaymentError(null); }} />
      </PaymentModal>}
    </>}
  </div>;
}

/** Bouton « Clôturer le rapport » : à utiliser quand les agents ont remis l'argent des clients. */
function SettlementPanel({ cityName, count, totalUsd, totalHtg, confirming, busy, onAsk, onCancel, onConfirm }: {
  cityName: string; count: number; totalUsd: number; totalHtg: number; confirming: boolean; busy: boolean;
  onAsk: () => void; onCancel: () => void; onConfirm: () => void;
}) {
  if (!cityName) return null;
  return <section className="card p-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <h2 className="h-sec">Clôture de caisse · {cityName}</h2>
      <div className="text-right"><p className="text-[13px] text-[#667085]">Caisse non clôturée</p><p className="text-lg font-semibold text-ink">{usd(totalUsd)} · {htg(totalHtg)}</p><p className="text-xs text-slate-500">{count} paiement{count > 1 ? "s" : ""}</p></div>
    </div>
    {confirming ? <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3"><p className="text-sm font-bold text-amber-900">Confirmer la clôture de {count} paiement{count > 1 ? "s" : ""} · {usd(totalUsd)} et {htg(totalHtg)} · pour {cityName} ? Ils sortiront du rapport de l’agence.</p><div className="mt-3 flex flex-wrap gap-2"><button type="button" disabled={busy} onClick={onConfirm} className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-emerald-600 px-4 text-sm font-bold text-white disabled:opacity-60">{busy ? <Spinner size={16} /> : <CheckCircle2 size={17} />}{busy ? "Clôture…" : "Clôturer la caisse"}</button><button type="button" disabled={busy} onClick={onCancel} className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 text-sm font-bold text-slate-700">Annuler</button></div></div>
      : <button type="button" disabled={!count} onClick={onAsk} className="btn mt-3">Clôturer la caisse</button>}
  </section>;
}

function Metric({ label, value, hint, navy, warn }: { label: string; value: string | number; hint?: string; navy?: boolean; warn?: boolean }) {
  const box = navy ? "!border-navy bg-navy text-white" : warn ? "!border-[#f6d5cc] bg-[#fff7f5] text-[#9a3412]" : "";
  const sub = navy ? "text-[#b9c8e6]" : warn ? "text-[#9a3412]" : "text-[#475467]";
  return <article className={`card p-[18px] ${box}`}><p className={`text-sm ${sub}`}>{label}</p><p className="mt-2 text-[28px] font-semibold leading-tight">{value}</p>{hint && <p className={`mt-1 text-[13px] ${sub}`}>{hint}</p>}</article>;
}

/**
 * Section repliée : un bouton. Ouverte, elle prend toute la largeur ; un clic
 * ailleurs sur la page, la touche Échap ou « Retour » la referme. Un clic
 * dans une fenêtre (paiement, message plein écran) ne la ferme pas.
 */
function ReportSection({ id, openId, onOpen, icon, tone, title, summary, note, children }: {
  id: string; openId: string | null; onOpen: (id: string | null) => void;
  icon: React.ReactNode; tone: string; title: string; summary: string; note?: string; children: React.ReactNode;
}) {
  const open = openId === id;
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || ref.current?.contains(target) || target.closest('[aria-modal="true"]')) return;
      onOpen(null);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !document.querySelector('[aria-modal="true"]')) onOpen(null); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onPointer); document.removeEventListener("keydown", onKey); };
  }, [open, onOpen]);
  useEffect(() => { if (open) ref.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }); }, [open]);

  if (!open) return <button type="button" aria-expanded={false} onClick={() => onOpen(id)} className="card group flex min-h-[88px] items-center gap-3 p-4 text-left transition hover:-translate-y-0.5 hover:shadow-lift">
    <span className="min-w-0 flex-1"><span className="block font-semibold text-ink">{title}</span><span className="mt-1 block truncate text-[13px] text-[#667085]">{summary}</span></span>
    <ChevronDown size={18} className="shrink-0 text-slate-400 transition group-hover:text-navy" />
  </button>;

  return <section ref={ref} className="card overflow-hidden ring-2 ring-navy/15 sm:col-span-2 xl:col-span-3">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line p-4">
      <button type="button" aria-expanded onClick={() => onOpen(null)} className="flex min-w-0 items-center gap-3 text-left">
        <span className="min-w-0"><span className="h-sec block">{title}</span><span className="mt-0.5 block text-[13px] text-[#667085]">{summary}</span></span>
      </button>
      <button type="button" onClick={() => onOpen(null)} className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-line bg-white px-3 text-sm font-bold text-navy hover:bg-mist"><ArrowLeft size={16} /> Retour</button>
    </div>
    {children}
    <div className="flex justify-end border-t border-line bg-mist/60 p-3"><button type="button" onClick={() => onOpen(null)} className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-navy px-4 text-sm font-bold text-white hover:bg-navy-light"><ArrowLeft size={16} /> Retour</button></div>
  </section>;
}

function BreakdownRows({ rows, empty }: { rows: Array<{ label: string; sublabel: string; usd: number; cash: { usd: number; htg: number } }>; empty: string }) {
  const max = Math.max(1, ...rows.map((row) => row.usd));
  return <div className="divide-y divide-[#f2f4f7]">{rows.length ? rows.map((row, index) => <div className="p-4" key={row.label}><div className="flex items-start justify-between gap-3"><div className="min-w-0"><p className="font-semibold text-ink">{row.label}</p><p className="mt-0.5 text-[13px] text-[#667085]">{row.sublabel}</p></div><div className="text-right"><p className="font-semibold text-ink">{usd(row.usd)}</p><p className="text-[13px] text-[#667085]">{cashText(row.cash)}</p></div></div><div className="mt-2.5 h-2 overflow-hidden rounded-full bg-[#eef0f4]"><div className="dash-grow h-full rounded-full bg-navy" style={{ width: `${(row.usd / max) * 100}%`, animationDelay: `${0.1 + index * 0.06}s` }} /></div></div>) : <p className="p-6 text-center text-sm text-slate-400">{empty}</p>}</div>;
}
