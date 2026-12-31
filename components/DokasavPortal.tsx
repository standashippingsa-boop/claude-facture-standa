"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle, ArrowLeft, BarChart3, Check, ChevronDown, ChevronRight, Copy, Filter, Truck, FileText, Home, KeyRound, LogOut, Mail, MapPin, Package, Pencil, Plus, Printer, ReceiptText, RefreshCw, Search, Settings, UserPlus, Users, Wallet, X
} from "@/components/icons";
import { WhatsAppIcon } from "@/components/site/BrandIcons";
import { RemiseTicketOverlay } from "@/components/RemiseTicketPage";
import { Spinner } from "@/components/Loader";
import { supabase } from "@/lib/supabase";
import { notify } from "@/lib/notify";
import { openSecureDocument } from "@/lib/secure-document";
import { PAYMENT_METHODS, currenciesForMethod } from "@/lib/payment-allocation";
import { DUPLICATE_CANCELLED_REASON, DUPLICATE_CANCELLED_REMISE, sendWithDuplicateGuard } from "@/lib/duplicate-payment";
import { DEFAULT_DOKASAV_ADVICE, DOKASAV_LOGO_LIGHT, type DokasavBrand } from "@/lib/invoice-brand";
import { parsePaymentAmount } from "@/lib/invoice-payable";
import { cn } from "@/lib/cn";
import { MANUAL_SPECIAL_PACKAGE_KINDS } from "@/lib/special-package";
import { CARRIERS, CLAIM_STATUSES, carrierName, type Claim, type ClaimStatus } from "@/lib/claims";

/**
 * ESPACE PARTENAIRE DOKASAV — modèle « Comptoir » : l'accueil ouvre sur le
 * travail du jour (remettre, encaisser, nouveau client). Tout passe par
 * /api/dokasav-portal, qui refuse tout client hors de la liste Dokasav.
 */
type Ville = { id: string; name: string; pickup: string; active: boolean };
type ClientRow = {
  customer_code: string; fullname: string; surname: string; missing?: boolean;
  whatsapp?: string; phone?: string; email?: string; ville_id?: string; ville_name?: string;
  account_type?: string; vip_price_per_lb?: number | null; pickup_location?: string; created_at?: string | null;
  transit: number; ready: number; unpriced?: number; pending_invoice?: number; invoiced: number; ready_usd: number; balance_usd: number; balance_htg: number;
};
type RecentPayment = { id: string; customer_code: string; name: string; invoice_number: string; amount: number; currency: string; method: string; created_at: string };
type Parcel = {
  id: string; tracking: string; content: string; weight: number; quantity: number; status: string; archived: boolean;
  price_usd: number; tax_usd: number; price_htg?: number; tax_htg?: number; invoice_id: string | null; invoice_number: string; invoiceable: boolean;
  special?: boolean; special_kind?: string; special_pending: boolean; created_at: string; delivered_at: string | null;
};
type InvoiceRow = {
  id: string; invoice_number: string; package_count: number; total_usd: number; total_htg: number; has_pdf: boolean;
  created_at: string; payment_status: string; remaining_usd: number; remaining_htg: number; paid?: boolean;
};
type PaymentRow = { id: string; invoice_number: string; amount: number; currency: string; method: string; reference: string; received_by: string; created_at: string; cancellable?: boolean };
type Undo = { kind: "invoice"; row: InvoiceRow } | { kind: "payment"; row: PaymentRow };
type Detail = { client: ClientRow & { id?: string }; packages: Parcel[]; invoices: InvoiceRow[]; payments: PaymentRow[] };
type Line = { amount: string; currency: "USD" | "HTG"; payment_method: string; payment_reference: string };
type View = "home" | "remettre" | "encaisser" | "clients" | "manifestes" | "reclamations" | "rapports" | "reglages";
type Account = { id: string; username: string; name: string; phone: string; owner: boolean; me: boolean; blocked: boolean | null };
type SettingsData = { brand: DokasavBrand; notify_enabled: boolean; can_manage: boolean; accounts: Account[]; rates: { own: number | null; standa: number; rate: number }; villes: Ville[] };
type Bucket = { key: string; usd: number; htg: number; total_usd: number; count: number; delivered: number };
type PeriodTotals = { payments: number; cash_usd: number; cash_htg: number; received_usd: number; delivered: number; balance_usd?: number };
type ReportReset = { id: string; period_start: string | null; reset_at: string; reset_by: string; totals: Partial<PeriodTotals> };
type Report = { today: string; start_label?: string; balance_usd?: number; period?: PeriodTotals & { start: string | null }; resets?: ReportReset[]; can_reset?: boolean; days: Bucket[]; months: Bucket[]; history: Array<{ id: string; created_at: string; action: string; details: string; ref: string; customer_code: string; by: string }> };

const usd = (n: number) => "$" + (Number(n) || 0).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const htg = (n: number) => (Number(n) || 0).toLocaleString("fr-FR", { maximumFractionDigits: 0 }) + " HTG";
const amountIn = (n: number, currency: string) => currency === "USD" ? usd(n) : htg(n);
const day = (iso?: string | null) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : new Intl.DateTimeFormat("fr-FR", { timeZone: "America/Port-au-Prince", day: "2-digit", month: "short", year: "numeric" }).format(d);
};
const when = (iso?: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const ymd = (x: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Port-au-Prince" }).format(x);
  const today = ymd(new Date()) === ymd(d);
  return today ? "Aujourd’hui " + new Intl.DateTimeFormat("fr-FR", { timeZone: "America/Port-au-Prince", hour: "2-digit", minute: "2-digit" }).format(d) : day(iso);
};
const fullName = (c: { fullname?: string; surname?: string }) => [c.fullname, c.surname].filter(Boolean).join(" ").trim();
const atCounterCount = (c: ClientRow) => c.ready + c.invoiced;
/** Ce que le client doit pour remettre tous ses colis : solde des factures + colis pas encore facturés. */
const dueOf = (c: ClientRow) => c.balance_usd + c.ready_usd;
/** Montant saisi : vide → 0 ; illisible → null (bloque l'envoi). Accepte « 5 000 » et « 8 146,23 ». */
const readAmount = (raw: string): number | null => raw.trim() ? parsePaymentAmount(raw) : 0;
const MAX_PAY_INVOICES = 50;
const MAX_DELIVER_PARCELS = 100;
/** Lien WhatsApp : 8 chiffres haïtiens → +509 ; sinon le numéro tel quel (avec indicatif). */
function whatsappLink(raw: string, message: string) {
  let digits = raw.replace(/\D/g, "").replace(/^00/, "");
  if (digits.length === 8) digits = "509" + digits;
  return digits.length >= 8 ? `https://wa.me/${digits}?text=${encodeURIComponent(message)}` : "";
}
const lockedParcel = (p: Parcel) => Boolean(p.invoice_id) || p.status === "Livré" || p.status === "Facturé";

async function api<T>(method: "GET" | "POST", query = "", body?: unknown): Promise<T> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Session expirée : reconnectez-vous.");
  // Paiement identique déjà enregistré il y a peu : le serveur demande confirmation (lib/duplicate-payment.ts).
  const { result: json } = await sendWithDuplicateGuard((allowDuplicate) => fetch(`/api/dokasav-portal${query}`, {
    method, cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(allowDuplicate ? { ...(body as Record<string, unknown>), allow_duplicate: true } : body) : undefined,
  }), "Réponse du serveur illisible. Actualisez avant de réessayer.",
    (body as { action?: string } | undefined)?.action === "counter_deliver" ? DUPLICATE_CANCELLED_REMISE : DUPLICATE_CANCELLED_REASON);
  // `deleted` : l'ancienne facture est supprimée même si l'opération a échoué ensuite (modify_invoice).
  if (!json?.ok) throw Object.assign(new Error(json?.reason || "Opération impossible."), { deleted: json?.deleted === true });
  return json as T;
}

const STATUS_TONE: Record<string, string> = {
  "Disponible": "bg-emerald-100 text-emerald-800", "Facturé": "bg-amber-100 text-amber-900", "Livré": "bg-slate-200 text-slate-700",
};
const statusLabel = (status: string) => status === "Disponible" || status === "Facturé" ? "Au comptoir" : status;
const StatusTag = ({ status }: { status: string }) =>
  <span className={cn("inline-block rounded-[3px] px-2.5 py-0.5 text-[13px] font-bold", STATUS_TONE[status] ?? "bg-sky-100 text-sky-900")}>{statusLabel(status)}</span>;

export default function DokasavPortal() {
  const router = useRouter();
  const [me, setMe] = useState<{ name: string } | null>(null);
  const [villes, setVilles] = useState<Ville[]>([]);
  const [clients, setClients] = useState<ClientRow[]>([]);
  const [recent, setRecent] = useState<RecentPayment[]>([]);
  const [pendingClaims, setPendingClaims] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>("home");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<{ code: string; action?: "pay" | "deliver" } | null>(null);
  const [form, setForm] = useState<{ mode: "create" | "update"; client?: ClientRow } | null>(null);
  // Change après une modification de fiche : recharge le dossier ouvert.
  const [detailRev, setDetailRev] = useState(0);

  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const json = await api<{ me: { name: string }; villes: Ville[]; clients: ClientRow[]; recent_payments?: RecentPayment[]; pending_claims?: number }>("GET");
      if (mine !== seq.current) return; // une actualisation plus récente est en cours
      setMe(json.me); setVilles(json.villes); setClients(json.clients); setRecent(json.recent_payments ?? []); setPendingClaims(json.pending_claims ?? 0); setError(null);
    } catch (e) { if (mine === seq.current) setError((e as Error).message); }
    finally { if (mine === seq.current) setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const logout = async () => { await supabase.auth.signOut({ scope: "local" }); router.replace("/dokasav-login"); };
  // navTick : toucher « Réglages » alors qu'on y est déjà ramène à la liste des réglages.
  const [navTick, setNavTick] = useState(0);
  const go = (next: View) => { setOpen(null); setQuery(""); setView(next); setNavTick((t) => t + 1); window.scrollTo({ top: 0 }); void load(); };
  const openClient = (code: string, action?: "pay" | "deliver") => { setDetailRev(0); setOpen({ code, action }); setQuery(""); window.scrollTo({ top: 0 }); };

  const ready = useMemo(() => clients.filter((c) => atCounterCount(c) > 0).sort((a, b) => dueOf(b) - dueOf(a)), [clients]);
  const owing = useMemo(() => clients.filter((c) => c.balance_usd > 0.01).sort((a, b) => b.balance_usd - a.balance_usd), [clients]);
  const totals = useMemo(() => ({
    parcels: ready.reduce((t, c) => t + atCounterCount(c), 0), balance: clients.reduce((t, c) => t + c.balance_usd, 0),
  }), [clients, ready]);
  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return clients.filter((c) => [c.customer_code, fullName(c), c.whatsapp, c.phone, c.ville_name].some((v) => String(v ?? "").toLowerCase().includes(q)));
  }, [clients, query]);
  const allSorted = useMemo(() => [...clients].sort((a, b) => fullName(a).localeCompare(fullName(b)) || a.customer_code.localeCompare(b.customer_code)), [clients]);

  // Téléphone : la barre d'onglets défile, l'onglet ouvert reste à l'écran.
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = navRef.current;
    const tab = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (nav && tab) nav.scrollLeft = tab.offsetLeft - nav.offsetLeft - (nav.clientWidth - tab.offsetWidth) / 2;
  }, [view, open, loading]);
  const navItem = (key: View, label: string, Icon: typeof Home, count?: number) => (
    <button key={key} type="button" onClick={() => go(key)} aria-current={!open && !query && view === key ? "page" : undefined}
      className={cn("flex min-h-[44px] shrink-0 items-center gap-2.5 whitespace-nowrap px-4 text-left text-[15px] lg:w-full",
        !open && !query && view === key ? "border-b-[3px] border-b-[#0B6E4F] bg-white font-semibold text-[#0B6E4F] lg:border-b-0 lg:border-l-[3px] lg:border-l-[#0B6E4F]" : "border-b-[3px] border-transparent text-[#1D2733] hover:bg-[#E6E9ED] lg:border-b-0 lg:border-l-[3px]")}>
      <Icon size={17} className="shrink-0" /><span className="flex-1">{label}</span>
      {count ? <span className="rounded-[3px] bg-[#DDE1E6] px-1.5 text-[12px] font-semibold tabular-nums text-[#3B4654]">{count}</span> : null}
    </button>
  );
  const today = new Intl.DateTimeFormat("fr-FR", { timeZone: "America/Port-au-Prince", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date());

  return (
    <div className="flex min-h-screen flex-col bg-[#DDE1E6] font-[family-name:var(--font-staff)] text-[15px] text-[#1D2733]">
      <header className="flex min-h-[48px] items-center gap-x-2.5 bg-[#1D2733] px-3 py-1.5 text-[#E6EAEF] sm:gap-x-4 sm:px-4">
        <button type="button" onClick={() => go("home")} className="shrink-0 rounded-[3px] px-1 py-1" aria-label="Accueil Dokasav">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={DOKASAV_LOGO_LIGHT} alt="Dokasav Sèvis ak Boutik" className="block h-8 w-auto" />
        </button>
        <span className="hidden text-[14px] text-[#9AA6B4] sm:inline">Gestion comptoir</span>
        <span className="flex-1" />
        {me?.name && <span className="min-w-0 truncate text-[14px]"><span className="hidden sm:inline">Session · </span><b className="font-semibold text-white">{me.name}</b></span>}
        <button type="button" className="grid h-10 w-10 shrink-0 place-items-center rounded-[3px] border border-[#4A5768] hover:bg-white/10" onClick={() => { setLoading(true); void load(); }} aria-label="Actualiser"><RefreshCw size={16} /></button>
        <button type="button" className="inline-flex h-10 shrink-0 items-center gap-2 rounded-[3px] border border-[#4A5768] px-3 text-[14px] font-medium hover:bg-white/10" onClick={logout} aria-label="Quitter"><LogOut size={16} /><span className="hidden sm:inline">Quitter</span></button>
      </header>

      <div className="flex flex-1 flex-col lg:flex-row">
        <nav ref={navRef} aria-label="Menu Dokasav" className="flex shrink-0 overflow-x-auto border-b border-[#B8BEC6] bg-[#F2F4F6] lg:w-[220px] lg:flex-col lg:overflow-visible lg:border-b-0 lg:border-r lg:py-3">
          <span className="hidden px-4 pb-1 pt-1 text-[12px] font-semibold tracking-wide text-[#5B6675] lg:block">COMPTOIR</span>
          {navItem("home", "Accueil", Home)}
          {navItem("remettre", "Remettre", Package, totals.parcels)}
          {navItem("encaisser", "Encaisser", Wallet, owing.length)}
          {navItem("clients", "Clients", Users, clients.length)}
          {navItem("manifestes", "Manifestes", Truck)}
          {navItem("reclamations", "Réclamations", AlertTriangle, pendingClaims)}
          <span className="hidden px-4 pb-1 pt-4 text-[12px] font-semibold tracking-wide text-[#5B6675] lg:block">GESTION</span>
          {navItem("rapports", "Rapports", BarChart3)}
          {navItem("reglages", "Réglages", Settings)}
        </nav>

        <main className="min-w-0 flex-1 space-y-4 p-3 pb-8 sm:p-4 lg:p-5">
          <div className="flex flex-wrap items-center gap-2 rounded-[3px] border border-[#B8BEC6] bg-white p-2">
            <button type="button" onClick={() => setForm({ mode: "create" })} className="inline-flex h-10 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-[3px] bg-[#0B6E4F] px-2.5 text-[14px] font-semibold text-white hover:bg-[#09593F] sm:flex-none sm:px-3.5"><UserPlus size={16} className="hidden sm:block" />Nouveau client</button>
            <button type="button" onClick={() => go("encaisser")} className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-[3px] border border-[#AEB6C0] bg-[#F7F8FA] px-2.5 text-[14px] font-medium hover:bg-[#ECEEF1] sm:flex-none sm:px-3.5"><Wallet size={16} className="hidden sm:block" />Encaisser</button>
            <button type="button" onClick={() => go("remettre")} className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-[3px] border border-[#AEB6C0] bg-[#F7F8FA] px-2.5 text-[14px] font-medium hover:bg-[#ECEEF1] sm:flex-none sm:px-3.5"><Package size={16} className="hidden sm:block" /><span>Remettre<span className="hidden sm:inline"> des colis</span></span></button>
            <span className="hidden h-7 w-px bg-[#C9CED5] sm:block" />
            <label className="flex h-10 min-w-[220px] flex-1 items-center gap-2 rounded-[3px] border border-[#AEB6C0] px-2.5 focus-within:border-[#0B6E4F]">
              <Search size={16} className="shrink-0 text-[#5B6675]" />
              <input type="search" value={query} onChange={(e) => { setQuery(e.target.value); setOpen(null); }} placeholder="Rechercher un client : nom, code, téléphone"
                aria-label="Chercher un client" className="min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-[#6B7684]" />
              {query && <button type="button" onClick={() => setQuery("")} aria-label="Effacer la recherche" className="grid h-10 w-10 place-items-center rounded-[3px] hover:bg-[#F2F4F6]"><X size={15} /></button>}
            </label>
          </div>

          {error && <div role="alert" className="rounded-[3px] border border-red-300 bg-red-50 p-3 font-semibold text-red-800">{error}</div>}

          {open ? (
            <ClientDetail key={`${open.code}:${detailRev}`} code={open.code} autoAction={detailRev ? undefined : open.action} onBack={() => { setOpen(null); void load(); }}
              onChanged={() => void load()} onEdit={(client) => setForm({ mode: "update", client })} />
          ) : query ? (
            <Panel title={`Résultats · ${found.length}`}>
              {found.length ? found.map((c) => <ClientLine key={c.customer_code} c={c} onOpen={() => openClient(c.customer_code)} />)
                : <Empty>Aucun client ne correspond à « {query} ».</Empty>}
            </Panel>
          ) : loading ? (
            <div className="grid place-items-center rounded-[3px] border border-[#B8BEC6] bg-white py-24"><Spinner /></div>
          ) : view === "home" ? (
            <>
              <h1 className="text-[20px] font-semibold">Accueil · {today.charAt(0).toUpperCase() + today.slice(1)}</h1>
              <section className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
                <Tile label="Au comptoir" value={`${totals.parcels}`} unit="colis" sub={`${ready.length} client${ready.length > 1 ? "s" : ""}`} onClick={() => go("remettre")} />
                <Tile label="À encaisser" value={usd(totals.balance)} tone={totals.balance > 0.01 ? "text-[#A3361F]" : undefined} sub={`${owing.length} client${owing.length > 1 ? "s" : ""} avec un solde`} onClick={() => go("encaisser")} />
                <Tile label="En route" value={`${clients.reduce((t, c) => t + c.transit, 0)}`} unit="colis" sub="pas encore arrivés" onClick={() => go("clients")} />
                <Tile label="Clients Dokasav" value={`${clients.length}`} sub={`${clients.filter((c) => c.account_type === "VIP" && Number(c.vip_price_per_lb) > 0).length} avec prix VIP`} onClick={() => go("clients")} />
              </section>
              <div className="grid gap-4 xl:grid-cols-[1.7fr_1fr]">
                <Panel title="Prêts à remettre" count={ready.length > 8 ? `8 sur ${ready.length}` : undefined} action={ready.length > 8 ? <button type="button" onClick={() => go("remettre")} className="inline-flex h-10 items-center px-2 text-[14px] underline underline-offset-2">Tout voir</button> : undefined}>
                  {ready.length ? <ReadyTable rows={ready.slice(0, 8)} onOpen={openClient} /> : <Empty>Aucun colis au comptoir pour le moment.</Empty>}
                </Panel>
                <Panel title="Derniers paiements">
                  {recent.length ? recent.map((p) => (
                    <button key={p.id} type="button" onClick={() => openClient(p.customer_code)} className="flex w-full items-center gap-3 border-t border-[#D3D8DE] px-3 py-2.5 text-left first:border-t-0 even:bg-[#F7F8FA] hover:bg-[#EEF0F3]">
                      <span className="min-w-0 flex-1"><span className="block truncate font-medium">{p.name}</span><span className="block text-[13px] text-[#5B6675]">{p.method} · {when(p.created_at)}</span></span>
                      <span className="font-semibold tabular-nums text-[#0B6E4F]">{amountIn(p.amount, p.currency)}</span>
                    </button>
                  )) : <Empty>Aucun paiement enregistré.</Empty>}
                </Panel>
              </div>
            </>
          ) : view === "remettre" ? (
            <Panel title="Prêts à remettre" count={`${ready.length} client${ready.length > 1 ? "s" : ""}`}>
              {ready.length ? <ReadyTable rows={ready} onOpen={openClient} /> : <Empty>Aucun colis au comptoir pour le moment.</Empty>}
            </Panel>
          ) : view === "encaisser" ? (
            <Panel title="À encaisser" count={usd(totals.balance)}>
              {owing.length ? (
                <div className="overflow-x-auto">
                  <table className="w-full border-separate border-spacing-0 tabular-nums sm:min-w-[560px]">
                    <thead><tr className="text-left text-[13px] text-[#3B4654]">
                      <th scope="col" className={TH}>Client</th><th scope="col" className={cn(TH, WIDE)}>Code</th><th scope="col" className={cn(TH, "text-right")}>Solde</th><th scope="col" className={TH}><span className="sr-only">Action</span></th>
                    </tr></thead>
                    <tbody>{owing.map((c) => (
                      <tr key={c.customer_code} className="even:bg-[#F7F8FA]">
                        <th scope="row" className={cn(TD, "text-left font-medium")}><button type="button" onClick={() => openClient(c.customer_code)} className="min-h-[40px] text-left hover:underline">{fullName(c) || c.customer_code}{fullName(c) && <span className={cn(UNDER, "font-mono")}>{c.customer_code}</span>}</button></th>
                        <td className={cn(TD, WIDE, "font-mono text-[14px]")}>{c.customer_code}</td>
                        <td className={cn(TD, "text-right font-semibold text-[#A3361F]")}>{usd(c.balance_usd)}</td>
                        <td className={cn(TD, "w-[1%] text-right")}><button type="button" onClick={() => openClient(c.customer_code, "pay")} className="h-10 whitespace-nowrap rounded-[3px] bg-[#0B6E4F] px-3 text-[14px] font-semibold text-white hover:bg-[#09593F]">Encaisser</button></td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              ) : <Empty>Aucun client ne doit d’argent.</Empty>}
            </Panel>
          ) : view === "manifestes" ? (
            <ManifestsView onOpenClient={(code) => openClient(code)} />
          ) : view === "reclamations" ? (
            <ClaimsView onOpenClient={(code) => openClient(code)} onChanged={() => void load()} />
          ) : view === "rapports" ? (
            <ReportView onOpenClient={(code) => openClient(code)} />
          ) : view === "reglages" ? (
            <SettingsView key={navTick} />
          ) : (
            <Panel title="Tous les clients" count={`${clients.length}`}>
              {allSorted.length ? allSorted.map((c) => <ClientLine key={c.customer_code} c={c} onOpen={() => openClient(c.customer_code)} />) : <Empty>Aucun client Dokasav pour le moment.</Empty>}
            </Panel>
          )}
        </main>
      </div>

      <footer className="flex flex-wrap gap-x-5 gap-y-0.5 border-t border-[#B8BEC6] bg-[#F2F4F6] px-4 py-1.5 text-[12px] text-[#3B4654]">
        <span>Espace partenaire Dokasav</span>
        <span>{clients.length} clients · {totals.parcels} colis au comptoir</span>
        <span className="flex-1" />
        <span>{open ? `Client ${open.code}` : query ? "Recherche" : VIEW_LABEL[view]}</span>
      </footer>

      {form && (
        <ClientForm mode={form.mode} client={form.client} villes={villes} onClose={() => setForm(null)}
          onSaved={(customerCode) => {
            setForm(null); void load();
            if (open?.code === customerCode) setDetailRev((n) => n + 1); else openClient(customerCode);
          }} />
      )}
    </div>
  );
}

/* ───────────────────────── Blocs de l'accueil ───────────────────────── */

const VIEW_LABEL: Record<View, string> = { home: "Accueil", remettre: "Remettre", encaisser: "Encaisser", clients: "Clients", manifestes: "Manifestes", reclamations: "Réclamations", rapports: "Rapports", reglages: "Réglages" };
const TH = "border-b border-[#AEB6C0] bg-[#EEF0F3] px-2.5 py-2 font-semibold sm:px-3";
const TD = "border-b border-[#D3D8DE] px-2.5 py-2.5 align-middle sm:px-3";
/** Colonne absente sur téléphone : son contenu est alors écrit sous le nom ou le numéro. */
const WIDE = "hidden sm:table-cell";
const UNDER = "block text-[13px] font-normal text-[#5B6675] sm:hidden";
/** Bouton d'une ligne : partage la largeur sur téléphone, taille normale au-delà. */
const ROW_BUTTON = "inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-[3px] border border-[#AEB6C0] px-3 font-bold sm:flex-none";

function Tile({ label, value, unit, sub, tone, onClick }: { label: string; value: string; unit?: string; sub: string; tone?: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="min-w-0 rounded-[3px] border border-[#B8BEC6] bg-white px-3.5 py-3 text-left hover:border-[#7F8A98]">
      <span className="block text-[13px] text-[#5B6675]">{label}</span>
      <span className={cn("mt-0.5 block min-w-0 break-words text-[20px] font-bold tabular-nums leading-tight sm:text-[28px]", tone)}>{value}{unit && <span className="ml-1.5 text-[15px] font-medium text-[#5B6675]">{unit}</span>}</span>
      <span className="block text-[13px] text-[#5B6675]">{sub}</span>
    </button>
  );
}

function Panel({ title, count, action, children }: { title: string; count?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-[3px] border border-[#B8BEC6] bg-white">
      <div className="flex min-h-[46px] flex-wrap items-center gap-2 border-b border-[#B8BEC6] px-3 py-1.5">
        <h2 className="text-[16px] font-semibold">{title}</h2>
        {count && <span className="text-[13px] text-[#5B6675]">{count}</span>}
        <span className="flex-1" />{action}
      </div>
      <div>{children}</div>
    </section>
  );
}

const Empty = ({ children }: { children: ReactNode }) => <p className="px-5 py-10 text-center text-[15px] text-[#5B6675]">{children}</p>;

function ReadyTable({ rows, onOpen }: { rows: ClientRow[]; onOpen: (code: string, action?: "pay" | "deliver") => void }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-separate border-spacing-0 tabular-nums sm:min-w-[640px]">
        <thead><tr className="text-left text-[13px] text-[#3B4654]">
          <th scope="col" className={TH}>Client</th><th scope="col" className={cn(TH, WIDE)}>Code</th><th scope="col" className={cn(TH, "text-right")}>Colis</th>
          <th scope="col" className={cn(TH, "text-right")}>À payer</th><th scope="col" className={cn(TH, WIDE)}>Note</th><th scope="col" className={TH}><span className="sr-only">Action</span></th>
        </tr></thead>
        <tbody>{rows.map((c) => {
          const due = dueOf(c);
          const note = [c.unpriced && `${c.unpriced} prix à fixer`, c.pending_invoice && "facture en attente"].filter(Boolean).join(" · ");
          return (
            <tr key={c.customer_code} className="even:bg-[#F7F8FA]">
              <th scope="row" className={cn(TD, "text-left font-medium")}><button type="button" onClick={() => onOpen(c.customer_code)} className="min-h-[40px] text-left hover:underline">{fullName(c) || c.customer_code}{fullName(c) && <span className={cn(UNDER, "font-mono")}>{c.customer_code}</span>}</button>{note && <span className="block text-[13px] text-amber-800 sm:hidden">{note}</span>}</th>
              <td className={cn(TD, WIDE, "font-mono text-[14px]")}>{c.customer_code}</td>
              <td className={cn(TD, "text-right")}>{atCounterCount(c)}</td>
              <td className={cn(TD, "text-right font-semibold", due > 0.01 ? "text-[#A3361F]" : "text-[#0B6E4F]")}>{due > 0.01 ? usd(due) : "Payé"}</td>
              <td className={cn(TD, WIDE, "text-[13px] font-medium text-amber-800")}>{note || <span className="text-[#9AA3AF]">—</span>}</td>
              <td className={cn(TD, "w-[1%] text-right")}><button type="button" onClick={() => onOpen(c.customer_code, "deliver")} className="h-10 whitespace-nowrap rounded-[3px] border border-[#AEB6C0] bg-[#F7F8FA] px-3 text-[14px] font-medium hover:bg-[#ECEEF1]">Remettre</button></td>
            </tr>
          );
        })}</tbody>
      </table>
    </div>
  );
}

function ClientLine({ c, onOpen }: { c: ClientRow; onOpen: () => void }) {
  const n = atCounterCount(c);
  return (
    <button type="button" onClick={onOpen} className="flex w-full items-center gap-3 border-t border-[#D3D8DE] px-3 py-2.5 text-left first:border-t-0 even:bg-[#F7F8FA] hover:bg-[#EEF0F3]">
      <span className="w-[96px] shrink-0 font-mono text-[14px] text-[#3B4654]">{c.customer_code}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{fullName(c) || <span className="italic text-[#5B6675]">Fiche à compléter</span>}</span>
        <span className="block truncate text-[13px] text-[#5B6675]">{[c.ville_name, c.whatsapp].filter(Boolean).join(" · ") || "—"}</span>
      </span>
      <span className="shrink-0 text-right tabular-nums">
        <span className={cn("block font-semibold", c.balance_usd > 0.01 ? "text-[#A3361F]" : "text-[#5B6675]")}>{c.balance_usd > 0.01 ? usd(c.balance_usd) : "À jour"}</span>
        <span className={cn("block text-[13px]", n ? "font-medium text-[#0B6E4F]" : "text-[#5B6675]")}>{n ? `${n} au comptoir` : c.transit ? `${c.transit} en route` : "—"}</span>
      </span>
    </button>
  );
}

/* ───────────────────────── Dossier d'un client ───────────────────────── */

/* Filtre des colis d'un client : un seul bouton « Filtrer » ouvre les critères. */
type ParcelFilter = { q: string; status: string; month: string; kind: string; min: string; max: string };
const NO_FILTER: ParcelFilter = { q: "", status: "", month: "", kind: "", min: "", max: "" };
const FILTER_KEYS = Object.keys(NO_FILTER) as (keyof ParcelFilter)[];
const FILTER_NAME: Record<keyof ParcelFilter, string> = { q: "Recherche", status: "Statut", month: "Mois", kind: "Type", min: "Poids min.", max: "Poids max." };
const MONTH_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Port-au-Prince", year: "numeric", month: "2-digit" });
const monthKey = (iso?: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : MONTH_FMT.format(d).slice(0, 7);
};
const monthLabel = (key: string) => {
  const [y, m] = key.split("-").map(Number);
  return y && m ? new Intl.DateTimeFormat("fr-FR", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(Date.UTC(y, m - 1, 15))) : key;
};
const FILTER_TEXT: Record<keyof ParcelFilter, (v: string) => string> = {
  q: (v) => `« ${v} »`, status: (v) => v, month: monthLabel, kind: (v) => v === "special" ? "Colis spéciaux" : "Colis normaux",
  min: (v) => `${v} lb et plus`, max: (v) => `${v} lb au plus`,
};
/** Poids saisi (« 2,5 » ou « 2.5 ») ; vide ou illisible → pas de limite. */
const lbLimit = (raw: string) => { const n = Number(raw.trim().replace(",", ".")); return raw.trim() && Number.isFinite(n) ? n : null; };
/** Nombre, poids et montant d'une liste de colis. Un colis sans prix affiche « — » : il ne compte pas dans le montant. */
function parcelTotals(list: Parcel[]) {
  const priced = list.filter((p) => Number(p.price_usd) > 0);
  return {
    count: list.length,
    lbs: list.reduce((t, p) => t + (Number(p.weight) || 0), 0),
    usd: priced.reduce((t, p) => t + Number(p.price_usd) + (Number(p.tax_usd) || 0), 0),
    unpriced: list.length - priced.length,
  };
}
const FILTER_INPUT = "h-11 w-full rounded-[3px] border border-[#AEB6C0] bg-white px-3 text-[15px] outline-none focus:border-[#0B6E4F]";

function ClientDetail({ code, autoAction, onBack, onEdit, onChanged }: { code: string; autoAction?: "pay" | "deliver"; onBack: () => void; onEdit: (client: ClientRow) => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [flt, setFlt] = useState<ParcelFilter>(NO_FILTER);
  const [filterOpen, setFilterOpen] = useState(false);
  const filterBtn = useRef<HTMLButtonElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [tab, setTab] = useState<"colis" | "factures" | "paiements" | "historique">("colis");
  const [dialog, setDialog] = useState<"pay" | "deliver" | "vip" | "tax" | null>(null);
  const [parcel, setParcel] = useState<Parcel | null>(null);
  const [editing, setEditing] = useState<InvoiceRow | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [autoDone, setAutoDone] = useState(false);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [ticket, setTicket] = useState<{ id: string; print: boolean } | null>(null);

  const load = useCallback(async () => {
    try { setDetail(await api<Detail>("GET", `?client=${encodeURIComponent(code)}`)); setFailed(null); }
    catch (e) { setFailed((e as Error).message); }
  }, [code]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!detail || !autoAction || autoDone) return;
    setAutoDone(true);
    const live = detail.packages.filter((p) => !p.archived);
    const possible = autoAction === "deliver"
      ? live.some((p) => (p.status === "Disponible" || p.status === "Facturé") && !(p.special_pending && !p.invoice_id))
      : detail.invoices.some((i) => i.has_pdf && i.remaining_usd > 0.009);
    if (possible) setDialog(autoAction);
    else notify.info(autoAction === "deliver" ? "Plus aucun colis au comptoir pour ce client." : "Ce client n’a plus de solde à payer.");
  }, [detail, autoAction, autoDone]);
  const finish = async (ticketFor?: string) => { setDialog(null); if (ticketFor) setTicket({ id: ticketFor, print: false }); await load(); onChanged(); };

  if (!detail) return (
    <div className="grid place-items-center gap-4 rounded-[3px] border border-[#B8BEC6] bg-white px-4 py-20 text-center">
      {failed ? <>
        <p className="font-semibold text-red-800">{failed}</p>
        <div className="flex gap-2">
          <button type="button" onClick={onBack} className="h-11 rounded-[3px] border border-[#AEB6C0] px-4 font-bold">Retour</button>
          <button type="button" onClick={() => { setFailed(null); void load(); }} className="h-11 rounded-[3px] bg-[#0B6E4F] px-4 font-bold text-white">Réessayer</button>
        </div>
      </> : <Spinner />}
    </div>
  );
  const c = detail.client;
  const live = detail.packages.filter((p) => !p.archived);
  const counter = live.filter((p) => p.status === "Disponible" || p.status === "Facturé");
  const handable = counter.filter((p) => !(p.special_pending && !p.invoice_id)).length;
  const current = live.filter((p) => p.status !== "Livré");
  const delivered = live.filter((p) => p.status === "Livré");
  const archived = detail.packages.filter((p) => p.archived);
  const vip = c.account_type === "VIP" && Number(c.vip_price_per_lb) > 0;
  const openInvoices = detail.invoices.filter((i) => i.has_pdf && i.remaining_usd > 0.009);
  const balance = openInvoices.reduce((t, i) => t + i.remaining_usd, 0);
  const notInvoiced = counter.filter((p) => !p.invoice_id);
  const notInvoicedUsd = notInvoiced.reduce((t, p) => t + p.price_usd + p.tax_usd, 0);
  // Un colis sans prix : le total serait faux, on ne l'écrit pas dans le message.
  const priceUnknown = notInvoiced.some((p) => p.special_pending || p.price_usd + p.tax_usd <= 0);
  const totalDue = balance + notInvoicedUsd;
  const firstName = c.fullname || fullName(c);
  const message = [
    `Bonjour${firstName ? " " + firstName : ""}, ici Dokasav.`,
    counter.length ? `${counter.length} colis ${counter.length > 1 ? "vous attendent" : "vous attend"} au comptoir.` : "",
    !priceUnknown && totalDue > 0.01 ? `Montant à payer : ${usd(totalDue)}.` : "",
    "Merci !",
  ].filter(Boolean).join(" ");
  const wa = c.whatsapp ? whatsappLink(c.whatsapp, message) : "";
  const hasDelivered = (invoiceId: string) => detail.packages.some((p) => p.invoice_id === invoiceId && p.status === "Livré");

  const taxable = live.filter((p) => !lockedParcel(p));
  const tabs = [["colis", `Colis · ${current.length}`], ["factures", `Factures · ${detail.invoices.length}`], ["paiements", `Paiements · ${detail.payments.length}`], ["historique", `Remis · ${delivered.length}`]] as const;
  const switchTab = (key: typeof tab) => { if (key === tab) return; setTab(key); setFlt(NO_FILTER); setFilterOpen(false); };
  const closeFilter = () => { setFilterOpen(false); filterBtn.current?.focus(); };

  // Liste de l'onglet Colis / Remis, puis le filtre choisi (date affichée : arrivée, ou remise dans « Remis »).
  const listed = tab === "historique" ? delivered : current;
  const dateOf = (p: Parcel) => tab === "historique" ? p.delivered_at : p.created_at;
  const query = flt.q.trim().toLowerCase();
  const minLb = lbLimit(flt.min), maxLb = lbLimit(flt.max);
  // Un poids illisible ne filtre rien : il ne compte pas comme filtre actif.
  const activeFilters = FILTER_KEYS.filter((k) => k === "min" ? minLb !== null : k === "max" ? maxLb !== null : flt[k].trim() !== "");
  const shownParcels = listed.filter((p) => {
    if (query && ![p.tracking, p.content, p.invoice_number].some((v) => String(v ?? "").toLowerCase().includes(query))) return false;
    if (flt.status && statusLabel(p.status) !== flt.status) return false;
    if (flt.month && monthKey(dateOf(p)) !== flt.month) return false;
    const special = Boolean(p.special || p.special_pending);
    if (flt.kind === "special" && !special) return false;
    if (flt.kind === "normal" && special) return false;
    if (minLb !== null && (Number(p.weight) || 0) < minLb) return false;
    if (maxLb !== null && (Number(p.weight) || 0) > maxLb) return false;
    return true;
  });
  // La valeur choisie reste dans la liste même si plus aucun colis ne la porte (sinon le filtre serait actif mais invisible).
  const statusOptions = Array.from(new Set([...listed.map((p) => statusLabel(p.status)), flt.status].filter(Boolean))).sort((a, b) => a.localeCompare(b, "fr"));
  const monthOptions = Array.from(new Set([...listed.map((p) => monthKey(dateOf(p))), flt.month].filter(Boolean))).sort().reverse();
  const setF = (key: keyof ParcelFilter) => (e: { target: { value: string } }) => setFlt((f) => ({ ...f, [key]: e.target.value }));
  // Total des colis « Disponible » SEULEMENT (ni en route, ni facturés, ni remis) ; suit le filtre de l'onglet Colis.
  const activeFiltered = tab === "colis" && activeFilters.length > 0;
  const dispoTotals = parcelTotals((activeFiltered ? shownParcels : current).filter((p) => p.status === "Disponible"));

  return (
    <section className="space-y-4">
      <button type="button" className="inline-flex h-11 items-center gap-2 rounded-[3px] px-1 font-bold" onClick={onBack}><ArrowLeft size={18} /> Retour</button>

      <div className="rounded-[3px] border border-[#B8BEC6] bg-white p-4 sm:p-5">
        <div className="flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-1">
            <h1 className="text-[22px] font-bold leading-tight sm:text-[24px]">{fullName(c) || "Fiche à compléter"}</h1>
            <p className="mt-1 text-[15px] text-[#5B6675]">{c.customer_code}{c.ville_name ? ` · ${c.ville_name}` : ""}</p>
            {!c.missing && <button type="button" onClick={() => setDialog("vip")}
              className={cn("mt-1.5 inline-flex h-11 items-center gap-2 rounded-[3px] border px-3 text-[15px] font-bold", vip ? "border-[#0B6E4F] bg-[#E7F2EE] text-[#1D2733]" : "border-amber-300 bg-amber-50 text-amber-900")}>
              <Pencil size={15} />{vip ? `VIP · ${usd(Number(c.vip_price_per_lb))} / lb` : "Prix par livre à fixer"}</button>}
            <p className="mt-0.5 text-[15px]">{[c.whatsapp && `WhatsApp ${c.whatsapp}`, c.phone && `Tél. ${c.phone}`].filter(Boolean).join(" · ") || <span className="text-[#5B6675]">Aucun contact</span>}</p>
            {wa && <a href={wa} target="_blank" rel="noreferrer" className="mt-1.5 inline-flex h-11 items-center gap-2 rounded-[3px] bg-[#25D366]/15 px-3 text-[15px] font-bold text-[#0F6E3A] hover:bg-[#25D366]/25"><WhatsAppIcon size={16} />Écrire au client</a>}
            {(c.email || c.pickup_location) && <p className="mt-0.5 truncate text-[14px] text-[#5B6675]">{[c.email, c.pickup_location && `Retrait : ${c.pickup_location}`].filter(Boolean).join(" · ")}</p>}
          </div>
          <div className="text-right">
            <p className="text-[14px] font-semibold text-[#5B6675]">Solde dû</p>
            <p className={cn("text-[24px] font-bold tabular-nums", balance > 0.01 ? "text-[#A3361F]" : "text-[#0B6E4F]")}>{balance > 0.01 ? usd(balance) : "À jour"}</p>
          </div>
        </div>
        <div className="mt-4 grid gap-2 sm:grid-cols-[1.4fr_1fr_auto]">
          <button type="button" disabled={!handable} onClick={() => setDialog("deliver")}
            className="inline-flex h-12 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] text-[16px] font-bold text-white hover:bg-[#09593F] disabled:opacity-40">
            <Package size={20} />{handable ? `Remettre ${handable} colis` : counter.length ? "Prix des colis spéciaux à fixer" : "Aucun colis au comptoir"}</button>
          <button type="button" disabled={!openInvoices.length} onClick={() => setDialog("pay")}
            className="inline-flex h-12 items-center justify-center gap-2 rounded-[3px] border border-[#AEB6C0] bg-[#F7F8FA] text-[16px] font-bold disabled:opacity-40">
            <Wallet size={20} />Encaisser</button>
          <button type="button" onClick={() => onEdit({ ...c, transit: 0, ready: 0, invoiced: 0, ready_usd: 0, balance_usd: 0, balance_htg: 0 })}
            className="inline-flex h-12 items-center justify-center gap-2 rounded-[3px] border border-[#AEB6C0] px-5 font-bold">
            <Pencil size={17} />{c.missing ? "Créer la fiche" : "Modifier"}</button>
        </div>
      </div>

      <div className="overflow-hidden rounded-[3px] border border-[#B8BEC6] bg-white">
        <div className="flex overflow-x-auto border-b border-[#D3D8DE] px-2" role="tablist">
          {tabs.map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={(e) => { switchTab(key); e.currentTarget.scrollIntoView({ block: "nearest", inline: "center" }); }}
              className={cn("h-12 shrink-0 border-b-[3px] px-4 text-[15px] font-bold", tab === key ? "border-[#0B6E4F] text-[#1D2733]" : "border-transparent text-[#5B6675]")}>{label}</button>
          ))}
        </div>

        {(tab === "colis" || tab === "historique") && listed.length > 0 && (
          <div className="space-y-2.5 border-b border-[#D3D8DE] px-4 py-2.5 sm:px-5">
            <div className="flex flex-wrap items-center gap-2">
              <button ref={filterBtn} type="button" onClick={() => setFilterOpen((v) => !v)} aria-expanded={filterOpen} aria-controls="dk-parcel-filter"
                className={cn("inline-flex h-11 items-center gap-2 rounded-[3px] border px-4 font-bold hover:bg-[#F2F4F6]", activeFilters.length ? "border-[#0B6E4F] text-[#0B6E4F]" : "border-[#AEB6C0]")}>
                <Filter size={16} />Filtrer{activeFilters.length ? ` · ${activeFilters.length}` : ""}
                <ChevronDown size={16} className={cn("transition-transform", filterOpen && "rotate-180")} />
              </button>
              {activeFilters.length > 0 && (
                <button type="button" onClick={() => setFlt(NO_FILTER)} className="h-11 px-2 font-bold text-[#5B6675] hover:text-[#1D2733] hover:underline">Effacer</button>
              )}
              <span className="order-last min-w-0 flex-1 basis-full text-[14px] text-[#5B6675] sm:order-none sm:basis-0">{tab === "colis" && taxable.length > 0 ? "Touchez un colis pour corriger son poids, son prix, sa taxe ou le marquer spécial." : ""}</span>
              {tab === "colis" && taxable.length > 0 && (
                <button type="button" onClick={() => setDialog("tax")} className="inline-flex h-11 items-center gap-2 rounded-[3px] border border-[#AEB6C0] px-4 font-bold hover:bg-[#F2F4F6]">Mettre une taxe</button>
              )}
            </div>
            {!filterOpen && activeFilters.length > 0 && (
              <ul className="flex flex-wrap gap-1.5" aria-label="Filtres actifs">
                {activeFilters.map((k) => (
                  <li key={k} className="inline-flex items-center gap-1 rounded-[3px] border border-[#AEB6C0] bg-[#F7F8FA] py-0.5 pl-2.5 pr-0.5 text-[14px]">
                    <span className="text-[#5B6675]">{FILTER_NAME[k]} :</span>
                    <b className="max-w-[14rem] truncate">{FILTER_TEXT[k](flt[k].trim())}</b>
                    <button type="button" onClick={() => { setFlt((f) => ({ ...f, [k]: "" })); filterBtn.current?.focus(); }} aria-label={`Retirer le filtre ${FILTER_NAME[k]}`}
                      className="grid h-9 w-9 place-items-center rounded-[3px] text-[#5B6675] hover:bg-[#E3E7EB] hover:text-[#1D2733]"><X size={14} /></button>
                  </li>
                ))}
              </ul>
            )}
            {/* Toujours dans la page (aria-controls) ; « hidden » le cache quand il est fermé. */}
            <div id="dk-parcel-filter" hidden={!filterOpen} onKeyDown={(e) => { if (e.key === "Escape") closeFilter(); }}
              className={cn("gap-3 rounded-[3px] border border-[#D3D8DE] bg-[#F7F8FA] p-3 sm:grid-cols-2 lg:grid-cols-3", filterOpen ? "grid" : "hidden")}>
              <Field label="Recherche"><input className={FILTER_INPUT} value={flt.q} onChange={setF("q")} placeholder="Suivi, contenu ou facture" /></Field>
              {(statusOptions.length > 1 || flt.status !== "") && (
                <Field label="Statut">
                  <select className={FILTER_INPUT} value={flt.status} onChange={setF("status")}>
                    <option value="">Tous</option>
                    {statusOptions.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </Field>
              )}
              <Field label={tab === "historique" ? "Mois de remise" : "Mois d’arrivée"}>
                <select className={FILTER_INPUT} value={flt.month} onChange={setF("month")}>
                  <option value="">Tous</option>
                  {monthOptions.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
                </select>
              </Field>
              <Field label="Type">
                <select className={FILTER_INPUT} value={flt.kind} onChange={setF("kind")}>
                  <option value="">Tous</option>
                  <option value="special">Colis spéciaux</option>
                  <option value="normal">Colis normaux</option>
                </select>
              </Field>
              <Field label="Poids min. (lb)"><input className={FILTER_INPUT} value={flt.min} onChange={setF("min")} inputMode="decimal" placeholder="0" /></Field>
              <Field label="Poids max. (lb)"><input className={FILTER_INPUT} value={flt.max} onChange={setF("max")} inputMode="decimal" placeholder="—" /></Field>
              <div className="flex justify-end sm:col-span-2 lg:col-span-3">
                <button type="button" onClick={closeFilter} className="h-11 rounded-[3px] bg-[#0B6E4F] px-5 font-bold text-white hover:bg-[#09593F]">
                  Voir {shownParcels.length} colis
                </button>
              </div>
            </div>
          </div>
        )}
        {(tab === "colis" || tab === "historique") && (shownParcels.length ? shownParcels.map((p) => (
          <div key={p.id} className="flex items-stretch border-t border-[#D3D8DE] first:border-t-0">
          <button type="button" onClick={() => setParcel(p)} className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left hover:bg-[#F2F4F6] sm:px-5">
            <div className="min-w-0 flex-1">
              <p className="truncate font-bold">{p.tracking || "—"}</p>
              <p className="truncate text-[14px] text-[#5B6675]">{p.content || "—"} · {p.weight ? `${p.weight} lb` : "—"} · {day(tab === "historique" ? p.delivered_at : p.created_at)}{p.invoice_number ? ` · ${p.invoice_number}` : ""}</p>
              {p.special_pending && !p.invoice_id && <p className="text-[13px] font-bold text-amber-800">Colis spécial : prix à fixer</p>}
              {p.special && !p.special_pending && !p.invoice_id && <p className="text-[13px] font-bold text-amber-800">Colis spécial · prix fixe</p>}
              {p.tax_usd > 0 && <p className="text-[13px] font-semibold text-[#5B6675]">dont taxe {usd(p.tax_usd)}</p>}
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1">
              <span className="font-bold tabular-nums">{p.price_usd ? usd(p.price_usd + p.tax_usd) : "—"}</span>
              <StatusTag status={p.status} />
            </div>
          </button>
          {tab === "historique" && (
            // Ticket de livraison : s'ouvre et lance l'impression (80 / 58 mm ou PDF).
            <button type="button" onClick={() => setTicket({ id: p.id, print: true })} aria-label={`Imprimer le ticket de livraison · ${p.tracking || "colis"}`}
              className="my-2 mr-3 inline-flex min-h-11 shrink-0 items-center gap-1.5 self-center rounded-[3px] border border-[#AEB6C0] px-3 font-bold hover:bg-[#F2F4F6] sm:mr-5">
              <Printer size={16} /><span className="hidden sm:inline">Imprimer</span>
            </button>
          )}
          </div>
        )) : <Empty>{listed.length ? "Aucun colis ne correspond aux filtres." : tab === "colis" ? "Aucun colis en cours." : "Aucun colis remis."}</Empty>)}
        {tab === "colis" && archived.length > 0 && (
          <div className="border-t border-[#D3D8DE]">
            <button type="button" onClick={() => setShowArchived((v) => !v)} className="h-12 w-full px-4 text-left font-bold text-[#5B6675] sm:px-5">{showArchived ? "Masquer" : "Voir"} les colis archivés · {archived.length}</button>
            {showArchived && archived.map((p) => (
              <button key={p.id} type="button" onClick={() => setParcel(p)} className="flex w-full items-center gap-3 border-t border-[#D3D8DE] px-4 py-3 text-left opacity-75 hover:bg-[#F2F4F6] sm:px-5">
                <span className="min-w-0 flex-1"><span className="block truncate font-bold">{p.tracking || "—"}</span><span className="block truncate text-[14px] text-[#5B6675]">{p.content || "—"} · archivé</span></span>
              </button>
            ))}
          </div>
        )}

        {tab === "factures" && (detail.invoices.length ? detail.invoices.map((i) => (
          <div key={i.id} className="flex flex-wrap items-center gap-x-3 gap-y-2.5 border-t border-[#D3D8DE] px-4 py-3 first:border-t-0 sm:flex-nowrap sm:px-5">
            <div className="min-w-0 flex-1">
              <p className="truncate font-bold">{i.invoice_number}</p>
              <p className="text-[14px] text-[#5B6675]">{day(i.created_at)} · {i.package_count} colis · total {usd(i.total_usd)}</p>
            </div>
            {!i.has_pdf ? <span className="shrink-0 text-right font-bold text-[#5B6675]">en attente</span>
              : <span className={cn("shrink-0 text-right font-bold tabular-nums", i.remaining_usd > 0.009 ? "text-[#A3361F]" : "text-[#0B6E4F]")}>{i.remaining_usd > 0.009 ? `reste ${usd(i.remaining_usd)}` : "Payée"}</span>}
            {/* Téléphone : les trois boutons passent sous la facture, son numéro reste lisible en entier. */}
            <div className={cn("flex shrink-0 gap-2 sm:w-auto sm:gap-3", !i.paid && !hasDelivered(i.id) && "w-full")}>
              {i.has_pdf && <button type="button" aria-label={`Ouvrir la facture ${i.invoice_number}`} onClick={() => openSecureDocument("invoice", i.id).catch((e) => notify.error((e as Error).message))}
                className="grid h-11 w-11 shrink-0 place-items-center rounded-[3px] border border-[#AEB6C0] hover:bg-[#F2F4F6]"><FileText size={18} /></button>}
              {!i.paid && !hasDelivered(i.id) && <>
                <button type="button" onClick={() => setEditing(i)} aria-label={`Modifier la facture ${i.invoice_number}`}
                  className={cn(ROW_BUTTON, "hover:bg-[#F2F4F6]")}><Pencil size={16} className="hidden min-[360px]:block" />Modifier</button>
                <button type="button" onClick={() => setUndo({ kind: "invoice", row: i })} aria-label={`Supprimer la facture ${i.invoice_number}`}
                  className={cn(ROW_BUTTON, "text-[#A3361F] hover:bg-red-50")}><X size={16} className="hidden min-[360px]:block" />Supprimer</button>
              </>}
            </div>
          </div>
        )) : <Empty>Aucune facture.</Empty>)}

        {tab === "paiements" && (detail.payments.length ? detail.payments.map((p) => (
          <div key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-2.5 border-t border-[#D3D8DE] px-4 py-3 first:border-t-0 sm:flex-nowrap sm:px-5">
            <div className="min-w-0 flex-1">
              <p className="font-bold [overflow-wrap:anywhere]">{p.method}{p.reference ? ` · ${p.reference}` : ""}</p>
              <p className="text-[14px] text-[#5B6675] sm:truncate">{when(p.created_at)} · {p.invoice_number}{p.received_by ? ` · ${p.received_by}` : ""}</p>
            </div>
            <span className="shrink-0 font-bold tabular-nums text-[#0B6E4F]">{amountIn(p.amount, p.currency)}</span>
            <div className={cn("flex shrink-0 gap-2 sm:w-auto sm:gap-3", p.cancellable && "w-full")}>
              <a href={`/espace-dokasav/recu/${p.id}`} aria-label={`Reçu du paiement ${p.invoice_number}`}
                className={cn(p.cancellable ? ROW_BUTTON : "grid h-11 w-11 place-items-center rounded-[3px] border border-[#AEB6C0]", "hover:bg-[#F2F4F6]")}><ReceiptText size={18} />{p.cancellable && <span className="sm:hidden">Reçu</span>}</a>
              {p.cancellable && <button type="button" aria-label="Annuler ce paiement" onClick={() => setUndo({ kind: "payment", row: p })}
                className={cn(ROW_BUTTON, "text-[#A3361F] hover:bg-red-50")}><X size={18} /><span className="sm:hidden">Annuler</span></button>}
            </div>
          </div>
        )) : <Empty>Aucun paiement.</Empty>)}
      </div>

      {/* Total des colis disponibles : 3 cases jointes, en bas à droite, toujours affiché. */}
      <div className="!mt-2 flex flex-col items-end gap-1">
        <p className="text-[13px] font-semibold text-[#5B6675]">Colis disponibles{activeFiltered ? " · filtrés" : ""}</p>
        <dl className="inline-grid grid-cols-[repeat(3,auto)] rounded-[3px] border border-[#B8BEC6] bg-white">
          {([["Colis", String(dispoTotals.count)], ["Poids", lb(dispoTotals.lbs)], ["Montant", usd(dispoTotals.usd)]] as const).map(([label, value], i) => (
            <div key={label} className={cn("px-3.5 py-2", i > 0 && "border-l border-[#D3D8DE]")}>
              <dt className="text-[13px] text-[#5B6675]">{label}</dt>
              <dd className="whitespace-nowrap text-[17px] font-bold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
        {dispoTotals.unpriced > 0 && <p className="text-[13px] text-[#5B6675]">{dispoTotals.unpriced} sans prix (hors montant)</p>}
      </div>

      {dialog === "deliver" && <DeliverDialog parcels={counter} invoices={detail.invoices} onClose={() => setDialog(null)} onDone={finish} />}
      {dialog === "pay" && <PayDialog invoices={openInvoices} onClose={() => setDialog(null)} onDone={finish} />}
      {dialog === "tax" && <TaxDialog parcels={taxable} onClose={() => setDialog(null)} onDone={finish} />}
      {dialog === "vip" && <VipDialog customerCode={c.customer_code} current={Number(c.vip_price_per_lb) || 0} onClose={() => setDialog(null)} onDone={finish} />}
      {editing && <EditInvoiceDialog invoice={editing} packages={detail.packages} pricePerLb={vip ? Number(c.vip_price_per_lb) : 0}
        onClose={() => setEditing(null)} onDone={async () => { setEditing(null); await finish(); }} />}
      {undo && <UndoDialog undo={undo} onClose={() => setUndo(null)} onDone={async () => { setUndo(null); await finish(); }} />}
      {ticket && <RemiseTicketOverlay key={`${ticket.id}:${ticket.print}`} packageId={ticket.id} autoPrint={ticket.print} onClose={() => setTicket(null)} />}
      {parcel && <ParcelDialog parcel={parcel} onClose={() => setParcel(null)} onTicket={() => setTicket({ id: parcel.id, print: false })} onDone={async () => { setParcel(null); await finish(); }} />}
    </section>
  );
}

/* ───────────────────────── Fiche complète d'un colis ───────────────────────── */

type ParcelFull = {
  id: string; tracking: string; tracking_mcpack: string; tracking_manual: string; guia: string; customer_code: string; customer_name: string;
  content: string; quantity: number; weight: number | null; mcpack_billed_lbs: number | null; fob: number | null;
  status: string; status_mcpack: string; status_changed_at: string | null; timeline: Array<{ status: string; at: string }>;
  created_date: string; created_at: string | null; received_at: string | null; received_method: string;
  verified: boolean; verified_at: string | null; verified_by: string; photo_url: string; photo_at: string | null; photo_by: string;
  conduce: { id: string; number: string; date: string | null; office: string; status: string; linked_at: string | null } | null;
  invoice: { id: string; number: string; created_at: string | null; invoiced_at: string | null; payment_status: string; has_pdf: boolean } | null;
  price_usd: number; tax_usd: number; total_usd: number; price_htg: number; tax_htg: number; total_htg: number;
  special: { kind: string; reason: string; imported_reason: string; price: number | null; source: string } | null;
  bon_remise: { number: string; destination: string; created_at: string | null; received_at: string | null } | null;
  delivered_at: string | null; delivered_by: string; archived: boolean; archived_at: string | null; archived_by: string;
};

/** Date + heure (Haïti). */
const dt = (iso?: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("fr-FR", { timeZone: "America/Port-au-Prince", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(d);
};
const lb = (n: number | null) => n === null ? "" : `${n.toLocaleString("fr-FR", { maximumFractionDigits: 2 })} lb`;

function InfoBlock({ title, rows }: { title: string; rows: Array<[string, ReactNode]> }) {
  return (
    <section className="rounded-[3px] border border-[#D3D8DE]">
      <h3 className="border-b border-[#D3D8DE] bg-[#EEF0F3] px-3 py-1.5 text-[13px] font-semibold text-[#3B4654]">{title}</h3>
      <dl className="divide-y divide-[#E6E9ED]">
        {rows.map(([label, value]) => (
          <div key={label} className="grid grid-cols-[minmax(0,40%)_minmax(0,60%)] gap-3 px-3 py-1.5 text-[14px]">
            <dt className="text-[#5B6675]">{label}</dt>
            <dd className="min-w-0 break-words font-medium">{value === "" || value === null || value === undefined ? <span className="text-[#5B6675]">—</span> : value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function ParcelInfo({ id, onTicket }: { id: string; onTicket?: () => void }) {
  const [p, setP] = useState<ParcelFull | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<{ parcel: ParcelFull }>("GET", `?parcel=${encodeURIComponent(id)}`)
      .then((r) => { if (live) setP(r.parcel); })
      .catch((e) => { if (live) setFailed((e as Error).message); });
    return () => { live = false; };
  }, [id]);
  if (failed) return <p role="alert" className="rounded-[3px] bg-red-50 p-3 font-semibold text-red-800">{failed}</p>;
  if (!p) return <div className="grid place-items-center py-8"><Spinner /></div>;
  const invoiced = Boolean(p.invoice);
  const total = invoiced ? p.total_usd : p.price_usd + p.tax_usd;
  const totalHtg = invoiced ? p.total_htg : p.price_htg + p.tax_htg;
  const link = "font-semibold text-[#0B6E4F] underline underline-offset-2";
  return (
    <div className="space-y-3">
      <InfoBlock title="Colis" rows={[
        ["Numéro de suivi", <span key="t" className="font-mono">{p.tracking}</span>],
        ...(p.tracking_manual && p.tracking_mcpack && p.tracking_manual !== p.tracking_mcpack ? [["Suivi MCPACK", <span key="m" className="font-mono">{p.tracking_mcpack}</span>] as [string, ReactNode]] : []),
        ["Guia (MCPACK)", p.guia ? <span key="g" className="font-mono">{p.guia}</span> : ""],
        ["Client", [p.customer_code, p.customer_name].filter(Boolean).join(" · ")],
        ["Contenu", p.content],
        ["Quantité", String(p.quantity)],
        ["Poids", lb(p.weight)],
        ["Poids facturé MCPACK", lb(p.mcpack_billed_lbs)],
        ["Valeur déclarée (FOB)", p.fob ? usd(p.fob) : ""],
      ]} />
      <InfoBlock title="Statut" rows={[
        ["Statut actuel", <StatusTag key="s" status={p.status} />],
        ["Statut MCPACK", p.status_mcpack],
        ["Dernier changement", dt(p.status_changed_at)],
        ...p.timeline.map((t) => [t.status, dt(t.at)] as [string, ReactNode]),
      ]} />
      <InfoBlock title="Réception" rows={[
        ["Date MCPACK", p.created_date || day(p.created_at)],
        ["Enregistré le", dt(p.created_at)],
        ["Reçu au dépôt", dt(p.received_at)],
        ["Mode de réception", p.received_method],
        ["Vérifié", p.verified ? [dt(p.verified_at), p.verified_by].filter(Boolean).join(" · ") || "Oui" : "Non"],
        ["Photo de preuve", p.photo_url ? <a key="ph" href={p.photo_url} target="_blank" rel="noreferrer" className={link}>Voir la photo{p.photo_at ? ` · ${dt(p.photo_at)}` : ""}</a> : ""],
      ]} />
      <InfoBlock title="Manifeste (conduce)" rows={p.conduce ? [
        ["Numéro", <span key="c" className="font-mono">{p.conduce.number}</span>],
        ["Date", day(p.conduce.date)],
        ["Bureau", p.conduce.office],
        ["Statut", p.conduce.status],
        ["Ajouté au manifeste", dt(p.conduce.linked_at)],
      ] : [["Manifeste", "Pas encore dans un manifeste"]]} />
      <InfoBlock title="Prix" rows={[
        [p.special ? "Prix fixe (colis spécial)" : "Transport", p.special && p.special.price === null && !invoiced ? "À fixer" : usd(p.price_usd)],
        ["Taxe", usd(p.tax_usd)],
        ["Total", p.special && p.special.price === null && !invoiced ? "À fixer" : <b key="tt">{usd(total)}{totalHtg > 0 ? ` · ${htg(totalHtg)}` : ""}</b>],
      ]} />
      {p.special && <InfoBlock title="Colis spécial" rows={[
        ["Type", p.special.kind],
        ["Raison", p.special.reason],
        ["Note MCPACK", p.special.imported_reason],
        ["Prix fixé", p.special.price === null ? "À fixer" : usd(p.special.price)],
      ]} />}
      <InfoBlock title="Facture" rows={p.invoice ? [
        ["Numéro", p.invoice.has_pdf ? <button key="i" type="button" className={link} onClick={() => openSecureDocument("invoice", p.invoice!.id).catch((e) => notify.error((e as Error).message))}>{p.invoice.number}</button> : `${p.invoice.number} (en attente)`],
        ["Facturé le", dt(p.invoice.invoiced_at || p.invoice.created_at)],
        ["Paiement", p.invoice.payment_status],
      ] : [["Facture", "Pas encore facturé"]]} />
      <InfoBlock title="Remise" rows={[
        ["Bordereau de livraison", p.bon_remise ? [p.bon_remise.number, p.bon_remise.destination].filter(Boolean).join(" · ") : ""],
        ["Bordereau reçu", dt(p.bon_remise?.received_at)],
        ["Remis au client le", dt(p.delivered_at)],
        ["Remis par", p.delivered_by],
        ...((p.delivered_at || p.status === "Livré") && onTicket ? [["Ticket de remise", <button key="tk" type="button" onClick={onTicket} className={link}>Voir le ticket</button>] as [string, ReactNode]] : []),
      ]} />
      {p.archived && <InfoBlock title="Archive" rows={[["Archivé le", dt(p.archived_at)], ["Par", p.archived_by]]} />}
    </div>
  );
}

/* ───────────────────────── Manifestes (conduces) ───────────────────────── */

type ConduceRow = { id: string; number: string; date: string | null; office: string; status: string; created_at: string | null; clients: number; count: number; weight: number; weight_all: number; special: number; transit: number; counter: number; invoiced: number; delivered: number };
type ConduceParcel = { id: string; tracking: string; customer_code: string; customer_name: string; content: string; quantity: number; weight: number; status: string; archived: boolean; price_usd: number; tax_usd: number; invoice_number: string; special: boolean; special_kind: string; special_pending: boolean };

/* ───────────────────────── Réclamations ───────────────────────── */

const CLAIM_TONE: Record<ClaimStatus, string> = {
  "En attente": "bg-amber-100 text-amber-900", "Créée": "bg-sky-100 text-sky-900", "Résolue": "bg-emerald-100 text-emerald-800", "Refusée": "bg-red-100 text-red-800",
};
const CLAIM_ACTION: Record<ClaimStatus, string> = { "En attente": "Remettre en attente", "Créée": "Créer la réclamation", "Résolue": "Marquer résolue", "Refusée": "Refuser" };

/** Réclamations des clients Dokasav : chaque information se copie, puis on change le statut. */
function ClaimsView({ onOpenClient, onChanged }: { onOpenClient: (code: string) => void; onChanged: () => void }) {
  const [rows, setRows] = useState<Claim[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [status, setStatus] = useState<"" | ClaimStatus>("");
  useEffect(() => {
    api<{ claims: Claim[] }>("GET", "?claims=1").then((r) => setRows(r.claims)).catch((e) => setFailed((e as Error).message));
  }, []);
  if (failed) return <p role="alert" className="rounded-[3px] border border-red-300 bg-red-50 p-3 font-semibold text-red-800">{failed}</p>;
  if (!rows) return <div className="grid place-items-center rounded-[3px] border border-[#B8BEC6] bg-white py-24"><Spinner /></div>;
  const shown = rows.filter((r) => !status || r.status === status);
  const pending = rows.filter((r) => r.status === "En attente").length;
  const saved = (claim: Claim) => { setRows((prev) => (prev ?? []).map((r) => r.id === claim.id ? claim : r)); onChanged(); };
  return (
    <Panel title="Réclamations" count={pending ? `${pending} en attente` : `${rows.length}`} action={
      <select value={status} onChange={(e) => setStatus(e.target.value as "" | ClaimStatus)} aria-label="Statut"
        className="h-10 rounded-[3px] border border-[#AEB6C0] bg-white px-2.5 text-[14px]">
        <option value="">Tous les statuts</option>
        {CLAIM_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
      </select>}>
      {shown.length ? (
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-0">
            <thead><tr className="text-left text-[13px] text-[#3B4654]">
              <th scope="col" className={TH}>Numéro de suivi</th><th scope="col" className={cn(TH, WIDE)}>Client</th><th scope="col" className={cn(TH, WIDE)}>Transporteur</th>
              <th scope="col" className={cn(TH, WIDE)}>Reçue le</th><th scope="col" className={TH}>Statut</th>
            </tr></thead>
            <tbody>{shown.map((r) => (
              <ClaimRow key={r.id} claim={r} open={openId === r.id} onToggle={() => setOpenId(openId === r.id ? null : r.id)} onOpenClient={onOpenClient} onSaved={saved} />
            ))}</tbody>
          </table>
        </div>
      ) : <Empty>{rows.length ? "Aucune réclamation avec ce statut." : "Aucune réclamation de vos clients pour le moment."}</Empty>}
    </Panel>
  );
}

function ClaimRow({ claim, open, onToggle, onOpenClient, onSaved }: {
  claim: Claim; open: boolean; onToggle: () => void; onOpenClient: (code: string) => void; onSaved: (claim: Claim) => void;
}) {
  const [note, setNote] = useState(claim.staff_note);
  // Nouvelle version (actualisation) : le message affiché suit celui enregistré.
  useEffect(() => setNote(claim.staff_note), [claim.updated_at, claim.staff_note]);
  const [busy, setBusy] = useState<ClaimStatus | null>(null);
  const logo = CARRIERS.find((c) => c.key === claim.carrier)?.logo;
  const fields: Array<[string, string]> = [
    ["Numéro de suivi", claim.tracking_number], ["Description du produit", claim.product_description],
    ["Transporteur", claim.carrier ? carrierName(claim.carrier) : ""], ["Code client", claim.customer_code], ["Nom du client", claim.customer_name],
  ];
  const copy = async (label: string, value: string) => {
    try { await navigator.clipboard.writeText(value); notify.success(`${label} copié`); }
    catch { notify.error("Copie impossible sur ce navigateur."); }
  };
  const run = async (next: ClaimStatus) => {
    setBusy(next);
    try {
      const r = await api<{ claim: Claim }>("POST", "", { action: "set_claim_status", id: claim.id, status: next, note, updated_at: claim.updated_at });
      onSaved(r.claim);
      notify.success(`${claim.customer_code} · ${claim.tracking_number}`, { title: next === claim.status ? "Message enregistré" : `Réclamation ${next === "Créée" ? "créée" : next.toLowerCase()}` });
    } catch (e) { notify.error((e as Error).message, { title: "Statut non enregistré" }); }
    finally { setBusy(null); }
  };
  return (
    <>
      <tr className="even:bg-[#F7F8FA]">
        <th scope="row" className={cn(TD, "text-left font-medium")}>
          <button type="button" onClick={onToggle} aria-expanded={open} className="min-h-[40px] text-left font-mono text-[14px] [overflow-wrap:anywhere] hover:underline">
            {claim.tracking_number}
            <span className={cn(UNDER, "font-[family-name:var(--font-staff)]")}>{claim.customer_code} · {claim.customer_name}</span>
            <span className={cn(UNDER, "font-[family-name:var(--font-staff)]")}>{[claim.carrier && carrierName(claim.carrier), day(claim.created_at)].filter(Boolean).join(" · ")}</span>
          </button>
        </th>
        <td className={cn(TD, WIDE)}><button type="button" onClick={() => onOpenClient(claim.customer_code)} className="min-h-[40px] text-left hover:underline"><span className="block font-mono text-[13px]">{claim.customer_code}</span><span className="block text-[13px] text-[#5B6675]">{claim.customer_name}</span></button></td>
        <td className={cn(TD, WIDE, "text-[14px]")}>{claim.carrier ? carrierName(claim.carrier) : <span className="text-[#9AA3AF]">—</span>}</td>
        <td className={cn(TD, WIDE, "whitespace-nowrap text-[14px]")}>{day(claim.created_at)}</td>
        <td className={TD}><span className={cn("inline-block whitespace-nowrap rounded-[3px] px-2.5 py-0.5 text-[13px] font-bold", CLAIM_TONE[claim.status])}>{claim.status}</span></td>
      </tr>
      {open && (
        <tr><td colSpan={5} className="border-b border-[#D3D8DE] bg-[#F2F4F6] p-3 sm:p-4">
          <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_300px]">
            <dl className="divide-y divide-[#D3D8DE] rounded-[3px] border border-[#B8BEC6] bg-white">
              {fields.map(([label, value]) => (
                <div key={label} className="flex items-start gap-3 px-3 py-2.5">
                  <dt className="w-32 shrink-0 pt-0.5 text-[13px] font-semibold text-[#5B6675] sm:w-40">{label}</dt>
                  <dd className={cn("min-w-0 flex-1 whitespace-pre-line [overflow-wrap:anywhere] text-[14px]", label === "Numéro de suivi" && "font-mono font-bold")}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {label === "Transporteur" && logo && <img src={logo} alt="" className="mr-2 inline h-5 w-auto align-middle" />}
                    {value || <span className="text-[#9AA3AF]">Non précisé</span>}
                  </dd>
                  {value && <button type="button" onClick={() => void copy(label, value)} aria-label={`Copier : ${label}`} title="Copier"
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-[3px] border border-[#AEB6C0] bg-[#F7F8FA] hover:bg-[#ECEEF1]"><Copy size={15} /></button>}
                </div>
              ))}
            </dl>
            <div className="space-y-2.5 rounded-[3px] border border-[#B8BEC6] bg-white p-3">
              <label className="block text-[13px] font-semibold text-[#3B4654]">Message au client (facultatif)
                <textarea value={note} maxLength={600} onChange={(e) => setNote(e.target.value)} placeholder="Ex. Dossier ouvert chez Amazon."
                  className="mt-1 block min-h-[80px] w-full resize-y rounded-[3px] border border-[#AEB6C0] px-2.5 py-2 text-[14px] font-normal" />
              </label>
              {note.trim() !== claim.staff_note.trim() && <button type="button" disabled={busy !== null} onClick={() => void run(claim.status)}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-[3px] border border-[#0B6E4F] bg-white text-[14px] font-semibold text-[#0B6E4F] hover:bg-[#E7F2EE] disabled:opacity-50">
                {busy === claim.status ? <Spinner size={15} /> : null}Enregistrer le message
              </button>}
              {CLAIM_STATUSES.filter((s) => s !== claim.status).map((s) => (
                <button key={s} type="button" disabled={busy !== null} onClick={() => void run(s)}
                  className={cn("flex h-11 w-full items-center justify-center gap-2 rounded-[3px] text-[14px] font-semibold disabled:opacity-50",
                    s === "Créée" ? "bg-[#0B6E4F] text-white hover:bg-[#09593F]" : "border border-[#AEB6C0] bg-[#F7F8FA] hover:bg-[#ECEEF1]", s === "Refusée" && "text-red-800")}>
                  {busy === s ? <Spinner size={15} /> : null}{CLAIM_ACTION[s]}
                </button>
              ))}
              {claim.handled_by && <p className="text-[12px] text-[#5B6675]">Dernier changement : {claim.handled_by}{claim.handled_at ? ` · ${day(claim.handled_at)}` : ""}</p>}
            </div>
          </div>
        </td></tr>
      )}
    </>
  );
}

function ManifestsView({ onOpenClient }: { onOpenClient: (code: string) => void }) {
  const [rows, setRows] = useState<ConduceRow[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    api<{ conduces: ConduceRow[]; truncated?: boolean }>("GET", "?conduces=1").then((r) => { setRows(r.conduces); setTruncated(Boolean(r.truncated)); }).catch((e) => setFailed((e as Error).message));
  }, []);
  if (openId) return <ConduceView id={openId} onBack={() => setOpenId(null)} onOpenClient={onOpenClient} />;
  if (failed) return <p role="alert" className="rounded-[3px] border border-red-300 bg-red-50 p-3 font-semibold text-red-800">{failed}</p>;
  if (!rows) return <div className="grid place-items-center rounded-[3px] border border-[#B8BEC6] bg-white py-24"><Spinner /></div>;
  const shown = rows.filter((r) => !q.trim() || [r.number, r.office, r.status].some((v) => v.toLowerCase().includes(q.trim().toLowerCase())));
  return (
    <Panel title="Manifestes" count={`${rows.length} avec des colis Dokasav`} action={
      <label className="flex h-10 items-center gap-2 rounded-[3px] border border-[#AEB6C0] px-2.5">
        <Search size={15} className="text-[#5B6675]" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Numéro de manifeste" aria-label="Chercher un manifeste" className="w-44 bg-transparent text-[14px] outline-none" />
      </label>}>
      {truncated && <p role="status" className="border-b border-[#D3D8DE] bg-amber-50 px-3 py-2 text-[14px] font-medium text-amber-900">Liste très longue : les plus anciens manifestes peuvent manquer.</p>}
      {shown.length ? (
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-0 tabular-nums sm:min-w-[740px]">
            <thead><tr className="text-left text-[13px] text-[#3B4654]">
              <th scope="col" className={TH}>Manifeste</th><th scope="col" className={cn(TH, WIDE)}>Date</th><th scope="col" className={cn(TH, WIDE)}>Bureau</th>
              <th scope="col" className={cn(TH, WIDE, "text-right")}>Clients</th><th scope="col" className={cn(TH, "text-right")}>Colis</th><th scope="col" className={cn(TH, "text-right")}>Poids</th>
              <th scope="col" className={cn(TH, WIDE, "text-right")}>En route</th><th scope="col" className={cn(TH, WIDE, "text-right")}>Au comptoir</th><th scope="col" className={cn(TH, WIDE, "text-right")}>Facturés</th><th scope="col" className={cn(TH, WIDE, "text-right")}>Remis</th>
            </tr></thead>
            <tbody>{shown.map((r) => (
              <tr key={r.id} className="even:bg-[#F7F8FA]">
                <th scope="row" className={cn(TD, "text-left font-medium")}><button type="button" onClick={() => setOpenId(r.id)} className="min-h-[40px] text-left font-mono hover:underline">{r.number}<span className={cn(UNDER, "font-[family-name:var(--font-staff)]")}>{[day(r.date || r.created_at), r.office, `${r.clients} client${r.clients > 1 ? "s" : ""}`].filter(Boolean).join(" · ")}</span><span className={cn(UNDER, "font-[family-name:var(--font-staff)]")}>{[r.transit && `${r.transit} en route`, r.counter && `${r.counter} au comptoir`, r.invoiced && `${r.invoiced} facturé${r.invoiced > 1 ? "s" : ""}`, r.delivered && `${r.delivered} remis`].filter(Boolean).join(" · ")}</span></button></th>
                <td className={cn(TD, WIDE)}>{day(r.date || r.created_at)}</td>
                <td className={cn(TD, WIDE, "text-[14px]")}>{r.office || "—"}</td>
                <td className={cn(TD, WIDE, "text-right")}>{r.clients}</td>
                <td className={cn(TD, "text-right font-semibold")}>{r.count}{r.special ? <span className="ml-1 text-[12px] font-medium text-amber-800">({r.special} spéc.)</span> : null}</td>
                <td className={cn(TD, "whitespace-nowrap text-right")}>{lb(r.weight_all)}</td>
                <td className={cn(TD, WIDE, "text-right")}>{r.transit || "·"}</td>
                <td className={cn(TD, WIDE, "text-right")}>{r.counter || "·"}</td>
                <td className={cn(TD, WIDE, "text-right")}>{r.invoiced || "·"}</td>
                <td className={cn(TD, WIDE, "text-right")}>{r.delivered || "·"}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      ) : <Empty>{rows.length ? "Aucun manifeste ne correspond." : "Aucun manifeste ne contient encore de colis Dokasav."}</Empty>}
    </Panel>
  );
}

function ConduceView({ id, onBack, onOpenClient }: { id: string; onBack: () => void; onOpenClient: (code: string) => void }) {
  const [data, setData] = useState<{ conduce: ConduceRow & { updated_at: string | null }; parcels: ConduceParcel[] } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [parcel, setParcel] = useState<ConduceParcel | null>(null);
  const [ticket, setTicket] = useState<string | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    api<{ conduce: ConduceRow & { updated_at: string | null }; parcels: ConduceParcel[] }>("GET", `?conduce=${encodeURIComponent(id)}`)
      .then(setData).catch((e) => setFailed((e as Error).message));
  }, [id]);
  const back = <button type="button" className="inline-flex h-10 items-center gap-2 rounded-[3px] px-1 font-semibold" onClick={onBack}><ArrowLeft size={17} /> Tous les manifestes</button>;
  if (failed) return <div className="space-y-3">{back}<p role="alert" className="rounded-[3px] border border-red-300 bg-red-50 p-3 font-semibold text-red-800">{failed}</p></div>;
  if (!data) return <div className="grid place-items-center rounded-[3px] border border-[#B8BEC6] bg-white py-24"><Spinner /></div>;
  const c = data.conduce;
  const needle = q.trim().toLowerCase();
  const shown = data.parcels.filter((p) => !needle || [p.tracking, p.customer_code, p.customer_name, p.content].some((v) => v.toLowerCase().includes(needle)));
  return (
    <section className="space-y-4">
      {back}
      <div className="rounded-[3px] border border-[#B8BEC6] bg-white p-4">
        <h2 className="text-[22px] font-semibold">Manifeste <span className="font-mono">{c.number}</span></h2>
        <p className="text-[14px] text-[#5B6675]">{[day(c.date || c.created_at), c.office, c.status].filter(Boolean).join(" · ")}{c.updated_at ? ` · mis à jour ${dt(c.updated_at)}` : ""}</p>
        <p className="mt-1 text-[13px] text-[#5B6675]">Seuls les colis des clients Dokasav sont affichés.</p>
        <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4 xl:grid-cols-8">
          {([["Colis Dokasav", String(c.count)], ["Clients", String(c.clients)], ["Poids total", lb(c.weight_all) || "0 lb"], ["Poids facturable", lb(c.weight) || "0 lb"], ["Colis spéciaux", String(c.special)], ["En route", String(c.transit)], ["Au comptoir", String(c.counter + c.invoiced)], ["Remis", String(c.delivered)]] as const).map(([label, value]) => (
            <div key={label} className="rounded-[3px] border border-[#D3D8DE] px-3 py-2">
              <span className="block text-[13px] text-[#5B6675]">{label}</span>
              <span className="block text-[20px] font-bold tabular-nums">{value}</span>
            </div>
          ))}
        </div>
        {c.special > 0 && <p className="mt-2 text-[13px] text-[#5B6675]">Poids facturable : sans les colis spéciaux (ils ont un prix fixe).</p>}
      </div>
      <Panel title="Colis" count={`${shown.length} sur ${data.parcels.length}`} action={
        <label className="flex h-10 items-center gap-2 rounded-[3px] border border-[#AEB6C0] px-2.5">
          <Search size={15} className="text-[#5B6675]" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Suivi, client, contenu" aria-label="Chercher un colis du manifeste" className="w-48 bg-transparent text-[14px] outline-none" />
        </label>}>
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-0 tabular-nums sm:min-w-[860px]">
            <thead><tr className="text-left text-[13px] text-[#3B4654]">
              <th scope="col" className={TH}>Suivi</th><th scope="col" className={cn(TH, WIDE)}>Client</th><th scope="col" className={cn(TH, WIDE)}>Contenu</th>
              <th scope="col" className={cn(TH, WIDE, "text-right")}>Qté</th><th scope="col" className={cn(TH, WIDE, "text-right")}>Poids</th><th scope="col" className={TH}>Statut</th>
              <th scope="col" className={cn(TH, "text-right")}>Prix + taxe</th><th scope="col" className={cn(TH, WIDE)}>Facture</th>
            </tr></thead>
            <tbody>{shown.map((p) => (
              <tr key={p.id} className={cn("even:bg-[#F7F8FA]", p.archived && "opacity-60")}>
                <th scope="row" className={cn(TD, "text-left font-medium")}><button type="button" onClick={() => setParcel(p)} className="min-h-[40px] text-left font-mono text-[14px] [overflow-wrap:anywhere] hover:underline">{p.tracking || "—"}<span className={cn(UNDER, "font-[family-name:var(--font-staff)]")}>{p.customer_code} · {p.customer_name}</span><span className={cn(UNDER, "font-[family-name:var(--font-staff)]")}>{[p.content, p.quantity > 1 && `Qté ${p.quantity}`, p.weight ? lb(p.weight) : "", p.special && "Spécial", p.invoice_number && `Facture ${p.invoice_number}`, p.archived && "archivé"].filter(Boolean).join(" · ")}</span></button></th>
                <td className={cn(TD, WIDE)}><button type="button" onClick={() => onOpenClient(p.customer_code)} className="min-h-[40px] text-left hover:underline"><span className="block font-mono text-[13px]">{p.customer_code}</span><span className="block text-[13px] text-[#5B6675]">{p.customer_name}</span></button></td>
                <td className={cn(TD, WIDE, "max-w-[240px] text-[14px]")}>{p.content || "—"}{p.special && <span className="ml-1 rounded-[3px] bg-amber-100 px-1.5 text-[12px] font-semibold text-amber-900">Spécial{p.special_kind ? ` · ${p.special_kind}` : ""}</span>}{p.archived && <span className="ml-1 text-[12px] text-[#5B6675]">archivé</span>}</td>
                <td className={cn(TD, WIDE, "text-right")}>{p.quantity}</td>
                <td className={cn(TD, WIDE, "text-right")}>{p.weight ? lb(p.weight) : "—"}</td>
                <td className={TD}><StatusTag status={p.status} /></td>
                <td className={cn(TD, "text-right font-semibold")}>{p.special_pending ? <span className="text-amber-800">à fixer</span> : p.price_usd + p.tax_usd > 0 ? usd(p.price_usd + p.tax_usd) : "—"}</td>
                <td className={cn(TD, WIDE, "font-mono text-[13px]")}>{p.invoice_number || "—"}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </Panel>
      {parcel && (
        <Modal title={parcel.tracking || "Colis"} onClose={() => setParcel(null)} footer={<>
          <button type="button" onClick={() => { const code = parcel.customer_code; setParcel(null); onOpenClient(code); }} className="h-12 flex-1 rounded-[3px] bg-[#0B6E4F] font-semibold text-white hover:bg-[#09593F]">Ouvrir le client</button>
          <button type="button" onClick={() => setParcel(null)} className="h-12 flex-1 rounded-[3px] border border-[#AEB6C0] font-semibold">Fermer</button>
        </>}>
          <ParcelInfo id={parcel.id} onTicket={() => setTicket(parcel.id)} />
        </Modal>
      )}
      {ticket && <RemiseTicketOverlay packageId={ticket} onClose={() => setTicket(null)} />}
    </section>
  );
}

/* ───────────────────────── Rapports ───────────────────────── */

const monthName = (key: string) => {
  const [y, m] = key.split("-").map(Number);
  return new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, 15)));
};
const dayName = (key: string, opts: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" }) => {
  const [y, m, d] = key.split("-").map(Number);
  return new Intl.DateTimeFormat("fr-FR", { ...opts, timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d, 12)));
};
/** « 12 500 HTG + $40,00 » — ce qui a vraiment été reçu, dans chaque devise. */
/** Date + heure (Haïti) pour le journal. */
const stamp = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("fr-FR", { timeZone: "America/Port-au-Prince", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(d);
};
const received = (b: Bucket) => [b.htg > 0 && htg(b.htg), b.usd > 0 && usd(b.usd)].filter(Boolean).join(" + ") || "—";

const periodCash = (t: Partial<PeriodTotals>) => [t.cash_htg ? htg(t.cash_htg) : "", t.cash_usd ? usd(t.cash_usd) : ""].filter(Boolean).join(" + ") || "—";

/**
 * Période en cours du rapport Dokasav et remise à zéro (compte principal seulement).
 * La période fermée part dans l'historique avec ses totaux ; rien n'est supprimé
 * et les rapports de STANDA ne changent pas.
 */
function PeriodPanel({ period, resets, canReset, onDone }: { period: PeriodTotals & { start: string | null }; resets: ReportReset[]; canReset: boolean; onDone: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showPast, setShowPast] = useState(false);
  const reset = async () => {
    setBusy(true);
    try {
      await api("POST", "", { action: "reset_report", expected_start: period.start });
      notify.success("La période fermée est gardée dans l’historique.", { title: "Rapport remis à zéro" });
      setConfirming(false);
      await onDone();
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  const summary = `${period.payments} paiement${period.payments > 1 ? "s" : ""} · ${period.delivered} colis remis`;
  return (
    <Panel title="Période en cours" count={period.start ? `depuis le ${stamp(period.start)}` : "depuis le début du suivi"}
      action={canReset && !confirming ? <button type="button" onClick={() => setConfirming(true)} className="h-9 rounded-[3px] border border-[#0B6E4F] bg-white px-3 text-[14px] font-bold text-[#0B6E4F] hover:bg-[#E7F2EE]">Remettre à zéro</button> : undefined}>
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 px-4 py-3 sm:px-5">
        <p className="text-[24px] font-bold tabular-nums">{usd(period.received_usd)}</p>
        <p className="text-[14px] text-[#5B6675]">{periodCash(period)} · {summary}</p>
      </div>
      {confirming && <div className="border-t border-[#D3D8DE] bg-[#FFF8E6] px-4 py-3 sm:px-5">
        <p className="text-[15px] font-bold">Remettre le rapport à zéro ? La période en cours ({usd(period.received_usd)} · {summary}) sera gardée dans l’historique.</p>
        <p className="mt-1 text-[14px] text-[#5B6675]">Aucun paiement, reçu, facture ni solde client n’est supprimé. Les rapports de STANDA ne changent pas.</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => void reset()} className="inline-flex h-11 items-center gap-2 rounded-[3px] bg-[#0B6E4F] px-4 font-bold text-white disabled:opacity-60">{busy && <Spinner size={16} />}{busy ? "Remise à zéro…" : "Confirmer"}</button>
          <button type="button" disabled={busy} onClick={() => setConfirming(false)} className="h-11 rounded-[3px] border border-[#AEB6C0] bg-white px-4 font-bold">Annuler</button>
        </div>
      </div>}
      {resets.length > 0 && <div className="border-t border-[#D3D8DE]">
        <button type="button" aria-expanded={showPast} onClick={() => setShowPast((v) => !v)} className="w-full px-4 py-2.5 text-left text-[14px] font-bold text-[#0B6E4F] hover:bg-[#F4F6F8] sm:px-5">{showPast ? "Masquer" : "Voir"} les périodes précédentes ({resets.length})</button>
        {showPast && <div className="overflow-x-auto"><table className="w-full text-left text-[14px] sm:min-w-[560px]">
          <thead><tr><th className={TH}>Période</th><th className={cn(TH, "text-right")}>Total ≈ USD</th><th className={cn(TH, WIDE)}>Reçu</th><th className={cn(TH, WIDE)}>Par</th></tr></thead>
          <tbody>{resets.map((r) => (
            <tr key={r.id}>
              <td className={TD}>{r.period_start ? stamp(r.period_start) : "Début"} → {stamp(r.reset_at)}<span className={UNDER}>{[periodCash(r.totals), r.reset_by].filter(Boolean).join(" · ")}</span></td>
              <td className={cn(TD, "text-right font-bold tabular-nums")}>{usd(r.totals.received_usd ?? 0)}</td>
              <td className={cn(TD, WIDE, "text-[#5B6675]")}>{periodCash(r.totals)}{r.totals.payments !== undefined ? ` · ${r.totals.payments} paiement${(r.totals.payments ?? 0) > 1 ? "s" : ""}` : ""}{r.totals.delivered !== undefined ? ` · ${r.totals.delivered} colis` : ""}</td>
              <td className={cn(TD, WIDE)}>{r.reset_by.replace(/\s*·\s*Dokasav$/i, "") || "—"}</td>
            </tr>))}</tbody>
        </table></div>}
      </div>}
    </Panel>
  );
}

function ReportView({ onOpenClient }: { onOpenClient: (code: string) => void }) {
  const [report, setReport] = useState<Report | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const load = useCallback(async () => {
    try { setReport(await api<Report>("GET", "?report=1")); setFailed(null); }
    catch (e) { setFailed((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (!report) return (
    <div className="grid place-items-center gap-4 rounded-[3px] border border-[#B8BEC6] bg-white px-4 py-20 text-center">
      {failed ? <><p className="font-semibold text-red-800">{failed}</p>
        <button type="button" onClick={() => { setFailed(null); void load(); }} className="h-11 rounded-[3px] bg-[#0B6E4F] px-4 font-bold text-white">Réessayer</button></> : <Spinner />}
    </div>
  );
  const todayRow = report.days[report.days.length - 1];
  const balance = report.balance_usd ?? 0;
  const [thisMonth, lastMonth] = report.months;
  const q = filter.trim().toLowerCase();
  const history = q ? report.history.filter((h) => [h.action, h.details, h.ref, h.customer_code, h.by].some((v) => v.toLowerCase().includes(q))) : report.history;

  return (
    <section className="space-y-5">
      {report.start_label && <p className="rounded-[3px] bg-white px-4 py-3 text-[14px] font-semibold text-[#5B6675]">Chiffres à partir des colis entrés en conduce depuis le {report.start_label}.</p>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Aujourd’hui" value={usd(todayRow?.total_usd ?? 0)} sub={todayRow?.count ? `${received(todayRow)} · ${todayRow.count} paiement${todayRow.count > 1 ? "s" : ""}` : "Aucun paiement"} />
        <Stat label={thisMonth ? `En ${monthName(thisMonth.key).split(" ")[0]}` : "Ce mois"} value={usd(thisMonth?.total_usd ?? 0)} sub={thisMonth ? `${thisMonth.delivered} colis remis` : ""} />
        <Stat label={lastMonth ? `En ${monthName(lastMonth.key).split(" ")[0]}` : "Mois dernier"} value={usd(lastMonth?.total_usd ?? 0)} sub={lastMonth ? `${lastMonth.delivered} colis remis` : ""} />
        <Stat label="À recevoir" value={balance > 0.01 ? usd(balance) : "À jour"} tone={balance > 0.01 ? "text-[#A3361F]" : "text-[#0B6E4F]"} sub="Factures non payées" />
      </div>

      {report.period && <PeriodPanel period={report.period} resets={report.resets ?? []} canReset={!!report.can_reset} onDone={load} />}

      <Panel title="Argent reçu · 30 derniers jours">
        <DayChart days={report.days} />
      </Panel>

      <Panel title="Par mois">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[15px] sm:min-w-[520px]">
            <thead className="text-[13px] uppercase tracking-wide text-[#5B6675]">
              <tr><th className="px-4 py-2 sm:px-5">Mois</th><th className={cn(WIDE, "px-2 py-2")}>Reçu</th><th className="px-2 py-2 text-right">Total ≈ USD</th><th className={cn(WIDE, "px-2 py-2 text-right")}>Paiements</th><th className="px-4 py-2 text-right sm:px-5">Colis remis</th></tr>
            </thead>
            <tbody>
              {report.months.map((m) => (
                <tr key={m.key} className="border-t border-[#D3D8DE]">
                  <td className="px-4 py-3 font-bold sm:px-5"><span className="capitalize">{monthName(m.key)}</span><span className={UNDER}>{[received(m), m.count ? `${m.count} paiement${m.count > 1 ? "s" : ""}` : ""].filter(Boolean).join(" · ")}</span></td>
                  <td className={cn(WIDE, "px-2 py-3 text-[#5B6675]")}>{received(m)}</td>
                  <td className="px-2 py-3 text-right font-bold tabular-nums">{m.total_usd ? usd(m.total_usd) : "—"}</td>
                  <td className={cn(WIDE, "px-2 py-3 text-right tabular-nums")}>{m.count || "—"}</td>
                  <td className="px-4 py-3 text-right tabular-nums sm:px-5">{m.delivered || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title={`Historique Dokasav · ${report.history.length} dernières actions`}>
        <div className="border-b border-[#D3D8DE] px-4 py-3 sm:px-5">
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filtrer : facture, client, action…" aria-label="Filtrer l’historique"
            className="h-11 w-full rounded-[3px] border border-[#AEB6C0] px-3 text-[16px] outline-none focus:border-[#0B6E4F] sm:max-w-sm" />
        </div>
        {history.length ? history.map((h) => (
          <div key={h.id} className="flex items-start gap-3 border-t border-[#D3D8DE] px-4 py-3 first:border-t-0 sm:px-5">
            <div className="min-w-0 flex-1">
              <p className="font-bold">{h.action}</p>
              <p className="break-words text-[14px] text-[#5B6675]">{h.details || h.ref}</p>
              <p className="text-[13px] text-[#5B6675]">{stamp(h.created_at)}{h.by ? ` · ${h.by}` : ""}</p>
            </div>
            {h.customer_code && <button type="button" onClick={() => onOpenClient(h.customer_code)} className="h-11 shrink-0 rounded-[3px] border border-[#AEB6C0] px-3 font-bold hover:bg-[#F2F4F6]">{h.customer_code}</button>}
          </div>
        )) : <Empty>{q ? "Aucune action ne correspond." : "Aucune action enregistrée."}</Empty>}
      </Panel>
    </section>
  );
}

function Stat({ label, value, sub, tone = "text-[#1D2733]" }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded-[3px] border border-[#B8BEC6] bg-white p-4">
      <p className="text-[14px] font-semibold text-[#5B6675]">{label}</p>
      <p className={cn("mt-1 text-[22px] font-bold tabular-nums sm:text-[24px]", tone)}>{value}</p>
      {sub && <p className="mt-0.5 text-[13px] text-[#5B6675]">{sub}</p>}
    </div>
  );
}

/** Barres simples (une seule série) : survol ou toucher = détail du jour ; tableau disponible dessous. */
function DayChart({ days }: { days: Bucket[] }) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(...days.map((d) => d.total_usd), 0);
  const top = max > 0 ? Math.ceil(max / 10) * 10 : 10;
  const shown = active !== null ? days[active] : null;
  const total = days.reduce((t, d) => t + d.total_usd, 0);
  return (
    <div className="px-4 pb-4 pt-3 sm:px-5">
      <p className="min-h-[44px] text-[15px]">
        {shown ? <><b className="capitalize">{dayName(shown.key, { weekday: "long", day: "numeric", month: "long" })}</b> · <b className="tabular-nums">{usd(shown.total_usd)}</b><span className="block text-[14px] text-[#5B6675]">{shown.count ? `${received(shown)} · ${shown.count} paiement${shown.count > 1 ? "s" : ""}` : "Aucun paiement"}{shown.delivered ? ` · ${shown.delivered} colis remis` : ""}</span></>
          : <><b className="tabular-nums">{usd(total)}</b> en 30 jours<span className="block text-[14px] text-[#5B6675]">Touchez une barre pour le détail du jour.</span></>}
      </p>
      <div className="relative mt-2 h-44 touch-pan-y sm:h-52" onMouseLeave={() => setActive(null)}
        onPointerDown={(e) => { const r = e.currentTarget.getBoundingClientRect(); setActive(Math.min(days.length - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * days.length)))); }}>
        <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-[#E3E7F0]" />
        <span className="pointer-events-none absolute right-0 top-1 z-10 rounded bg-white/85 px-1 text-[12px] tabular-nums text-[#5B6675]">{usd(top)}</span>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 border-t border-[#C9D0DE]" />
        <div className="absolute inset-0 flex items-end gap-[2px]">
          {days.map((d, i) => (
            <button key={d.key} type="button" onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onClick={() => setActive(i)}
              aria-label={`${dayName(d.key, { day: "numeric", month: "long" })} : ${usd(d.total_usd)}`}
              className="flex h-full flex-1 items-end outline-none focus-visible:ring-2 focus-visible:ring-[#0B6E4F]">
              <span className={cn("block w-full rounded-t-[2px]", active === i ? "bg-[#0B6E4F]" : "bg-[#AEB6C0]")}
                style={{ height: d.total_usd > 0 ? `max(3px, ${(d.total_usd / top) * 100}%)` : "0" }} />
            </button>
          ))}
        </div>
      </div>
      <div className="mt-1.5 flex gap-[2px] text-[12px] text-[#5B6675]" aria-hidden="true">
        {days.map((d, i) => <span key={d.key} className={cn("relative h-4 flex-1", i === days.length - 1 && "text-right")}>
          {(i === 0 || i === 10 || i === 20 || i === days.length - 1) && <span className={cn("absolute top-0 whitespace-nowrap", i === days.length - 1 ? "right-0" : i === 0 ? "left-0" : "left-1/2 -translate-x-1/2")}>{i === days.length - 1 ? "Auj." : dayName(d.key)}</span>}
        </span>)}
      </div>
      <details className="mt-3">
        <summary className="inline-flex h-11 cursor-pointer items-center font-bold underline underline-offset-2">Voir en tableau</summary>
        <table className="mt-1 w-full text-[14px]">
          <tbody>
            {[...days].reverse().map((d) => (
              <tr key={d.key} className="border-t border-[#D3D8DE]">
                <td className="py-2 capitalize">{dayName(d.key, { weekday: "short", day: "numeric", month: "short" })}</td>
                <td className="py-2 text-[#5B6675]">{received(d)}</td>
                <td className="py-2 text-right font-bold tabular-nums">{d.total_usd ? usd(d.total_usd) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

/* ───────────────────────── Réglages ───────────────────────── */

type SettingsSection = "brand" | "rate" | "villes" | "accounts";

/** Groupe de la liste des réglages : titre en petites capitales, cadre gris à coins droits. */
function SetGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="px-0.5 pb-1.5 text-[12.5px] font-bold uppercase tracking-[.04em] text-[#5B6675]">{title}</h2>
      <div className="overflow-hidden rounded-[3px] border border-[#B8BEC6] bg-white">{children}</div>
    </section>
  );
}

function SetRow({ icon, title, sub, value, section, onClick }: { icon: ReactNode; title: string; sub?: string; value?: ReactNode; section: SettingsSection; onClick: () => void }) {
  return (
    <button type="button" data-set-section={section} onClick={onClick} className="flex min-h-[52px] w-full items-center gap-3 border-t border-[#ECEEF1] px-3.5 py-2 text-left transition first:border-t-0 hover:bg-[#F7F8FA]">
      <span className="shrink-0 text-[#0B6E4F]">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-semibold">{title}</span>
        {sub && <span className="block truncate text-[13px] text-[#5B6675]">{sub}</span>}
      </span>
      {value != null && <span className="shrink-0 text-[13px] text-[#5B6675]">{value}</span>}
      <ChevronRight size={17} className="shrink-0 text-[#AEB6C0]" />
    </button>
  );
}

function SetCount({ n }: { n: number }) {
  return <span className="rounded-[3px] bg-[#ECEEF1] px-1.5 py-0.5 text-[12px] font-bold text-[#3B4654]">{n}</span>;
}

const fieldClass = "h-12 w-full rounded-[3px] border border-[#AEB6C0] bg-white px-3 text-[16px] outline-none focus:border-[#0B6E4F]";
const areaClass = "w-full rounded-[3px] border border-[#AEB6C0] bg-white px-3 py-2.5 text-[15px] outline-none focus:border-[#0B6E4F]";

function SettingsView() {
  const [data, setData] = useState<SettingsData | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [brand, setBrand] = useState<DokasavBrand | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ kind: "new" } | { kind: "password"; account: Account } | { kind: "ville"; ville?: Ville } | null>(null);
  const [rate, setRate] = useState("");
  const [section, setSection] = useState<SettingsSection | null>(null);
  // Après une action, seul le formulaire concerné est remis à jour : une saisie en cours ailleurs est gardée.
  const load = useCallback(async (reset: "all" | "brand" | "rate" | "none" = "all") => {
    try {
      const json = await api<SettingsData>("GET", "?settings=1");
      setData(json); setBrand((b) => (reset === "all" || reset === "brand" || !b ? json.brand : b));
      if (reset === "all" || reset === "rate") setRate(json.rates.own ? String(json.rates.own).replace(".", ",") : ""); setFailed(null);
    }
    catch (e) { setFailed((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (key: string, body: Record<string, unknown>, done: string) => {
    setBusy(key);
    try { await api("POST", "", body); notify.success(done); await load(key === "brand" || key === "rate" ? key : "none"); return true; }
    catch (e) { notify.error((e as Error).message); return false; }
    finally { setBusy(null); }
  };

  if (!data || !brand) return (
    <div className="grid place-items-center gap-4 rounded-[3px] border border-[#B8BEC6] bg-white px-4 py-20 text-center">
      {failed ? <><p className="font-semibold text-red-800">{failed}</p>
        <button type="button" onClick={() => { setFailed(null); void load(); }} className="h-11 rounded-[3px] bg-[#0B6E4F] px-4 font-bold text-white">Réessayer</button></> : <Spinner />}
    </div>
  );
  const set = (k: keyof DokasavBrand) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setBrand({ ...brand, [k]: e.target.value });
  const changed = JSON.stringify(brand) !== JSON.stringify(data.brand);

  // Le focus suit la navigation : bouton « Réglages » à l'ouverture, ligne d'origine au retour.
  const open = (next: SettingsSection | null) => {
    const from = section;
    setSection(next); window.scrollTo({ top: 0 });
    window.requestAnimationFrame(() => {
      const target = next ? document.getElementById("dk-settings-back") : document.querySelector<HTMLElement>(`[data-set-section="${from}"]`);
      target?.focus();
    });
  };
  const toggleNotify = () => void run("notify", { action: "save_notify", enabled: !data.notify_enabled }, data.notify_enabled ? "Messages automatiques désactivés" : "Messages automatiques activés");

  return (
    <section className="space-y-4">
      {section === null ? <>
        <SetGroup title="Documents">
          <SetRow icon={<FileText size={18} />} title="Factures, reçus et tickets" sub="Téléphone, adresse, bas de page" section="brand" onClick={() => open("brand")} />
        </SetGroup>
        <SetGroup title="Argent">
          <SetRow icon={<Wallet size={18} />} title="Taux du dollar" value={data.rates.own ? `${data.rates.own.toLocaleString("fr-FR")} HTG` : "Taux STANDA"} section="rate" onClick={() => open("rate")} />
        </SetGroup>
        <SetGroup title="Clients">
          <SetRow icon={<MapPin size={18} />} title="Villes Dokasav" value={<SetCount n={data.villes.length} />} section="villes" onClick={() => open("villes")} />
          <div className="flex min-h-[52px] items-center gap-3 border-t border-[#ECEEF1] px-3.5 py-2">
            <Mail size={18} className="shrink-0 text-[#0B6E4F]" />
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-semibold">Messages automatiques</span>
              <span className="block text-[13px] text-[#5B6675]">Colis reçu à Miami, colis disponible</span>
            </span>
            <button type="button" role="switch" aria-checked={data.notify_enabled} aria-label="Messages automatiques aux clients" disabled={busy !== null} onClick={toggleNotify}
              className={cn("relative h-9 w-16 shrink-0 rounded-full outline-none transition focus-visible:ring-2 focus-visible:ring-[#0B6E4F] focus-visible:ring-offset-2 disabled:opacity-50", data.notify_enabled ? "bg-[#0B6E4F]" : "bg-[#C9D0DE]")}>
              <span className={cn("switch-knob absolute top-1 h-7 w-7 rounded-full bg-white shadow transition-all", data.notify_enabled ? "left-[32px]" : "left-1")} />
            </button>
          </div>
        </SetGroup>
        <SetGroup title="Équipe">
          <SetRow icon={<Users size={18} />} title="Comptes Dokasav" value={<SetCount n={data.accounts.length} />} section="accounts" onClick={() => open("accounts")} />
        </SetGroup>
      </> : <>
        <button id="dk-settings-back" type="button" onClick={() => open(null)} className="-ml-1 inline-flex h-10 items-center gap-1 px-1 font-semibold text-[#0B6E4F] hover:underline"><ArrowLeft size={18} />Réglages</button>
        {section === "brand" && (
          <Panel title="Factures, reçus et tickets">
            <div className="space-y-3 p-4 sm:p-5">
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Téléphone / WhatsApp"><input className={fieldClass} value={brand.phone} onChange={set("phone")} inputMode="tel" maxLength={60} /></Field>
                <Field label="Courriel"><input className={fieldClass} value={brand.email} onChange={set("email")} inputMode="email" maxLength={120} /></Field>
                <Field label="Adresse"><input className={fieldClass} value={brand.address} onChange={set("address")} maxLength={200} /></Field>
              </div>
              <Field label="Bas de page des factures"><textarea className={cn(areaClass, "min-h-16")} value={brand.footer} onChange={set("footer")} maxLength={600} placeholder="Merci de votre confiance." /></Field>
              <Field label="Conseils aux clients · un par ligne"><textarea className={cn(areaClass, "min-h-32")} value={brand.advice} onChange={set("advice")} maxLength={4000} placeholder={DEFAULT_DOKASAV_ADVICE.join("\n")} /></Field>
              <p className="text-[14px] text-[#5B6675]">Case vide : non imprimée. Sans conseils : ceux en gris sont imprimés.</p>
              <button type="button" disabled={!changed || busy !== null} onClick={() => void run("brand", { action: "save_brand", brand }, "Coordonnées enregistrées")}
                className="inline-flex h-12 items-center gap-2 rounded-[3px] bg-[#0B6E4F] px-5 font-bold text-white disabled:opacity-40">{busy === "brand" ? <Spinner /> : <Check size={18} />}Enregistrer</button>
            </div>
          </Panel>
        )}
        {section === "rate" && (
          <Panel title="Taux du dollar Dokasav">
            <div className="space-y-3 p-4 sm:p-5">
              <p className="text-[14px] text-[#5B6675]">Pour vos clients seulement. Une facture déjà émise garde son taux.
                Vide : taux STANDA ({data.rates.standa ? `${data.rates.standa.toLocaleString("fr-FR")} HTG` : "non défini"}).</p>
              <div className="flex flex-wrap items-end gap-3">
                <div className="w-full sm:w-56"><Field label="HTG pour 1 USD"><input className={fieldClass} value={rate} onChange={(e) => setRate(e.target.value)} inputMode="decimal" placeholder={data.rates.standa ? String(data.rates.standa).replace(".", ",") : "132,50"} maxLength={12} /></Field></div>
                <button type="button" disabled={busy !== null || (rate.trim() ? Number(rate.trim().replace(",", ".")) === data.rates.own : data.rates.own === null)}
                  onClick={() => void run("rate", { action: "save_rate", rate: rate.trim() }, rate.trim() ? "Taux enregistré" : "Retour au taux STANDA")}
                  className="inline-flex h-12 items-center gap-2 rounded-[3px] bg-[#0B6E4F] px-5 font-bold text-white disabled:opacity-40">{busy === "rate" ? <Spinner /> : <Check size={18} />}Enregistrer</button>
              </div>
              <p className="text-[14px] font-semibold">Taux actuel : {data.rates.rate ? `1 USD = ${data.rates.rate.toLocaleString("fr-FR")} HTG` : "aucun"}{data.rates.own ? " (taux Dokasav)" : " (taux STANDA)"}</p>
            </div>
          </Panel>
        )}
        {section === "villes" && (
          <Panel title={`Villes Dokasav · ${data.villes.length}`} action={<button type="button" disabled={busy !== null} onClick={() => setDialog({ kind: "ville" })} className="inline-flex h-11 items-center gap-1.5 rounded-[3px] bg-[#0B6E4F] px-3 font-semibold text-white disabled:opacity-40"><Plus size={16} />Ajouter</button>}>
            {data.villes.length ? data.villes.map((v) => (
              <div key={v.id} className="flex flex-wrap items-center gap-3 border-t border-[#D3D8DE] px-4 py-3 first:border-t-0 sm:px-5">
                <div className="min-w-0 flex-1 basis-full sm:basis-0">
                  <p className={cn("truncate font-bold", !v.active && "text-[#5B6675]")}>{v.name}
                    {!v.active && <span className="ml-2 rounded-[3px] bg-[#D3D8DE] px-2 py-0.5 text-[12px] font-bold text-[#1D2733]">Désactivée</span>}</p>
                  <p className="text-[14px] text-[#5B6675] sm:truncate">Retrait : {v.pickup || "—"}</p>
                </div>
                <div className="flex w-full gap-2 sm:w-auto">
                  <button type="button" disabled={busy !== null} onClick={() => setDialog({ kind: "ville", ville: v })} className={cn(ROW_BUTTON, "hover:bg-[#F2F4F6] disabled:opacity-40")}><Pencil size={16} />Modifier</button>
                  <button type="button" disabled={busy !== null} onClick={() => void run(v.id, { action: "toggle_ville", ville_id: v.id, active: !v.active }, v.active ? "Ville désactivée" : "Ville activée")}
                    className={cn("h-11 flex-1 rounded-[3px] border px-3 font-bold disabled:opacity-40 sm:flex-none", v.active ? "border-[#AEB6C0] hover:bg-[#F2F4F6]" : "border-[#0B6E4F] text-[#0B6E4F]")}>{busy === v.id ? <Spinner /> : v.active ? "Désactiver" : "Activer"}</button>
                </div>
              </div>
            )) : <Empty>Aucune ville.</Empty>}
            <p className="border-t border-[#D3D8DE] px-4 py-3 text-[14px] text-[#5B6675] sm:px-5">Une ville désactivée n’est plus proposée.</p>
          </Panel>
        )}
        {section === "accounts" && (
          <Panel title={`Comptes Dokasav · ${data.accounts.length}`} action={data.can_manage ? <button type="button" onClick={() => setDialog({ kind: "new" })} className="inline-flex h-11 items-center gap-1.5 rounded-[3px] bg-[#0B6E4F] px-3 font-semibold text-white"><UserPlus size={16} />Nouveau</button> : undefined}>
            {data.accounts.map((a) => (
              <div key={a.id} className="flex flex-wrap items-center gap-3 border-t border-[#D3D8DE] px-4 py-3 first:border-t-0 sm:px-5">
                <div className="min-w-0 flex-1 basis-full sm:basis-0">
                  <p className="truncate font-bold">{a.name || a.username}
                    {a.owner && <span className="ml-2 rounded-[3px] bg-[#E7F2EE] px-2 py-0.5 text-[12px] font-bold text-[#1D2733]">Principal</span>}
                    {a.me && <span className="ml-2 rounded-[3px] bg-[#D3D8DE] px-2 py-0.5 text-[12px] font-bold">Vous</span>}
                    {a.blocked && <span className="ml-2 rounded-[3px] bg-red-50 px-2 py-0.5 text-[12px] font-bold text-[#A3361F]">Bloqué</span>}
                    {a.blocked === null && <span className="ml-2 rounded-[3px] bg-amber-50 px-2 py-0.5 text-[12px] font-bold text-amber-900">État inconnu</span>}</p>
                  <p className="truncate text-[14px] text-[#5B6675]">Identifiant : {a.username}{a.phone ? ` · ${a.phone}` : ""}</p>
                </div>
                {data.can_manage && <div className="flex w-full gap-2 sm:w-auto">
                  <button type="button" disabled={busy !== null} onClick={() => setDialog({ kind: "password", account: a })} className={cn(ROW_BUTTON, "hover:bg-[#F2F4F6] disabled:opacity-40")}><KeyRound size={16} />Mot de passe</button>
                  {!a.me && a.blocked !== null && <button type="button" disabled={busy !== null} onClick={() => void run(a.id, { action: "block_account", account_id: a.id, blocked: !a.blocked }, a.blocked ? "Compte débloqué" : "Compte bloqué")}
                    className={cn("h-11 flex-1 rounded-[3px] border px-3 font-bold disabled:opacity-40 sm:flex-none", a.blocked ? "border-[#0B6E4F] text-[#0B6E4F]" : "border-red-200 text-[#A3361F] hover:bg-red-50")}>{busy === a.id ? <Spinner /> : a.blocked ? "Débloquer" : "Bloquer"}</button>}
                </div>}
              </div>
            ))}
            {!data.can_manage && <p className="border-t border-[#D3D8DE] px-4 py-3 text-[14px] text-[#5B6675] sm:px-5">Seul le compte principal gère les comptes.</p>}
          </Panel>
        )}
      </>}

      {dialog?.kind === "ville" && <VilleDialog ville={dialog.ville} busy={busy === "ville"} onClose={() => setDialog(null)}
        onSave={async (f) => {
          const body = dialog.ville ? { action: "update_ville", ville_id: dialog.ville.id, ...f } : { action: "create_ville", ...f };
          if (await run("ville", body, dialog.ville ? "Ville modifiée" : "Ville ajoutée")) setDialog(null);
        }} />}
      {dialog?.kind === "new" && <AccountDialog onClose={() => setDialog(null)} onSave={async (body) => { if (await run("new", { action: "create_account", ...body }, "Compte créé")) setDialog(null); }} busy={busy === "new"} />}
      {dialog?.kind === "password" && <PasswordDialog account={dialog.account} onClose={() => setDialog(null)} busy={busy === "password"}
        onSave={async (password) => { if (await run("password", { action: "reset_account_password", account_id: dialog.account.id, password }, "Mot de passe changé")) setDialog(null); }} />}
    </section>
  );
}

function VilleDialog({ ville, onClose, onSave, busy }: { ville?: Ville; onClose: () => void; onSave: (f: { name: string; pickup: string }) => Promise<void>; busy: boolean }) {
  const [f, setF] = useState({ name: ville?.name ?? "", pickup: ville?.pickup ?? "" });
  const changed = !ville || f.name.trim() !== ville.name || f.pickup.trim() !== ville.pickup;
  return (
    <Modal title={ville ? `Modifier · ${ville.name}` : "Nouvelle ville Dokasav"} busy={busy} onClose={onClose} footer={
      <button type="button" disabled={!f.name.trim() || !changed || busy} onClick={() => void onSave({ name: f.name.trim(), pickup: f.pickup.trim() })} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] text-[16px] font-bold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Enregistrer</button>}>
      <div className="space-y-3">
        <Field label="Ville *"><input className={fieldClass} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} placeholder="ex. Cap-Haïtien" autoFocus /></Field>
        <Field label="Lieu de retrait"><input className={fieldClass} value={f.pickup} onChange={(e) => setF({ ...f, pickup: e.target.value })} maxLength={200} placeholder="ex. Bureau Dokasav, rue 12" /></Field>
      </div>
      {ville && <p className="mt-2 text-[14px] text-[#5B6675]">Les fiches des clients de cette ville seront mises à jour.</p>}
    </Modal>
  );
}

function AccountDialog({ onClose, onSave, busy }: { onClose: () => void; onSave: (body: Record<string, string>) => Promise<void>; busy: boolean }) {
  const [f, setF] = useState({ prenom: "", nom: "", phone: "", username: "", password: "" });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const u = f.username.trim();
  const ok = f.prenom.trim() && /^[a-z0-9](?:[a-z0-9._-]{1,38})[a-z0-9]$/i.test(u) && !u.includes("..") && f.password.length >= 10;
  return (
    <Modal title="Nouveau compte Dokasav" busy={busy} onClose={onClose} footer={
      <button type="button" disabled={!ok || busy} onClick={() => void onSave(f)} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] text-[16px] font-bold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Créer le compte</button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Prénom *"><input className={fieldClass} value={f.prenom} onChange={set("prenom")} maxLength={60} autoFocus /></Field>
        <Field label="Nom"><input className={fieldClass} value={f.nom} onChange={set("nom")} maxLength={60} /></Field>
        <Field label="Téléphone"><input className={fieldClass} value={f.phone} onChange={set("phone")} inputMode="tel" maxLength={30} /></Field>
        <Field label="Identifiant de connexion *"><input className={fieldClass} value={f.username} onChange={set("username")} autoCapitalize="none" autoComplete="off" placeholder="ex. marie.dokasav" maxLength={40} /></Field>
      </div>
      <div className="mt-3"><Field label="Mot de passe * (10 caractères minimum)"><input className={fieldClass} type="text" value={f.password} onChange={set("password")} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} /></Field></div>
      <p className="mt-2 text-[14px] text-[#5B6675]">L’employé se connecte sur la page Dokasav avec ces identifiants.</p>
    </Modal>
  );
}

function PasswordDialog({ account, onClose, onSave, busy }: { account: Account; onClose: () => void; onSave: (password: string) => Promise<void>; busy: boolean }) {
  const [password, setPassword] = useState("");
  return (
    <Modal title={`Mot de passe · ${account.name || account.username}`} busy={busy} onClose={onClose} footer={
      <button type="button" disabled={password.length < 10 || busy} onClick={() => void onSave(password)} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] text-[16px] font-bold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Changer</button>}>
      <Field label="Nouveau mot de passe (10 caractères minimum)"><input className={fieldClass} type="text" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} autoFocus /></Field>
    </Modal>
  );
}

/* ───────────────────────── Remise ───────────────────────── */

function DeliverDialog({ parcels, invoices, onClose, onDone }: { parcels: Parcel[]; invoices: InvoiceRow[]; onClose: () => void; onDone: (ticketFor?: string) => Promise<void> }) {
  const blocked = (p: Parcel) => p.special_pending && !p.invoice_id;
  const deliverable = parcels.filter((p) => !blocked(p));
  const [picked, setPicked] = useState<Set<string>>(() => new Set(deliverable.slice(0, MAX_DELIVER_PARCELS).map((p) => p.id)));
  const [line, setLine] = useState<Line>({ amount: "", currency: "HTG", payment_method: "Espèces", payment_reference: "" });
  const [busy, setBusy] = useState(false);
  const rows = deliverable.filter((p) => picked.has(p.id));
  const invoiceIds = new Set(rows.map((p) => p.invoice_id).filter(Boolean) as string[]);
  const fromInvoices = invoices.filter((i) => invoiceIds.has(i.id));
  const due = {
    usd: rows.filter((p) => !p.invoice_id).reduce((t, p) => t + p.price_usd + p.tax_usd, 0) + fromInvoices.reduce((t, i) => t + i.remaining_usd, 0),
    htg: rows.filter((p) => !p.invoice_id).reduce((t, p) => t + (p.price_htg ?? 0) + (p.tax_htg ?? 0), 0) + fromInvoices.reduce((t, i) => t + i.remaining_htg, 0),
  };
  const toInvoice = rows.filter((p) => !p.invoice_id);
  const parsed = readAmount(line.amount);
  const amount = parsed ?? 0;
  const invalid = parsed === null;
  const unknownPrice = rows.some((p) => !p.invoice_id && p.price_usd + p.tax_usd <= 0);
  const showPayment = due.usd > 0.009 || unknownPrice;
  const tooMany = rows.length > MAX_DELIVER_PARCELS;
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allPicked = deliverable.length > 0 && rows.length >= Math.min(deliverable.length, MAX_DELIVER_PARCELS);
  // Plus rien à payer : on vide un montant devenu invisible pour ne pas l'envoyer en douce.
  useEffect(() => { if (!showPayment && line.amount) setLine((l) => ({ ...l, amount: "" })); }, [showPayment, line.amount]);

  const run = async (kind: "deliver" | "invoice") => {
    if (invalid) { notify.error("Montant illisible. Exemple : 5000 ou 8146,23."); return; }
    setBusy(true);
    try {
      if (kind === "invoice") {
        const json = await api<{ invoice: { invoice_number: string } }>("POST", "", { action: "invoice_parcels", package_ids: toInvoice.map((p) => p.id) });
        notify.success(`Facture ${json.invoice.invoice_number} créée`);
        await onDone();
      } else {
        const json = await api<{ delivered: number; package_ids?: string[] }>("POST", "", { action: "counter_deliver", mode: "livrer", package_ids: rows.map((p) => p.id), lines: amount > 0 ? [line] : [] });
        notify.success(`${json.delivered} colis remis`);
        // Ticket de remise à imprimer ou montrer au client.
        await onDone(json.package_ids?.[0]);
      }
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <Modal title="Remettre au client" busy={busy} onClose={onClose} footer={<>
      {toInvoice.length > 0 && toInvoice.every((p) => p.invoiceable) && <button type="button" disabled={busy || amount > 0 || invalid || tooMany} title={amount > 0 ? "Videz le montant pour facturer sans encaisser" : undefined} onClick={() => run("invoice")} className="h-12 rounded-[3px] px-3 font-bold text-[#1D2733] underline underline-offset-2 disabled:opacity-40">Facturer sans remettre</button>}
      <button type="button" disabled={busy || !rows.length || invalid || tooMany} onClick={() => run("deliver")} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] text-[16px] font-bold text-white disabled:opacity-40">
        {busy ? <Spinner /> : <Check size={18} />}Remettre {rows.length} colis{amount > 0 ? ` · ${amountIn(amount, line.currency)}` : ""}</button>
    </>}>
      {deliverable.length > 1 && (
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[14px] font-bold text-[#5B6675]">{rows.length} / {deliverable.length} choisis</span>
          <button type="button" className="h-11 rounded-[3px] px-3 font-bold underline underline-offset-2"
            onClick={() => setPicked(allPicked ? new Set() : new Set(deliverable.slice(0, MAX_DELIVER_PARCELS).map((p) => p.id)))}>{allPicked ? "Aucun" : "Tout choisir"}</button>
        </div>
      )}
      {tooMany && <p role="alert" className="mb-2 rounded-[3px] bg-amber-50 p-3 text-[14px] font-semibold text-amber-900">{MAX_DELIVER_PARCELS} colis au maximum par remise.</p>}
      <div className="divide-y divide-[#D3D8DE] rounded-[3px] border border-[#E3E7F0]">
        {parcels.map((p) => (
          <label key={p.id} className={cn("flex min-h-[48px] items-center gap-3 px-3 py-2.5", blocked(p) ? "opacity-60" : "cursor-pointer")}>
            <input type="checkbox" className="h-5 w-5 accent-[#0B6E4F]" checked={picked.has(p.id)} disabled={blocked(p)} onChange={() => toggle(p.id)} />
            <span className="min-w-0 flex-1"><span className="block truncate font-bold">{p.tracking}</span><span className="block truncate text-[14px] text-[#5B6675]">{blocked(p) ? "Colis spécial : prix à fixer" : p.content || "—"}{p.invoice_number ? ` · ${p.invoice_number}` : ""}</span></span>
            <span className="shrink-0 font-bold tabular-nums">{p.price_usd ? usd(p.price_usd + p.tax_usd) : "—"}</span>
          </label>
        ))}
      </div>
      <div className="mt-4 flex items-baseline justify-between rounded-[3px] bg-[#F2F4F6] px-4 py-3">
        <span className="font-bold">À payer</span>
        <span className="text-right"><b className="text-[20px] tabular-nums">{usd(due.usd)}</b>{due.htg > 0 && <span className="block text-[14px] text-[#5B6675]">≈ {htg(due.htg)}</span>}</span>
      </div>
      {unknownPrice && <p className="mt-2 text-[14px] font-semibold text-amber-800">Un colis choisi n’a pas encore de prix : le total peut être incomplet.</p>}
      {showPayment && <PaymentFields line={line} setLine={setLine} dueUsd={due.usd} dueHtg={due.htg} invalid={invalid} optional />}
    </Modal>
  );
}

/* ───────────────────────── Corriger une erreur ───────────────────────── */

function UndoDialog({ undo, onClose, onDone }: { undo: Undo; onClose: () => void; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const isInvoice = undo.kind === "invoice";
  const run = async () => {
    setBusy(true);
    try {
      if (undo.kind === "invoice") {
        await api("POST", "", { action: "cancel_invoice", invoice_id: undo.row.id });
        notify.success(`Facture ${undo.row.invoice_number} supprimée`);
      } else {
        await api("POST", "", { action: "cancel_payment", payment_id: undo.row.id });
        notify.success("Paiement annulé");
      }
      await onDone();
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Modal title={isInvoice ? "Supprimer la facture" : "Annuler le paiement"} busy={busy} onClose={onClose} footer={<>
      <button type="button" disabled={busy} onClick={onClose} className="h-12 rounded-[3px] border border-[#AEB6C0] px-4 font-bold">Garder</button>
      <button type="button" disabled={busy} onClick={run} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#A3361F] text-[16px] font-bold text-white disabled:opacity-40">
        {busy ? <Spinner /> : <X size={18} />}{isInvoice ? "Supprimer la facture" : "Annuler le paiement"}</button>
    </>}>
      {undo.kind === "invoice" ? <>
        <p className="text-[16px] font-bold">{undo.row.invoice_number} · {usd(undo.row.total_usd)} · {undo.row.package_count} colis</p>
        <p className="mt-2 text-[15px] text-[#5B6675]">La facture et son PDF sont supprimés. Les colis reviennent au comptoir, sans facture, avec leur prix : vous pourrez les corriger puis les refacturer. Pour corriger et refacturer en une fois, utilisez « Modifier ».</p>
      </> : <>
        <p className="text-[16px] font-bold">{amountIn(undo.row.amount, undo.row.currency)} · {undo.row.method} · {undo.row.invoice_number}</p>
        <p className="mt-2 text-[15px] text-[#5B6675]">Le montant est retiré de la facture, qui redevient à payer.</p>
      </>}
    </Modal>
  );
}

/* ───────────────────────── Modifier une facture ───────────────────────── */

type EditLine = { on: boolean; weight: string; tax: string; price: string };
const num = (raw: string) => { const n = Number(raw.trim().replace(",", ".")); return raw.trim() && Number.isFinite(n) ? n : NaN; };
const fmtNum = (n: number) => (Number(n) || 0) > 0 ? String(Math.round(Number(n) * 100) / 100).replace(".", ",") : "";

/**
 * L'ancienne facture est supprimée et remplacée par une nouvelle (nouveau numéro) :
 * mêmes colis ou une autre sélection, poids, taxes et prix des colis spéciaux corrigés.
 */
function EditInvoiceDialog({ invoice, packages, pricePerLb, onClose, onDone }: {
  invoice: InvoiceRow; packages: Parcel[]; pricePerLb: number; onClose: () => void; onDone: () => Promise<void>;
}) {
  // Colis de cette facture d'abord, puis les autres colis au comptoir sans facture.
  const rows = useMemo(() => [
    ...packages.filter((p) => p.invoice_id === invoice.id),
    ...packages.filter((p) => !p.invoice_id && p.status === "Disponible" && !p.archived),
  ], [packages, invoice.id]);
  const [lines, setLines] = useState<Record<string, EditLine>>(() => Object.fromEntries(rows.map((p) => [p.id, {
    on: p.invoice_id === invoice.id, weight: fmtNum(p.weight), tax: fmtNum(p.tax_usd), price: p.special ? fmtNum(p.price_usd) : "",
  }])));
  const [busy, setBusy] = useState(false);
  const set = (id: string, patch: Partial<EditLine>) => setLines((all) => ({ ...all, [id]: { ...all[id], ...patch } }));
  const chosen = rows.filter((p) => lines[p.id]?.on);
  const badTax = (p: Parcel) => { const t = lines[p.id].tax.trim(); return Boolean(t) && !(num(t) >= 0); };
  const badMain = (p: Parcel) => !((p.special ? num(lines[p.id].price) : num(lines[p.id].weight)) > 0);
  const invalid = chosen.filter((p) => badTax(p) || badMain(p));
  const estimable = pricePerLb > 0 || chosen.every((p) => p.special);
  const total = chosen.reduce((t, p) => {
    const l = lines[p.id];
    const tax = l.tax.trim() ? num(l.tax) || 0 : 0;
    return t + tax + (p.special ? num(l.price) || 0 : (num(l.weight) || 0) * pricePerLb);
  }, 0);
  const save = async () => {
    setBusy(true);
    try {
      const json = await api<{ invoice: { invoice_number: string }; replaced: string }>("POST", "", {
        action: "modify_invoice", invoice_id: invoice.id,
        // Poids envoyé seulement s'il a été changé (sinon le poids enregistré est gardé tel quel).
        lines: chosen.map((p) => ({
          id: p.id, tax_usd: lines[p.id].tax.trim(),
          ...(p.special ? { price_usd: lines[p.id].price.trim() } : lines[p.id].weight.trim() !== fmtNum(p.weight) ? { weight: lines[p.id].weight.trim() } : {}),
        })),
      });
      notify.success(`Facture ${json.replaced} supprimée · nouvelle facture ${json.invoice.invoice_number}`);
      await onDone();
    } catch (e) {
      notify.error((e as Error).message);
      // L'ancienne facture est supprimée même si la nouvelle a échoué : on recharge le dossier.
      if ((e as { deleted?: boolean }).deleted) await onDone();
    } finally { setBusy(false); }
  };
  const small = "h-11 w-full rounded-[3px] border border-[#AEB6C0] bg-white px-2 text-right text-[15px] tabular-nums outline-none focus:border-[#0B6E4F] disabled:bg-[#F2F4F6] disabled:text-[#5B6675]";
  return (
    <Modal title={`Modifier la facture ${invoice.invoice_number}`} busy={busy} onClose={onClose} footer={<>
      <div className="mr-auto flex min-w-0 basis-full items-baseline justify-between gap-3 sm:block sm:basis-auto">
        <p className="text-[14px] text-[#5B6675]">{chosen.length} colis · nouveau total</p>
        <p className="text-[20px] font-bold tabular-nums">{estimable ? `≈ ${usd(total)}` : "calculé à l’enregistrement"}</p>
      </div>
      <button type="button" disabled={busy} onClick={onClose} className="h-12 rounded-[3px] border border-[#AEB6C0] px-4 font-bold">Fermer</button>
      <button type="button" disabled={busy || !chosen.length || invalid.length > 0 || chosen.length > 100} onClick={save}
        className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] px-4 text-[16px] font-bold text-white disabled:opacity-40 sm:flex-none">
        {busy ? <Spinner /> : <Check size={18} />}Remplacer la facture</button>
    </>}>
      <p className="rounded-[3px] border border-[#D3D8DE] bg-[#F7F8FA] p-3 text-[14px]">
        La facture <b>{invoice.invoice_number}</b> ({usd(invoice.total_usd)}) sera <b>supprimée</b> et remplacée par une nouvelle facture, avec un nouveau numéro et un nouveau PDF.
        Prix au poids : {pricePerLb > 0 ? `${usd(pricePerLb)} / lb` : "à fixer sur la fiche du client"}.
      </p>
      <div className="mt-3 overflow-x-auto rounded-[3px] border border-[#B8BEC6]">
        <table className="w-full border-separate border-spacing-0 text-[15px] tabular-nums sm:min-w-[520px]">
          <thead><tr className="text-left text-[13px] text-[#1D2733]">
            <th scope="col" className={cn(TH, "w-10")}><span className="sr-only">Inclure</span></th>
            <th scope="col" className={cn(TH, "px-1 sm:px-3")}>Colis</th>
            <th scope="col" className={cn(TH, "min-w-[4.75rem] px-1.5 text-right sm:w-28 sm:px-3")}>Poids (lb) / prix</th>
            <th scope="col" className={cn(TH, "min-w-[4.5rem] pl-1.5 text-right sm:w-28 sm:px-3")}>Taxe (USD)</th>
          </tr></thead>
          <tbody>
            {rows.map((p, n) => {
              const l = lines[p.id];
              const bad = l.on && badMain(p);
              const taxBad = l.on && badTax(p);
              return (
                <tr key={p.id} className={cn(n % 2 ? "bg-[#F7F8FA]" : "bg-white", !l.on && "text-[#5B6675]")}>
                  <td className={TD}><input type="checkbox" className="h-5 w-5 accent-[#0B6E4F]" checked={l.on} onChange={(e) => set(p.id, { on: e.target.checked })} aria-label={`Inclure ${p.tracking || "le colis"}`} /></td>
                  <td className={cn(TD, "px-1 sm:max-w-[240px] sm:px-3")}>
                    <span className="block font-bold [overflow-wrap:anywhere] sm:truncate">{p.tracking || "—"}</span>
                    <span className="block text-[13px] text-[#5B6675] sm:truncate">{p.content || "—"}{p.invoice_id === invoice.id ? " · sur cette facture" : " · au comptoir"}{p.special ? " · colis spécial (prix fixe)" : ""}</span>
                  </td>
                  <td className={cn(TD, "px-1.5 sm:px-3")}>
                    {p.special
                      ? <input className={cn(small, bad && "border-[#A3361F]")} value={l.price} onChange={(e) => set(p.id, { price: e.target.value })} disabled={!l.on} inputMode="decimal" placeholder="prix $" aria-label={`Prix fixe ${p.tracking}`} aria-invalid={bad || undefined} aria-describedby={bad ? "edit-invoice-error" : undefined} />
                      : <input className={cn(small, bad && "border-[#A3361F]")} value={l.weight} onChange={(e) => set(p.id, { weight: e.target.value })} disabled={!l.on} inputMode="decimal" placeholder="lb" aria-label={`Poids ${p.tracking}`} aria-invalid={bad || undefined} aria-describedby={bad ? "edit-invoice-error" : undefined} />}
                  </td>
                  <td className={cn(TD, "pl-1.5 sm:px-3")}><input className={cn(small, taxBad && "border-[#A3361F]")} value={l.tax} onChange={(e) => set(p.id, { tax: e.target.value })} disabled={!l.on} inputMode="decimal" placeholder="0" aria-label={`Taxe ${p.tracking}`} aria-invalid={taxBad || undefined} aria-describedby={taxBad ? "edit-invoice-error" : undefined} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {invalid.length > 0 && <p id="edit-invoice-error" role="alert" className="mt-2 text-[14px] font-semibold text-[#A3361F]">Vérifiez le poids, le prix ou la taxe des colis encadrés en rouge.</p>}
      {chosen.length > 100 && <p role="alert" className="mt-2 text-[14px] font-semibold text-[#A3361F]">100 colis au maximum par facture.</p>}
    </Modal>
  );
}

/* ───────────────────────── Encaissement ───────────────────────── */

function PayDialog({ invoices: all, onClose, onDone }: { invoices: InvoiceRow[]; onClose: () => void; onDone: () => Promise<void> }) {
  // Le serveur accepte 50 factures par paiement : on règle d'abord les plus anciennes.
  const invoices = useMemo(() => [...all].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).slice(0, MAX_PAY_INVOICES), [all]);
  const [line, setLine] = useState<Line>({ amount: "", currency: "HTG", payment_method: "Espèces", payment_reference: "" });
  const [busy, setBusy] = useState(false);
  const dueUsd = invoices.reduce((t, i) => t + i.remaining_usd, 0);
  const dueHtg = invoices.reduce((t, i) => t + i.remaining_htg, 0);
  const parsed = readAmount(line.amount);
  const amount = parsed ?? 0;
  const confirm = async () => {
    if (parsed === null) { notify.error("Montant illisible. Exemple : 5000 ou 8146,23."); return; }
    setBusy(true);
    try {
      await api("POST", "", { action: "record_payment", invoice_ids: invoices.map((i) => i.id), lines: [line] });
      notify.success("Paiement enregistré");
      await onDone();
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Modal title="Encaisser" busy={busy} onClose={onClose} footer={
      <button type="button" disabled={busy || amount <= 0} onClick={confirm} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] text-[16px] font-bold text-white disabled:opacity-40">
        {busy ? <Spinner /> : <Check size={18} />}Enregistrer{amount > 0 ? ` · ${amountIn(amount, line.currency)}` : ""}</button>}>
      <div className="flex items-baseline justify-between rounded-[3px] bg-[#F2F4F6] px-4 py-3">
        <span className="font-bold">Solde dû · {invoices.length} facture{invoices.length > 1 ? "s" : ""}</span>
        <span className="text-right"><b className="text-[20px] tabular-nums text-[#A3361F]">{usd(dueUsd)}</b><span className="block text-[14px] text-[#5B6675]">≈ {htg(dueHtg)}</span></span>
      </div>
      {all.length > invoices.length && <p className="mt-2 text-[14px] font-semibold text-amber-800">{invoices.length} plus anciennes factures sur {all.length} : encaissez à nouveau pour le reste.</p>}
      <PaymentFields line={line} setLine={setLine} dueUsd={dueUsd} dueHtg={dueHtg} invalid={parsed === null} />
    </Modal>
  );
}

function PaymentFields({ line, setLine, dueUsd, dueHtg, optional = false, invalid = false }: { line: Line; setLine: (l: Line) => void; dueUsd: number; dueHtg: number; optional?: boolean; invalid?: boolean }) {
  const currencies = currenciesForMethod(line.payment_method);
  const pick = (method: string) => {
    const allowed = currenciesForMethod(method);
    setLine({ ...line, payment_method: method, currency: allowed.includes(line.currency) ? line.currency : allowed[0], amount: allowed.includes(line.currency) ? line.amount : "" });
  };
  const all = line.currency === "USD" ? dueUsd.toFixed(2) : String(Math.round(dueHtg * 100) / 100);
  return (
    <div className="mt-4 space-y-3">
      <div>
        <p className="mb-1.5 text-[14px] font-bold text-[#5B6675]">Moyen de paiement</p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {PAYMENT_METHODS.map((m) => (
            <button key={m} type="button" onClick={() => pick(m)} aria-pressed={line.payment_method === m}
              className={cn("h-11 rounded-[3px] border text-[15px] font-bold", line.payment_method === m ? "border-[#0B6E4F] bg-[#0B6E4F] text-white" : "border-[#AEB6C0] bg-white")}>{m === "Virement bancaire" ? "Virement" : m}</button>
          ))}
        </div>
      </div>
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <p className="text-[14px] font-bold text-[#5B6675]">Montant reçu{optional ? " (vide = rien reçu)" : ""}</p>
          <div className="flex rounded-[3px] border border-[#AEB6C0] p-0.5">
            {(["HTG", "USD"] as const).map((cur) => (
              <button key={cur} type="button" disabled={!currencies.includes(cur)} onClick={() => setLine({ ...line, currency: cur, amount: "" })}
                className={cn("h-11 min-w-[52px] rounded-md px-3 text-[14px] font-bold disabled:opacity-30", line.currency === cur ? "bg-[#0B6E4F] text-white" : "")}>{cur}</button>
            ))}
          </div>
        </div>
        <div className="flex gap-2">
          <input inputMode="decimal" value={line.amount} onChange={(e) => setLine({ ...line, amount: e.target.value })} placeholder="0" aria-label="Montant reçu" aria-invalid={invalid}
            className={cn("h-12 min-w-0 flex-1 rounded-[3px] border px-4 text-[20px] font-bold tabular-nums outline-none focus:border-[#0B6E4F] focus:ring-2 focus:ring-[#0B6E4F]/15", invalid ? "border-red-500" : "border-[#AEB6C0]")} />
          <button type="button" onClick={() => setLine({ ...line, amount: all })} className="h-12 shrink-0 rounded-[3px] border border-[#0B6E4F] px-4 font-bold">Tout · {amountIn(Number(all), line.currency)}</button>
        </div>
      </div>
      {line.payment_method !== "Espèces" && (
        <input value={line.payment_reference} onChange={(e) => setLine({ ...line, payment_reference: e.target.value })} placeholder={`Référence ${line.payment_method}`} aria-label="Référence du paiement"
          className="h-12 w-full rounded-[3px] border border-[#AEB6C0] px-4 text-[16px] outline-none focus:border-[#0B6E4F]" />
      )}
    </div>
  );
}

/* ───────────────────────── Fiche client ───────────────────────── */

function ClientForm({ mode, client, villes, onClose, onSaved }: {
  mode: "create" | "update"; client?: ClientRow; villes: Ville[]; onClose: () => void; onSaved: (code: string) => void;
}) {
  const creating = mode === "create" || client?.missing;
  const [f, setF] = useState({
    customer_code: client?.customer_code ?? "", fullname: client?.fullname ?? "", surname: client?.surname ?? "",
    whatsapp: client?.whatsapp ?? "", phone: client?.phone ?? "", email: client?.email ?? "",
    // Ville Dokasav actuelle du client (par son nom) ; vide = garder la ville de la fiche.
    dokasav_ville_id: client?.ville_id ? "" : villes.find((v) => v.active && client?.ville_name && v.name.localeCompare(client.ville_name, "fr", { sensitivity: "base" }) === 0)?.id ?? "",
    vip_price_per_lb: Number(client?.vip_price_per_lb) > 0 ? String(client?.vip_price_per_lb).replace(".", ",") : "",
  });
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [key]: e.target.value });
  const save = async () => {
    setBusy(true);
    try {
      // Tous les clients Dokasav sont VIP : chacun a son propre prix au livre.
      const json = await api<{ customer_code: string }>("POST", "", { action: creating ? "create_client" : "update_client", ...f, account_type: "VIP" });
      notify.success(creating ? "Client créé" : "Fiche enregistrée");
      onSaved(json.customer_code);
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  const input = "h-12 w-full rounded-[3px] border border-[#AEB6C0] bg-white px-3 text-[16px] outline-none focus:border-[#0B6E4F] disabled:bg-[#F2F4F6]";
  return (
    <Modal title={creating ? "Nouveau client" : "Modifier la fiche"} busy={busy} onClose={onClose} footer={
      <button type="button" disabled={busy || !f.fullname.trim() || !f.customer_code.trim() || !f.vip_price_per_lb.trim()} onClick={save}
        className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] text-[16px] font-bold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Enregistrer</button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Code client MCPACK *"><input className={input} value={f.customer_code} onChange={set("customer_code")} placeholder="MC-12345" disabled={!creating || Boolean(client?.missing)} autoCapitalize="characters" /></Field>
        <Field label="Prix par livre (USD) *"><input className={input} value={f.vip_price_per_lb} onChange={set("vip_price_per_lb")} inputMode="decimal" placeholder="2,50" /></Field>
        <Field label="Prénom *"><input className={input} value={f.fullname} onChange={set("fullname")} /></Field>
        <Field label="Nom"><input className={input} value={f.surname} onChange={set("surname")} /></Field>
        <Field label="WhatsApp"><input className={input} value={f.whatsapp} onChange={set("whatsapp")} inputMode="tel" /></Field>
        <Field label="Téléphone"><input className={input} value={f.phone} onChange={set("phone")} inputMode="tel" /></Field>
        <Field label="E-mail"><input className={input} value={f.email} onChange={set("email")} type="email" /></Field>
        <Field label="Ville de retrait">
          <select className={input} value={f.dokasav_ville_id} onChange={set("dokasav_ville_id")}>
            <option value="">{!creating && client?.ville_name && !f.dokasav_ville_id ? `${client.ville_name} (actuelle)` : "—"}</option>
            {villes.filter((v) => v.active).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
          {!villes.some((v) => v.active) && <span className="mt-1 block text-[13px] text-[#5B6675]">Ajoutez vos villes dans Réglages › Villes Dokasav.</span>}
        </Field>
      </div>
    </Modal>
  );
}

function Modal({ title, onClose, children, footer, busy = false }: { title: string; onClose: () => void; children: ReactNode; footer: ReactNode; busy?: boolean }) {
  // Échap ferme, sauf pendant un envoi. Un clic à côté ne ferme pas (évite de perdre une saisie).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-[rgba(8,15,35,0.55)] sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="flex max-h-[94dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-[3px] border border-[#B8BEC6] bg-white sm:rounded-[3px]">
        <div className="flex items-center gap-2 border-b border-[#D3D8DE] px-4 py-3 sm:px-5">
          <h2 className="flex-1 text-[19px] font-bold">{title}</h2>
          <button type="button" className="grid h-11 w-11 place-items-center rounded-[3px] hover:bg-[#F2F4F6]" onClick={onClose} disabled={busy} aria-label="Fermer"><X size={20} /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>
        <div className="flex flex-wrap items-center gap-2 border-t border-[#D3D8DE] px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3 sm:px-5">{footer}</div>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block"><span className="text-[14px] font-bold text-[#5B6675]">{label}</span><div className="mt-1">{children}</div></label>;
}

/* ───────────────────────── Prix VIP ───────────────────────── */

function VipDialog({ customerCode, current, onClose, onDone }: { customerCode: string; current: number; onClose: () => void; onDone: () => Promise<void> }) {
  const [price, setPrice] = useState(current > 0 ? String(current).replace(".", ",") : "");
  const [reprice, setReprice] = useState(true);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const json = await api<{ repriced: number }>("POST", "", { action: "set_vip_price", customer_code: customerCode, price_per_lb: price, reprice });
      notify.success(reprice && json.repriced ? `Prix enregistré · ${json.repriced} colis recalculés` : "Prix enregistré");
      await onDone();
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Modal title="Prix par livre du client" busy={busy} onClose={onClose} footer={
      <button type="button" disabled={busy || !price.trim()} onClick={save} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] text-[16px] font-bold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Enregistrer</button>}>
      <Field label="Prix par livre (USD)">
        <input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" placeholder="2,50" autoFocus
          className="h-12 w-full rounded-[3px] border border-[#AEB6C0] px-4 text-[20px] font-bold tabular-nums outline-none focus:border-[#0B6E4F]" />
      </Field>
      <label className="mt-4 flex min-h-[48px] cursor-pointer items-center gap-3 rounded-[3px] border border-[#E3E7F0] px-3 py-2">
        <input type="checkbox" className="h-5 w-5 accent-[#0B6E4F]" checked={reprice} onChange={(e) => setReprice(e.target.checked)} />
        <span className="text-[15px] font-semibold">Recalculer ses colis au comptoir pas encore facturés</span>
      </label>
    </Modal>
  );
}

/* ───────────────────────── Fiche d'un colis ───────────────────────── */

function TaxDialog({ parcels, onClose, onDone }: { parcels: Parcel[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const raw = amount.replace(/[\s\u00a0\u202f]/g, "").replace(",", ".");
  const valid = /^\d+(\.\d+)?$/.test(raw);
  const value = valid ? Number(raw) : 0;
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const all = picked.size === parcels.length;
  const save = async () => {
    setBusy(true);
    try {
      const r = await api<{ updated?: number }>("POST", "", { action: "set_tax", package_ids: Array.from(picked), tax_usd: raw });
      const n = r.updated ?? picked.size;
      notify.success(value > 0 ? `Taxe de ${usd(value)} mise sur ${n} colis` : `Taxe retirée de ${n} colis`);
      await onDone();
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  const input = "h-12 w-full rounded-[3px] border border-[#AEB6C0] bg-white px-3 text-[16px] outline-none focus:border-[#0B6E4F]";
  return (
    <Modal title="Mettre une taxe" busy={busy} onClose={onClose} footer={
      <button type="button" disabled={busy || !valid || !picked.size} onClick={save}
        className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] text-[16px] font-bold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}{`Mettre la taxe (${picked.size})`}</button>}>
      <Field label="Taxe par colis (USD) · 0 pour retirer"><input className={input} value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="ex. 5,00" /></Field>
      <div className="mt-4 flex items-center justify-between">
        <p className="text-[15px] font-bold">Colis</p>
        <button type="button" onClick={() => setPicked(all ? new Set() : new Set(parcels.map((p) => p.id)))} className="h-11 px-2 text-[15px] font-bold underline underline-offset-2">{all ? "Tout décocher" : "Tout cocher"}</button>
      </div>
      <div className="mt-1 max-h-[45vh] overflow-y-auto rounded-[3px] border border-[#D3D8DE]">
        {parcels.map((p) => (
          <label key={p.id} className="flex min-h-[52px] cursor-pointer items-center gap-3 border-t border-[#D3D8DE] px-3 py-2 first:border-t-0 hover:bg-[#F2F4F6]">
            <input type="checkbox" className="h-5 w-5 shrink-0" checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
            <span className="min-w-0 flex-1"><span className="block truncate font-bold">{p.tracking || "—"}</span><span className="block truncate text-[14px] text-[#5B6675]">{p.content || "—"}{p.special ? " · spécial" : ""}</span></span>
            <span className="shrink-0 text-right text-[14px] tabular-nums text-[#5B6675]">{p.tax_usd > 0 ? `taxe ${usd(p.tax_usd)}` : "sans taxe"}</span>
          </label>
        ))}
      </div>
    </Modal>
  );
}

function ParcelDialog({ parcel: p, onClose, onDone, onTicket }: { parcel: Parcel; onClose: () => void; onDone: () => Promise<void>; onTicket?: () => void }) {
  const [showInfo, setShowInfo] = useState(true);
  const locked = lockedParcel(p) || p.archived;
  const [initial] = useState(() => ({
    weight: p.weight ? String(p.weight).replace(".", ",") : "",
    price_usd: p.price_usd ? String(p.price_usd).replace(".", ",") : "",
    tax_usd: p.tax_usd ? String(p.tax_usd).replace(".", ",") : "",
    content: p.content,
  }));
  const [f, setF] = useState(initial);
  const [kind, setKind] = useState("");
  const [busy, setBusy] = useState(false);
  // Seuls les champs touchés partent au serveur ; un prix ou un poids vidé ne change rien.
  const num = (v: string) => Number(v.trim().replace(",", ".") || "0");
  const edits = Object.fromEntries((Object.keys(f) as Array<keyof typeof f>)
    .filter((k) => f[k] !== initial[k] && (k === "content" || f[k].trim() !== ""))
    // « 0 » sur un colis sans taxe : rien ne change, on n'envoie rien.
    .filter((k) => k !== "tax_usd" || num(f.tax_usd) !== num(initial.tax_usd))
    .map((k) => [k, f[k]]));
  const run = async (body: Record<string, unknown>, done: string) => {
    setBusy(true);
    try { await api("POST", "", body); notify.success(done); await onDone(); }
    catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  const save = async () => {
    setBusy(true);
    try {
      // Colis spécial d'abord (il perd son prix au poids), puis le prix / poids saisis.
      if (kind && !p.special) { await api("POST", "", { action: "mark_special", package_id: p.id, kind, note: kind === "Autre" ? f.content || "Autre" : "" }); setKind(""); }
      // Colis devenu spécial : le prix affiché devient son prix fixe, même s'il n'a pas été retouché.
      const body = { ...edits, ...(kind && !p.special && f.price_usd.trim() ? { price_usd: f.price_usd } : {}) };
      if (Object.keys(body).length) await api("POST", "", { action: "update_parcel", package_id: p.id, ...body });
      notify.success("Colis enregistré");
      await onDone();
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  const set = (key: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [key]: e.target.value });
  const input = "h-12 w-full rounded-[3px] border border-[#AEB6C0] bg-white px-3 text-[16px] outline-none focus:border-[#0B6E4F]";
  return (
    <Modal title={p.tracking || "Colis"} busy={busy} onClose={onClose} footer={locked
      ? <button type="button" onClick={onClose} className="h-12 flex-1 rounded-[3px] border border-[#AEB6C0] font-bold">Fermer</button>
      : <button type="button" disabled={busy || (!kind && !Object.keys(edits).length)} onClick={save}
          className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-[3px] bg-[#0B6E4F] text-[16px] font-bold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Enregistrer</button>}>
      <div className="flex flex-wrap items-center gap-2">
        <StatusTag status={p.status} />
        {p.special && <span className="rounded-[3px] bg-amber-100 px-2.5 py-0.5 text-[13px] font-bold text-amber-900">Spécial{p.special_kind ? ` · ${p.special_kind}` : ""}</span>}
        {p.invoice_number && <span className="text-[14px] font-semibold text-[#5B6675]">Facture {p.invoice_number}</span>}
      </div>
      {locked ? (
        <p className="mt-4 rounded-[3px] bg-[#F2F4F6] p-3 text-[15px]">{p.archived ? "Colis archivé." : "Colis facturé ou remis : il ne se modifie plus."}</p>
      ) : (
        <div className="mt-4 grid grid-cols-2 gap-3">
          <Field label="Poids (lb)"><input className={input} value={f.weight} onChange={set("weight")} inputMode="decimal" /></Field>
          <Field label={p.special ? "Prix spécial (USD)" : "Prix (USD)"}><input className={input} value={f.price_usd} onChange={set("price_usd")} inputMode="decimal" placeholder={p.special_pending ? "à fixer" : ""} /></Field>
          <Field label="Taxe (USD)"><input className={input} value={f.tax_usd} onChange={set("tax_usd")} inputMode="decimal" placeholder="0" /></Field>
          <div className="flex items-end pb-1 text-[14px] text-[#5B6675]">{p.tax_usd > 0 ? "Mettre 0 pour retirer la taxe." : "Sans taxe pour l’instant."}</div>
          <div className="col-span-2"><Field label="Contenu"><input className={input} value={f.content} onChange={set("content")} /></Field></div>
          {!p.special && (
            <div className="col-span-2"><Field label="Colis spécial ?">
              <select className={input} value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="">Non</option>
                {MANUAL_SPECIAL_PACKAGE_KINDS.map((k) => <option key={k} value={k}>Oui · {k}</option>)}
              </select>
              {kind && <span className="mt-1 block text-[14px] text-amber-900">Il ne sera plus tarifé au poids : écrivez son prix fixe dans « Prix (USD) ».</span>}
            </Field></div>
          )}
        </div>
      )}
      <div className="mt-5">
        <button type="button" onClick={() => setShowInfo((v) => !v)} aria-expanded={showInfo}
          className="mb-2 inline-flex h-10 items-center text-[15px] font-semibold underline underline-offset-2">{showInfo ? "Masquer" : "Voir"} toutes les informations du colis</button>
        {showInfo && <ParcelInfo id={p.id} onTicket={onTicket} />}
      </div>
      {!p.invoice_id && p.status !== "Livré" && (
        <button type="button" disabled={busy} onClick={() => run({ action: "archive_parcel", package_id: p.id, archived: !p.archived }, p.archived ? "Colis désarchivé" : "Colis archivé")}
          className="mt-4 h-11 w-full rounded-[3px] font-bold text-[#A3361F] underline underline-offset-2 disabled:opacity-40">{p.archived ? "Désarchiver" : "Archiver ce colis"}</button>
      )}
    </Modal>
  );
}
