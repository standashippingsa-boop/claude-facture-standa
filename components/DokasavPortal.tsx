"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeft, BarChart3, Check, FileText, Home, KeyRound, LogOut, Package, Pencil, ReceiptText, RefreshCw, Search, Settings, UserPlus, Users, Wallet, X
} from "@/components/icons";
import { WhatsAppIcon } from "@/components/site/BrandIcons";
import { RemiseTicketOverlay } from "@/components/RemiseTicketPage";
import { Spinner } from "@/components/Loader";
import { supabase } from "@/lib/supabase";
import { notify } from "@/lib/notify";
import { openSecureDocument } from "@/lib/secure-document";
import { PAYMENT_METHODS, currenciesForMethod } from "@/lib/payment-allocation";
import { DUPLICATE_CANCELLED_REASON, DUPLICATE_CANCELLED_REMISE, sendWithDuplicateGuard } from "@/lib/duplicate-payment";
import { DEFAULT_DOKASAV_ADVICE, DOKASAV_LOGO, type DokasavBrand } from "@/lib/invoice-brand";
import { parsePaymentAmount } from "@/lib/invoice-payable";
import { cn } from "@/lib/cn";
import { MANUAL_SPECIAL_PACKAGE_KINDS } from "@/lib/special-package";

/**
 * ESPACE PARTENAIRE DOKASAV — modèle « Comptoir » : l'accueil ouvre sur le
 * travail du jour (remettre, encaisser, nouveau client). Tout passe par
 * /api/dokasav-portal, qui refuse tout client hors de la liste Dokasav.
 */
type Ville = { id: string; name: string };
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
type View = "home" | "remettre" | "encaisser" | "clients" | "rapports" | "reglages";
type Account = { id: string; username: string; name: string; phone: string; owner: boolean; me: boolean; blocked: boolean | null };
type SettingsData = { brand: DokasavBrand; notify_enabled: boolean; can_manage: boolean; accounts: Account[] };
type Bucket = { key: string; usd: number; htg: number; total_usd: number; count: number; delivered: number };
type Report = { today: string; start_label?: string; balance_usd?: number; days: Bucket[]; months: Bucket[]; history: Array<{ id: string; created_at: string; action: string; details: string; ref: string; customer_code: string; by: string }> };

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
  if (!json?.ok) throw new Error(json?.reason || "Opération impossible.");
  return json as T;
}

const STATUS_TONE: Record<string, string> = {
  "Disponible": "bg-emerald-100 text-emerald-800", "Facturé": "bg-amber-100 text-amber-900", "Livré": "bg-slate-200 text-slate-700",
};
const StatusTag = ({ status }: { status: string }) =>
  <span className={cn("inline-block rounded-full px-2.5 py-0.5 text-[13px] font-bold", STATUS_TONE[status] ?? "bg-sky-100 text-sky-900")}>{status === "Disponible" || status === "Facturé" ? "Au comptoir" : status}</span>;

export default function DokasavPortal() {
  const router = useRouter();
  const [me, setMe] = useState<{ name: string } | null>(null);
  const [villes, setVilles] = useState<Ville[]>([]);
  const [clients, setClients] = useState<ClientRow[]>([]);
  const [recent, setRecent] = useState<RecentPayment[]>([]);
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
      const json = await api<{ me: { name: string }; villes: Ville[]; clients: ClientRow[]; recent_payments?: RecentPayment[] }>("GET");
      if (mine !== seq.current) return; // une actualisation plus récente est en cours
      setMe(json.me); setVilles(json.villes); setClients(json.clients); setRecent(json.recent_payments ?? []); setError(null);
    } catch (e) { if (mine === seq.current) setError((e as Error).message); }
    finally { if (mine === seq.current) setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const logout = async () => { await supabase.auth.signOut({ scope: "local" }); router.replace("/dokasav-login"); };
  const go = (next: View) => { setOpen(null); setQuery(""); setView(next); window.scrollTo({ top: 0 }); void load(); };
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

  return (
    <div className="min-h-screen bg-[#EEF1F6] text-[15px] text-[#0E1B3D]">
      <header className={cn("bg-[#0E1B3D] text-white", !open && !query && view === "home" ? "pb-20 sm:pb-24" : "pb-4")}>
        <div className="mx-auto flex max-w-none flex-wrap items-center gap-3 px-4 pt-3 sm:px-6 lg:px-10">
          <button type="button" onClick={() => go("home")} className="rounded-xl bg-white px-2.5 py-1.5" aria-label="Accueil Dokasav">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={DOKASAV_LOGO} alt="Dokasav Sèvis ak Boutik" className="block h-8 w-auto sm:h-9" />
          </button>
          <nav className="order-3 flex w-full gap-1 sm:order-none sm:ml-4 sm:w-auto">
            {([["home", "Accueil", Home], ["clients", "Clients", Users], ["rapports", "Rapports", BarChart3], ["reglages", "Réglages", Settings]] as const).map(([key, label, Icon]) => (
              <button key={key} type="button" onClick={() => go(key)}
                className={cn("inline-flex h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl px-1.5 text-[14px] font-bold sm:flex-none sm:gap-2 sm:px-4 sm:text-[15px]",
                  !open && view === key ? "bg-white/15 text-white" : "text-white/75 hover:bg-white/10 hover:text-white")}>
                <Icon size={18} className="hidden sm:block" />{label}
              </button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <button type="button" className="grid h-11 w-11 place-items-center rounded-xl border border-white/20 hover:bg-white/10" onClick={() => { setLoading(true); void load(); }} aria-label="Actualiser"><RefreshCw size={18} /></button>
            <button type="button" className="inline-flex h-11 items-center gap-2 rounded-xl border border-white/20 px-3 font-semibold hover:bg-white/10" onClick={logout}><LogOut size={17} /><span className="hidden sm:inline">Quitter</span></button>
          </div>
        </div>
        <div className="mx-auto max-w-none px-4 pt-4 sm:px-6 lg:px-10">
          <label className="flex h-12 items-center gap-3 rounded-xl bg-[#1A2A55] px-4 text-[#C5CDE0] focus-within:ring-2 focus-within:ring-[#D4AF37] sm:max-w-xl">
            <Search size={18} />
            <input type="search" value={query} onChange={(e) => { setQuery(e.target.value); setOpen(null); }} placeholder="Chercher un client : nom, code ou téléphone"
              aria-label="Chercher un client" className="min-w-0 flex-1 bg-transparent text-[16px] font-medium text-white outline-none placeholder:text-[#9AA6C2]" />
            {query && <button type="button" onClick={() => setQuery("")} aria-label="Effacer la recherche" className="grid h-11 w-11 place-items-center rounded-lg hover:bg-white/10"><X size={16} /></button>}
          </label>
          {!open && !query && view === "home" && <h1 className="mt-5 text-[24px] font-extrabold tracking-tight sm:text-[30px]">Bonjour {me?.name?.split(" ")[0] ?? ""} — que faites-vous ?</h1>}
        </div>
      </header>

      <main className={cn("mx-auto max-w-none space-y-5 px-4 pb-10 sm:px-6 lg:px-10", !open && !query && view === "home" ? "-mt-14 sm:-mt-16" : "pt-5")}>
        {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 font-semibold text-red-800">{error}</div>}

        {open ? (
          <ClientDetail key={`${open.code}:${detailRev}`} code={open.code} autoAction={detailRev ? undefined : open.action} onBack={() => { setOpen(null); void load(); }}
            onChanged={() => void load()} onEdit={(client) => setForm({ mode: "update", client })} />
        ) : query ? (
          <Panel title={`Résultats · ${found.length}`}>
            {found.length ? found.map((c) => <ClientLine key={c.customer_code} c={c} onOpen={() => openClient(c.customer_code)} />)
              : <Empty>Aucun client ne correspond à « {query} ».</Empty>}
          </Panel>
        ) : loading ? (
          <div className="grid place-items-center rounded-2xl bg-white py-24"><Spinner /></div>
        ) : view === "home" ? (
          <>
            <section className="grid gap-3 sm:grid-cols-3 sm:gap-4">
              <Tile icon={<Package size={28} />} title="Remettre des colis" accent onClick={() => go("remettre")}
                sub={totals.parcels ? <><b className="text-[#1B7A45]">{totals.parcels} colis prêts</b> · {ready.length} client{ready.length > 1 ? "s" : ""}</> : "Aucun colis au comptoir"} />
              <Tile icon={<Wallet size={28} />} title="Encaisser" onClick={() => go("encaisser")}
                sub={totals.balance > 0.01 ? <><b className="text-[#B42318]">{usd(totals.balance)}</b> à recevoir</> : "Aucun solde dû"} />
              <Tile icon={<UserPlus size={28} />} title="Nouveau client" onClick={() => setForm({ mode: "create" })} sub={`Créer une fiche · ${clients.length} clients`} />
            </section>
            <div className="grid gap-5 lg:grid-cols-[1.7fr_1fr]">
              <Panel title="Prêts à remettre" action={ready.length > 6 ? <button type="button" onClick={() => go("remettre")} className="inline-flex h-11 items-center px-2 font-bold underline underline-offset-2">Tout voir</button> : undefined}>
                {ready.length ? ready.slice(0, 6).map((c) => <ReadyLine key={c.customer_code} c={c} onOpen={() => openClient(c.customer_code)} onDeliver={() => openClient(c.customer_code, "deliver")} />)
                  : <Empty>Aucun colis au comptoir pour le moment.</Empty>}
              </Panel>
              <Panel title="Derniers paiements">
                {recent.length ? recent.map((p) => (
                  <button key={p.id} type="button" onClick={() => openClient(p.customer_code)} className="flex w-full items-center gap-3 border-t border-[#EEF1F6] px-4 py-3 text-left first:border-t-0 hover:bg-[#F6F8FB] sm:px-5">
                    <span className="min-w-0 flex-1"><span className="block truncate font-bold">{p.name}</span><span className="block text-[14px] text-[#4F5B78]">{p.method} · {when(p.created_at)}</span></span>
                    <span className="font-extrabold tabular-nums text-[#1B7A45]">{amountIn(p.amount, p.currency)}</span>
                  </button>
                )) : <Empty>Aucun paiement enregistré.</Empty>}
              </Panel>
            </div>
          </>
        ) : view === "remettre" ? (
          <Panel title={`Prêts à remettre · ${ready.length} client${ready.length > 1 ? "s" : ""}`}>
            {ready.length ? ready.map((c) => <ReadyLine key={c.customer_code} c={c} onOpen={() => openClient(c.customer_code)} onDeliver={() => openClient(c.customer_code, "deliver")} />)
              : <Empty>Aucun colis au comptoir pour le moment.</Empty>}
          </Panel>
        ) : view === "encaisser" ? (
          <Panel title={`À encaisser · ${usd(totals.balance)}`}>
            {owing.length ? owing.map((c) => (
              <div key={c.customer_code} className="flex items-center gap-3 border-t border-[#EEF1F6] px-4 py-3 first:border-t-0 sm:px-5">
                <button type="button" onClick={() => openClient(c.customer_code)} className="min-w-0 flex-1 text-left">
                  <span className="block truncate text-[16px] font-bold">{fullName(c) || c.customer_code}</span>
                  <span className="block text-[14px] text-[#4F5B78]">{c.customer_code} · doit <b className="text-[#B42318]">{usd(c.balance_usd)}</b></span>
                </button>
                <button type="button" onClick={() => openClient(c.customer_code, "pay")} className="h-11 shrink-0 rounded-xl bg-[#0E1B3D] px-4 font-bold text-white hover:bg-[#1A2A55]">Encaisser</button>
              </div>
            )) : <Empty>Aucun client ne doit d’argent.</Empty>}
          </Panel>
        ) : view === "rapports" ? (
          <ReportView onOpenClient={(code) => openClient(code)} />
        ) : view === "reglages" ? (
          <SettingsView />
        ) : (
          <Panel title={`Tous les clients · ${clients.length}`} action={<button type="button" onClick={() => setForm({ mode: "create" })} className="inline-flex h-11 items-center gap-1.5 rounded-xl bg-[#D4AF37] px-3 font-bold text-[#0E1B3D]"><UserPlus size={16} />Nouveau</button>}>
            {allSorted.length ? allSorted.map((c) => <ClientLine key={c.customer_code} c={c} onOpen={() => openClient(c.customer_code)} />) : <Empty>Aucun client Dokasav pour le moment.</Empty>}
          </Panel>
        )}
      </main>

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

function Tile({ icon, title, sub, onClick, accent = false }: { icon: ReactNode; title: string; sub: ReactNode; onClick: () => void; accent?: boolean }) {
  return (
    <button type="button" onClick={onClick}
      className={cn("flex items-center gap-4 rounded-2xl bg-white p-4 text-left shadow-[0_10px_30px_rgba(14,27,61,0.12)] transition hover:-translate-y-0.5 hover:shadow-[0_14px_34px_rgba(14,27,61,0.16)] sm:flex-col sm:items-start sm:gap-2.5 sm:p-5",
        accent && "border-l-[5px] border-[#D4AF37] sm:border-l-0 sm:border-t-[5px]")}>
      <span className="shrink-0 text-[#0E1B3D]">{icon}</span>
      <span className="min-w-0">
        <span className="block text-[18px] font-extrabold sm:text-[20px]">{title}</span>
        <span className="block text-[14px] text-[#4F5B78] sm:text-[15px]">{sub}</span>
      </span>
    </button>
  );
}

function Panel({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-2xl bg-white">
      <div className="flex items-center gap-3 px-4 pb-2 pt-4 sm:px-5"><h2 className="flex-1 text-[18px] font-extrabold">{title}</h2>{action}</div>
      <div>{children}</div>
    </section>
  );
}

const Empty = ({ children }: { children: ReactNode }) => <p className="px-5 py-10 text-center text-[15px] text-[#4F5B78]">{children}</p>;

function ReadyLine({ c, onOpen, onDeliver }: { c: ClientRow; onOpen: () => void; onDeliver: () => void }) {
  const n = atCounterCount(c);
  const due = dueOf(c);
  return (
    <div className="flex items-center gap-3 border-t border-[#EEF1F6] px-4 py-3 first:border-t-0 sm:px-5">
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
        <span className="block truncate text-[16px] font-bold">{fullName(c) || c.customer_code}</span>
        <span className="block text-[14px] text-[#4F5B78]">{c.customer_code} · {n} colis · {due > 0.01 ? <>à payer <b className="text-[#B42318]">{usd(due)}</b></> : null}{c.unpriced || c.pending_invoice ? <>{due > 0.01 ? " · " : ""}<b className="text-amber-800">{[c.unpriced && `${c.unpriced} prix à fixer`, c.pending_invoice && "facture en attente"].filter(Boolean).join(" · ")}</b></> : due > 0.01 ? null : <b className="text-[#1B7A45]">déjà payé</b>}</span>
      </button>
      <button type="button" onClick={onDeliver} className="h-11 shrink-0 rounded-xl bg-[#0E1B3D] px-4 font-bold text-white hover:bg-[#1A2A55]">Remettre</button>
    </div>
  );
}

function ClientLine({ c, onOpen }: { c: ClientRow; onOpen: () => void }) {
  const n = atCounterCount(c);
  return (
    <button type="button" onClick={onOpen} className="flex w-full items-center gap-3 border-t border-[#EEF1F6] px-4 py-3 text-left first:border-t-0 hover:bg-[#F6F8FB] sm:px-5">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[16px] font-bold">{fullName(c) || <span className="italic text-[#4F5B78]">Fiche à compléter</span>}</span>
        <span className="block truncate text-[14px] text-[#4F5B78]">{c.customer_code}{c.ville_name ? ` · ${c.ville_name}` : ""}{c.whatsapp ? ` · ${c.whatsapp}` : ""}</span>
      </span>
      <span className="shrink-0 text-right">
        <span className={cn("block font-extrabold tabular-nums", c.balance_usd > 0.01 ? "text-[#B42318]" : "text-[#4F5B78]")}>{c.balance_usd > 0.01 ? usd(c.balance_usd) : "À jour"}</span>
        <span className={cn("block text-[13px] font-bold", n ? "text-[#1B7A45]" : "text-[#4F5B78]")}>{n ? `${n} au comptoir` : c.transit ? `${c.transit} en route` : "—"}</span>
      </span>
    </button>
  );
}

/* ───────────────────────── Dossier d'un client ───────────────────────── */

function ClientDetail({ code, autoAction, onBack, onEdit, onChanged }: { code: string; autoAction?: "pay" | "deliver"; onBack: () => void; onEdit: (client: ClientRow) => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [tab, setTab] = useState<"colis" | "factures" | "paiements" | "historique">("colis");
  const [dialog, setDialog] = useState<"pay" | "deliver" | "vip" | "tax" | null>(null);
  const [parcel, setParcel] = useState<Parcel | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [autoDone, setAutoDone] = useState(false);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [ticket, setTicket] = useState<string | null>(null);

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
  const finish = async (ticketFor?: string) => { setDialog(null); if (ticketFor) setTicket(ticketFor); await load(); onChanged(); };

  if (!detail) return (
    <div className="grid place-items-center gap-4 rounded-2xl bg-white px-4 py-20 text-center">
      {failed ? <>
        <p className="font-semibold text-red-800">{failed}</p>
        <div className="flex gap-2">
          <button type="button" onClick={onBack} className="h-11 rounded-xl border border-[#D5DBE7] px-4 font-bold">Retour</button>
          <button type="button" onClick={() => { setFailed(null); void load(); }} className="h-11 rounded-xl bg-[#0E1B3D] px-4 font-bold text-white">Réessayer</button>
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

  return (
    <section className="space-y-4">
      <button type="button" className="inline-flex h-11 items-center gap-2 rounded-xl px-1 font-bold" onClick={onBack}><ArrowLeft size={18} /> Retour</button>

      <div className="rounded-2xl bg-white p-4 sm:p-5">
        <div className="flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-1">
            <h1 className="text-[22px] font-extrabold leading-tight sm:text-[26px]">{fullName(c) || "Fiche à compléter"}</h1>
            <p className="mt-1 text-[15px] text-[#4F5B78]">{c.customer_code}{c.ville_name ? ` · ${c.ville_name}` : ""}</p>
            {!c.missing && <button type="button" onClick={() => setDialog("vip")}
              className={cn("mt-1.5 inline-flex h-11 items-center gap-2 rounded-xl border px-3 text-[15px] font-bold", vip ? "border-[#D4AF37] bg-[#FBF6E4] text-[#0E1B3D]" : "border-amber-300 bg-amber-50 text-amber-900")}>
              <Pencil size={15} />{vip ? `VIP · ${usd(Number(c.vip_price_per_lb))} / lb` : "Prix par livre à fixer"}</button>}
            <p className="mt-0.5 text-[15px]">{[c.whatsapp && `WhatsApp ${c.whatsapp}`, c.phone && `Tél. ${c.phone}`].filter(Boolean).join(" · ") || <span className="text-[#4F5B78]">Aucun contact</span>}</p>
            {wa && <a href={wa} target="_blank" rel="noreferrer" className="mt-1.5 inline-flex h-11 items-center gap-2 rounded-xl bg-[#25D366]/15 px-3 text-[15px] font-bold text-[#0F6E3A] hover:bg-[#25D366]/25"><WhatsAppIcon size={16} />Écrire au client</a>}
            {(c.email || c.pickup_location) && <p className="mt-0.5 truncate text-[14px] text-[#4F5B78]">{[c.email, c.pickup_location && `Retrait : ${c.pickup_location}`].filter(Boolean).join(" · ")}</p>}
          </div>
          <div className="text-right">
            <p className="text-[14px] font-semibold text-[#4F5B78]">Solde dû</p>
            <p className={cn("text-[26px] font-extrabold tabular-nums", balance > 0.01 ? "text-[#B42318]" : "text-[#1B7A45]")}>{balance > 0.01 ? usd(balance) : "À jour"}</p>
          </div>
        </div>
        <div className="mt-4 grid gap-2 sm:grid-cols-[1.4fr_1fr_auto]">
          <button type="button" disabled={!handable} onClick={() => setDialog("deliver")}
            className="inline-flex h-14 items-center justify-center gap-2 rounded-xl bg-[#0E1B3D] text-[17px] font-extrabold text-white hover:bg-[#1A2A55] disabled:opacity-40">
            <Package size={20} />{handable ? `Remettre ${handable} colis` : counter.length ? "Prix des colis spéciaux à fixer" : "Aucun colis au comptoir"}</button>
          <button type="button" disabled={!openInvoices.length} onClick={() => setDialog("pay")}
            className="inline-flex h-14 items-center justify-center gap-2 rounded-xl border-2 border-[#0E1B3D] bg-white text-[17px] font-extrabold disabled:opacity-40">
            <Wallet size={20} />Encaisser</button>
          <button type="button" onClick={() => onEdit({ ...c, transit: 0, ready: 0, invoiced: 0, ready_usd: 0, balance_usd: 0, balance_htg: 0 })}
            className="inline-flex h-14 items-center justify-center gap-2 rounded-xl border border-[#D5DBE7] px-5 font-bold">
            <Pencil size={17} />{c.missing ? "Créer la fiche" : "Modifier"}</button>
        </div>
      </div>

      <div className="overflow-hidden rounded-2xl bg-white">
        <div className="flex overflow-x-auto border-b border-[#EEF1F6] px-2" role="tablist">
          {tabs.map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}
              className={cn("h-12 shrink-0 border-b-[3px] px-4 text-[15px] font-bold", tab === key ? "border-[#D4AF37] text-[#0E1B3D]" : "border-transparent text-[#4F5B78]")}>{label}</button>
          ))}
        </div>

        {tab === "colis" && taxable.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-[#EEF1F6] px-4 py-2.5 sm:px-5">
            <span className="min-w-0 flex-1 text-[14px] text-[#4F5B78]">Touchez un colis pour corriger son poids, son prix, sa taxe ou le marquer spécial.</span>
            <button type="button" onClick={() => setDialog("tax")} className="inline-flex h-11 items-center gap-2 rounded-xl border border-[#D5DBE7] px-4 font-bold hover:bg-[#F6F8FB]">Mettre une taxe</button>
          </div>
        )}
        {(tab === "colis" || tab === "historique") && ((tab === "colis" ? current : delivered).length ? (tab === "colis" ? current : delivered).map((p) => (
          <button key={p.id} type="button" onClick={() => (tab === "historique" ? setTicket(p.id) : setParcel(p))} className="flex w-full items-center gap-3 border-t border-[#EEF1F6] px-4 py-3 text-left first:border-t-0 hover:bg-[#F6F8FB] sm:px-5">
            <div className="min-w-0 flex-1">
              <p className="truncate font-bold">{p.tracking || "—"}</p>
              <p className="truncate text-[14px] text-[#4F5B78]">{p.content || "—"} · {p.weight ? `${p.weight} lb` : "—"} · {day(tab === "historique" ? p.delivered_at : p.created_at)}{p.invoice_number ? ` · ${p.invoice_number}` : ""}</p>
              {p.special_pending && !p.invoice_id && <p className="text-[13px] font-bold text-amber-800">Colis spécial : prix à fixer</p>}
              {p.special && !p.special_pending && !p.invoice_id && <p className="text-[13px] font-bold text-amber-800">Colis spécial · prix fixe</p>}
              {p.tax_usd > 0 && <p className="text-[13px] font-semibold text-[#4F5B78]">dont taxe {usd(p.tax_usd)}</p>}
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1">
              <span className="font-extrabold tabular-nums">{p.price_usd ? usd(p.price_usd + p.tax_usd) : "—"}</span>
              {tab === "historique" ? <span className="inline-flex items-center gap-1 text-[13px] font-bold text-[#0E1B3D] underline underline-offset-2"><ReceiptText size={14} />Ticket</span> : <StatusTag status={p.status} />}
            </div>
          </button>
        )) : <Empty>{tab === "colis" ? "Aucun colis en cours." : "Aucun colis remis."}</Empty>)}
        {tab === "colis" && archived.length > 0 && (
          <div className="border-t border-[#EEF1F6]">
            <button type="button" onClick={() => setShowArchived((v) => !v)} className="h-12 w-full px-4 text-left font-bold text-[#4F5B78] sm:px-5">{showArchived ? "Masquer" : "Voir"} les colis archivés · {archived.length}</button>
            {showArchived && archived.map((p) => (
              <button key={p.id} type="button" onClick={() => setParcel(p)} className="flex w-full items-center gap-3 border-t border-[#EEF1F6] px-4 py-3 text-left opacity-75 hover:bg-[#F6F8FB] sm:px-5">
                <span className="min-w-0 flex-1"><span className="block truncate font-bold">{p.tracking || "—"}</span><span className="block truncate text-[14px] text-[#4F5B78]">{p.content || "—"} · archivé</span></span>
              </button>
            ))}
          </div>
        )}

        {tab === "factures" && (detail.invoices.length ? detail.invoices.map((i) => (
          <div key={i.id} className="flex items-center gap-3 border-t border-[#EEF1F6] px-4 py-3 first:border-t-0 sm:px-5">
            <div className="min-w-0 flex-1">
              <p className="truncate font-bold">{i.invoice_number}</p>
              <p className="text-[14px] text-[#4F5B78]">{day(i.created_at)} · {i.package_count} colis · total {usd(i.total_usd)}</p>
            </div>
            {!i.has_pdf ? <span className="shrink-0 text-right font-bold text-[#4F5B78]">en attente</span>
              : <span className={cn("shrink-0 text-right font-extrabold tabular-nums", i.remaining_usd > 0.009 ? "text-[#B42318]" : "text-[#1B7A45]")}>{i.remaining_usd > 0.009 ? `reste ${usd(i.remaining_usd)}` : "Payée"}</span>}
            {i.has_pdf && <button type="button" aria-label={`Ouvrir la facture ${i.invoice_number}`} onClick={() => openSecureDocument("invoice", i.id).catch((e) => notify.error((e as Error).message))}
              className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-[#D5DBE7] hover:bg-[#F6F8FB]"><FileText size={18} /></button>}
            {!i.paid && !hasDelivered(i.id) && <button type="button" aria-label={`Annuler la facture ${i.invoice_number}`} onClick={() => setUndo({ kind: "invoice", row: i })}
              className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-[#D5DBE7] text-[#B42318] hover:bg-red-50"><X size={18} /></button>}
          </div>
        )) : <Empty>Aucune facture.</Empty>)}

        {tab === "paiements" && (detail.payments.length ? detail.payments.map((p) => (
          <div key={p.id} className="flex items-center gap-3 border-t border-[#EEF1F6] px-4 py-3 first:border-t-0 sm:px-5">
            <div className="min-w-0 flex-1">
              <p className="font-bold">{p.method}{p.reference ? ` · ${p.reference}` : ""}</p>
              <p className="truncate text-[14px] text-[#4F5B78]">{when(p.created_at)} · {p.invoice_number}{p.received_by ? ` · ${p.received_by}` : ""}</p>
            </div>
            <span className="shrink-0 font-extrabold tabular-nums text-[#1B7A45]">{amountIn(p.amount, p.currency)}</span>
            <a href={`/espace-dokasav/recu/${p.id}`} aria-label={`Reçu du paiement ${p.invoice_number}`}
              className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-[#D5DBE7] hover:bg-[#F6F8FB]"><ReceiptText size={18} /></a>
            {p.cancellable && <button type="button" aria-label="Annuler ce paiement" onClick={() => setUndo({ kind: "payment", row: p })}
              className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-[#D5DBE7] text-[#B42318] hover:bg-red-50"><X size={18} /></button>}
          </div>
        )) : <Empty>Aucun paiement.</Empty>)}
      </div>

      {dialog === "deliver" && <DeliverDialog parcels={counter} invoices={detail.invoices} onClose={() => setDialog(null)} onDone={finish} />}
      {dialog === "pay" && <PayDialog invoices={openInvoices} onClose={() => setDialog(null)} onDone={finish} />}
      {dialog === "tax" && <TaxDialog parcels={taxable} onClose={() => setDialog(null)} onDone={finish} />}
      {dialog === "vip" && <VipDialog customerCode={c.customer_code} current={Number(c.vip_price_per_lb) || 0} onClose={() => setDialog(null)} onDone={finish} />}
      {undo && <UndoDialog undo={undo} onClose={() => setUndo(null)} onDone={async () => { setUndo(null); await finish(); }} />}
      {ticket && <RemiseTicketOverlay packageId={ticket} onClose={() => setTicket(null)} />}
      {parcel && <ParcelDialog parcel={parcel} onClose={() => setParcel(null)} onDone={async () => { setParcel(null); await finish(); }} />}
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
    <div className="grid place-items-center gap-4 rounded-2xl bg-white px-4 py-20 text-center">
      {failed ? <><p className="font-semibold text-red-800">{failed}</p>
        <button type="button" onClick={() => { setFailed(null); void load(); }} className="h-11 rounded-xl bg-[#0E1B3D] px-4 font-bold text-white">Réessayer</button></> : <Spinner />}
    </div>
  );
  const todayRow = report.days[report.days.length - 1];
  const balance = report.balance_usd ?? 0;
  const [thisMonth, lastMonth] = report.months;
  const q = filter.trim().toLowerCase();
  const history = q ? report.history.filter((h) => [h.action, h.details, h.ref, h.customer_code, h.by].some((v) => v.toLowerCase().includes(q))) : report.history;

  return (
    <section className="space-y-5">
      {report.start_label && <p className="rounded-xl bg-white px-4 py-3 text-[14px] font-semibold text-[#4F5B78]">Chiffres à partir des colis entrés en conduce depuis le {report.start_label}.</p>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Aujourd’hui" value={usd(todayRow?.total_usd ?? 0)} sub={todayRow?.count ? `${received(todayRow)} · ${todayRow.count} paiement${todayRow.count > 1 ? "s" : ""}` : "Aucun paiement"} />
        <Stat label={thisMonth ? `En ${monthName(thisMonth.key).split(" ")[0]}` : "Ce mois"} value={usd(thisMonth?.total_usd ?? 0)} sub={thisMonth ? `${thisMonth.delivered} colis remis` : ""} />
        <Stat label={lastMonth ? `En ${monthName(lastMonth.key).split(" ")[0]}` : "Mois dernier"} value={usd(lastMonth?.total_usd ?? 0)} sub={lastMonth ? `${lastMonth.delivered} colis remis` : ""} />
        <Stat label="À recevoir" value={balance > 0.01 ? usd(balance) : "À jour"} tone={balance > 0.01 ? "text-[#B42318]" : "text-[#1B7A45]"} sub="Factures non payées" />
      </div>

      <Panel title="Argent reçu · 30 derniers jours">
        <DayChart days={report.days} />
      </Panel>

      <Panel title="Par mois">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-left text-[15px]">
            <thead className="text-[13px] uppercase tracking-wide text-[#4F5B78]">
              <tr><th className="px-4 py-2 sm:px-5">Mois</th><th className="px-2 py-2">Reçu</th><th className="px-2 py-2 text-right">Total ≈ USD</th><th className="px-2 py-2 text-right">Paiements</th><th className="px-4 py-2 text-right sm:px-5">Colis remis</th></tr>
            </thead>
            <tbody>
              {report.months.map((m) => (
                <tr key={m.key} className="border-t border-[#EEF1F6]">
                  <td className="px-4 py-3 font-bold capitalize sm:px-5">{monthName(m.key)}</td>
                  <td className="px-2 py-3 text-[#4F5B78]">{received(m)}</td>
                  <td className="px-2 py-3 text-right font-extrabold tabular-nums">{m.total_usd ? usd(m.total_usd) : "—"}</td>
                  <td className="px-2 py-3 text-right tabular-nums">{m.count || "—"}</td>
                  <td className="px-4 py-3 text-right tabular-nums sm:px-5">{m.delivered || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title={`Historique Dokasav · ${report.history.length} dernières actions`}>
        <div className="border-b border-[#EEF1F6] px-4 py-3 sm:px-5">
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filtrer : facture, client, action…" aria-label="Filtrer l’historique"
            className="h-11 w-full rounded-xl border border-[#D5DBE7] px-3 text-[16px] outline-none focus:border-[#0E1B3D] sm:max-w-sm" />
        </div>
        {history.length ? history.map((h) => (
          <div key={h.id} className="flex items-start gap-3 border-t border-[#EEF1F6] px-4 py-3 first:border-t-0 sm:px-5">
            <div className="min-w-0 flex-1">
              <p className="font-bold">{h.action}</p>
              <p className="break-words text-[14px] text-[#4F5B78]">{h.details || h.ref}</p>
              <p className="text-[13px] text-[#4F5B78]">{stamp(h.created_at)}{h.by ? ` · ${h.by}` : ""}</p>
            </div>
            {h.customer_code && <button type="button" onClick={() => onOpenClient(h.customer_code)} className="h-11 shrink-0 rounded-xl border border-[#D5DBE7] px-3 font-bold hover:bg-[#F6F8FB]">{h.customer_code}</button>}
          </div>
        )) : <Empty>{q ? "Aucune action ne correspond." : "Aucune action enregistrée."}</Empty>}
      </Panel>
    </section>
  );
}

function Stat({ label, value, sub, tone = "text-[#0E1B3D]" }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded-2xl bg-white p-4">
      <p className="text-[14px] font-semibold text-[#4F5B78]">{label}</p>
      <p className={cn("mt-1 text-[22px] font-extrabold tabular-nums sm:text-[26px]", tone)}>{value}</p>
      {sub && <p className="mt-0.5 text-[13px] text-[#4F5B78]">{sub}</p>}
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
        {shown ? <><b className="capitalize">{dayName(shown.key, { weekday: "long", day: "numeric", month: "long" })}</b> · <b className="tabular-nums">{usd(shown.total_usd)}</b><span className="block text-[14px] text-[#4F5B78]">{shown.count ? `${received(shown)} · ${shown.count} paiement${shown.count > 1 ? "s" : ""}` : "Aucun paiement"}{shown.delivered ? ` · ${shown.delivered} colis remis` : ""}</span></>
          : <><b className="tabular-nums">{usd(total)}</b> en 30 jours<span className="block text-[14px] text-[#4F5B78]">Touchez une barre pour le détail du jour.</span></>}
      </p>
      <div className="relative mt-2 h-44 touch-pan-y sm:h-52" onMouseLeave={() => setActive(null)}
        onPointerDown={(e) => { const r = e.currentTarget.getBoundingClientRect(); setActive(Math.min(days.length - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * days.length)))); }}>
        <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-[#E3E7F0]" />
        <span className="pointer-events-none absolute right-0 top-1 z-10 rounded bg-white/85 px-1 text-[12px] tabular-nums text-[#4F5B78]">{usd(top)}</span>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 border-t border-[#C9D0DE]" />
        <div className="absolute inset-0 flex items-end gap-[2px]">
          {days.map((d, i) => (
            <button key={d.key} type="button" onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onClick={() => setActive(i)}
              aria-label={`${dayName(d.key, { day: "numeric", month: "long" })} : ${usd(d.total_usd)}`}
              className="flex h-full flex-1 items-end outline-none focus-visible:ring-2 focus-visible:ring-[#D4AF37]">
              <span className={cn("block w-full rounded-t-[4px]", active === i ? "bg-[#D4AF37]" : "bg-[#0E1B3D]")}
                style={{ height: d.total_usd > 0 ? `max(3px, ${(d.total_usd / top) * 100}%)` : "0" }} />
            </button>
          ))}
        </div>
      </div>
      <div className="mt-1.5 flex gap-[2px] text-[12px] text-[#4F5B78]" aria-hidden="true">
        {days.map((d, i) => <span key={d.key} className={cn("relative h-4 flex-1", i === days.length - 1 && "text-right")}>
          {(i === 0 || i === 10 || i === 20 || i === days.length - 1) && <span className={cn("absolute top-0 whitespace-nowrap", i === days.length - 1 ? "right-0" : i === 0 ? "left-0" : "left-1/2 -translate-x-1/2")}>{i === days.length - 1 ? "Auj." : dayName(d.key)}</span>}
        </span>)}
      </div>
      <details className="mt-3">
        <summary className="inline-flex h-11 cursor-pointer items-center font-bold underline underline-offset-2">Voir en tableau</summary>
        <table className="mt-1 w-full text-[14px]">
          <tbody>
            {[...days].reverse().map((d) => (
              <tr key={d.key} className="border-t border-[#EEF1F6]">
                <td className="py-2 capitalize">{dayName(d.key, { weekday: "short", day: "numeric", month: "short" })}</td>
                <td className="py-2 text-[#4F5B78]">{received(d)}</td>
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

const fieldClass = "h-12 w-full rounded-xl border border-[#D5DBE7] bg-white px-3 text-[16px] outline-none focus:border-[#0E1B3D]";
const areaClass = "w-full rounded-xl border border-[#D5DBE7] bg-white px-3 py-2.5 text-[15px] outline-none focus:border-[#0E1B3D]";

function SettingsView() {
  const [data, setData] = useState<SettingsData | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [brand, setBrand] = useState<DokasavBrand | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ kind: "new" } | { kind: "password"; account: Account } | null>(null);
  const load = useCallback(async () => {
    try { const json = await api<SettingsData>("GET", "?settings=1"); setData(json); setBrand(json.brand); setFailed(null); }
    catch (e) { setFailed((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (key: string, body: Record<string, unknown>, done: string) => {
    setBusy(key);
    try { await api("POST", "", body); notify.success(done); await load(); return true; }
    catch (e) { notify.error((e as Error).message); return false; }
    finally { setBusy(null); }
  };

  if (!data || !brand) return (
    <div className="grid place-items-center gap-4 rounded-2xl bg-white px-4 py-20 text-center">
      {failed ? <><p className="font-semibold text-red-800">{failed}</p>
        <button type="button" onClick={() => { setFailed(null); void load(); }} className="h-11 rounded-xl bg-[#0E1B3D] px-4 font-bold text-white">Réessayer</button></> : <Spinner />}
    </div>
  );
  const set = (k: keyof DokasavBrand) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setBrand({ ...brand, [k]: e.target.value });
  const changed = JSON.stringify(brand) !== JSON.stringify(data.brand);

  return (
    <section className="space-y-5">
      <Panel title="Factures, reçus et tickets">
        <div className="space-y-3 p-4 sm:p-5">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Téléphone / WhatsApp"><input className={fieldClass} value={brand.phone} onChange={set("phone")} inputMode="tel" maxLength={60} /></Field>
            <Field label="Courriel"><input className={fieldClass} value={brand.email} onChange={set("email")} inputMode="email" maxLength={120} /></Field>
            <Field label="Adresse"><input className={fieldClass} value={brand.address} onChange={set("address")} maxLength={200} /></Field>
          </div>
          <Field label="Bas de page des factures"><textarea className={cn(areaClass, "min-h-16")} value={brand.footer} onChange={set("footer")} maxLength={600} placeholder="Merci de votre confiance." /></Field>
          <Field label="Conseils aux clients · un par ligne"><textarea className={cn(areaClass, "min-h-32")} value={brand.advice} onChange={set("advice")} maxLength={4000} placeholder={DEFAULT_DOKASAV_ADVICE.join("\n")} /></Field>
          <p className="text-[14px] text-[#4F5B78]">Une case vide n’est pas imprimée. Sans conseils, les conseils proposés ci-dessus sont imprimés.</p>
          <button type="button" disabled={!changed || busy !== null} onClick={() => void run("brand", { action: "save_brand", brand }, "Coordonnées enregistrées")}
            className="inline-flex h-12 items-center gap-2 rounded-xl bg-[#0E1B3D] px-5 font-extrabold text-white disabled:opacity-40">{busy === "brand" ? <Spinner /> : <Check size={18} />}Enregistrer</button>
        </div>
      </Panel>

      <Panel title="Messages automatiques aux clients">
        <div className="flex items-center gap-4 p-4 sm:p-5">
          <div className="min-w-0 flex-1">
            <p className="font-bold">« Colis reçu à Miami » et « colis disponible »</p>
            <p className="text-[14px] text-[#4F5B78]">Courriel au nom de Dokasav (avec vos coordonnées) et notification sur le téléphone du client. Désactivé : aucun des deux n’est envoyé.</p>
          </div>
          <button type="button" role="switch" aria-checked={data.notify_enabled} aria-label="Messages automatiques aux clients" disabled={busy !== null}
            onClick={() => void run("notify", { action: "save_notify", enabled: !data.notify_enabled }, data.notify_enabled ? "Messages automatiques désactivés" : "Messages automatiques activés")}
            className={cn("relative h-11 w-[76px] shrink-0 rounded-full outline-none transition focus-visible:ring-2 focus-visible:ring-[#D4AF37] focus-visible:ring-offset-2 disabled:opacity-50", data.notify_enabled ? "bg-[#1B7A45]" : "bg-[#C9D0DE]")}>
            <span className={cn("absolute top-1 h-9 w-9 rounded-full bg-white shadow transition-all", data.notify_enabled ? "left-[36px]" : "left-1")} />
          </button>
        </div>
      </Panel>

      <Panel title={`Comptes Dokasav · ${data.accounts.length}`} action={data.can_manage ? <button type="button" onClick={() => setDialog({ kind: "new" })} className="inline-flex h-11 items-center gap-1.5 rounded-xl bg-[#D4AF37] px-3 font-bold text-[#0E1B3D]"><UserPlus size={16} />Nouveau</button> : undefined}>
        {data.accounts.map((a) => (
          <div key={a.id} className="flex flex-wrap items-center gap-3 border-t border-[#EEF1F6] px-4 py-3 first:border-t-0 sm:px-5">
            <div className="min-w-0 flex-1">
              <p className="truncate font-bold">{a.name || a.username}
                {a.owner && <span className="ml-2 rounded-full bg-[#FBF6E4] px-2 py-0.5 text-[12px] font-bold text-[#0E1B3D]">Principal</span>}
                {a.me && <span className="ml-2 rounded-full bg-[#EEF1F6] px-2 py-0.5 text-[12px] font-bold">Vous</span>}
                {a.blocked && <span className="ml-2 rounded-full bg-red-50 px-2 py-0.5 text-[12px] font-bold text-[#B42318]">Bloqué</span>}
                {a.blocked === null && <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-[12px] font-bold text-amber-900">État inconnu</span>}</p>
              <p className="truncate text-[14px] text-[#4F5B78]">Identifiant : {a.username}{a.phone ? ` · ${a.phone}` : ""}</p>
            </div>
            {data.can_manage && <div className="flex gap-2">
              <button type="button" disabled={busy !== null} onClick={() => setDialog({ kind: "password", account: a })} className="inline-flex h-11 disabled:opacity-40 items-center gap-1.5 rounded-xl border border-[#D5DBE7] px-3 font-bold hover:bg-[#F6F8FB]"><KeyRound size={16} />Mot de passe</button>
              {!a.me && a.blocked !== null && <button type="button" disabled={busy !== null} onClick={() => void run(a.id, { action: "block_account", account_id: a.id, blocked: !a.blocked }, a.blocked ? "Compte débloqué" : "Compte bloqué")}
                className={cn("h-11 rounded-xl border px-3 font-bold disabled:opacity-40", a.blocked ? "border-[#1B7A45] text-[#1B7A45]" : "border-red-200 text-[#B42318] hover:bg-red-50")}>{busy === a.id ? <Spinner /> : a.blocked ? "Débloquer" : "Bloquer"}</button>}
            </div>}
          </div>
        ))}
        {!data.can_manage && <p className="border-t border-[#EEF1F6] px-4 py-3 text-[14px] text-[#4F5B78] sm:px-5">Seul le compte principal gère les comptes.</p>}
      </Panel>

      {dialog?.kind === "new" && <AccountDialog onClose={() => setDialog(null)} onSave={async (body) => { if (await run("new", { action: "create_account", ...body }, "Compte créé")) setDialog(null); }} busy={busy === "new"} />}
      {dialog?.kind === "password" && <PasswordDialog account={dialog.account} onClose={() => setDialog(null)} busy={busy === "password"}
        onSave={async (password) => { if (await run("password", { action: "reset_account_password", account_id: dialog.account.id, password }, "Mot de passe changé")) setDialog(null); }} />}
    </section>
  );
}

function AccountDialog({ onClose, onSave, busy }: { onClose: () => void; onSave: (body: Record<string, string>) => Promise<void>; busy: boolean }) {
  const [f, setF] = useState({ prenom: "", nom: "", phone: "", username: "", password: "" });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const u = f.username.trim();
  const ok = f.prenom.trim() && /^[a-z0-9](?:[a-z0-9._-]{1,38})[a-z0-9]$/i.test(u) && !u.includes("..") && f.password.length >= 10;
  return (
    <Modal title="Nouveau compte Dokasav" busy={busy} onClose={onClose} footer={
      <button type="button" disabled={!ok || busy} onClick={() => void onSave(f)} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-[#0E1B3D] text-[16px] font-extrabold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Créer le compte</button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Prénom *"><input className={fieldClass} value={f.prenom} onChange={set("prenom")} maxLength={60} autoFocus /></Field>
        <Field label="Nom"><input className={fieldClass} value={f.nom} onChange={set("nom")} maxLength={60} /></Field>
        <Field label="Téléphone"><input className={fieldClass} value={f.phone} onChange={set("phone")} inputMode="tel" maxLength={30} /></Field>
        <Field label="Identifiant de connexion *"><input className={fieldClass} value={f.username} onChange={set("username")} autoCapitalize="none" autoComplete="off" placeholder="ex. marie.dokasav" maxLength={40} /></Field>
      </div>
      <div className="mt-3"><Field label="Mot de passe * (10 caractères minimum)"><input className={fieldClass} type="text" value={f.password} onChange={set("password")} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} /></Field></div>
      <p className="mt-2 text-[14px] text-[#4F5B78]">Donnez l’identifiant et le mot de passe à l’employé. Il se connecte sur la page Dokasav et voit le même espace que vous.</p>
    </Modal>
  );
}

function PasswordDialog({ account, onClose, onSave, busy }: { account: Account; onClose: () => void; onSave: (password: string) => Promise<void>; busy: boolean }) {
  const [password, setPassword] = useState("");
  return (
    <Modal title={`Mot de passe · ${account.name || account.username}`} busy={busy} onClose={onClose} footer={
      <button type="button" disabled={password.length < 10 || busy} onClick={() => void onSave(password)} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-[#0E1B3D] text-[16px] font-extrabold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Changer</button>}>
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
      {toInvoice.length > 0 && toInvoice.every((p) => p.invoiceable) && <button type="button" disabled={busy || amount > 0 || invalid || tooMany} title={amount > 0 ? "Videz le montant pour facturer sans encaisser" : undefined} onClick={() => run("invoice")} className="h-12 rounded-xl px-3 font-bold text-[#0E1B3D] underline underline-offset-2 disabled:opacity-40">Facturer sans remettre</button>}
      <button type="button" disabled={busy || !rows.length || invalid || tooMany} onClick={() => run("deliver")} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-[#0E1B3D] text-[16px] font-extrabold text-white disabled:opacity-40">
        {busy ? <Spinner /> : <Check size={18} />}Remettre {rows.length} colis{amount > 0 ? ` · ${amountIn(amount, line.currency)}` : ""}</button>
    </>}>
      {deliverable.length > 1 && (
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[14px] font-bold text-[#4F5B78]">{rows.length} / {deliverable.length} choisis</span>
          <button type="button" className="h-11 rounded-xl px-3 font-bold underline underline-offset-2"
            onClick={() => setPicked(allPicked ? new Set() : new Set(deliverable.slice(0, MAX_DELIVER_PARCELS).map((p) => p.id)))}>{allPicked ? "Aucun" : "Tout choisir"}</button>
        </div>
      )}
      {tooMany && <p role="alert" className="mb-2 rounded-xl bg-amber-50 p-3 text-[14px] font-semibold text-amber-900">{MAX_DELIVER_PARCELS} colis au maximum par remise.</p>}
      <div className="divide-y divide-[#EEF1F6] rounded-xl border border-[#E3E7F0]">
        {parcels.map((p) => (
          <label key={p.id} className={cn("flex min-h-[48px] items-center gap-3 px-3 py-2.5", blocked(p) ? "opacity-60" : "cursor-pointer")}>
            <input type="checkbox" className="h-5 w-5 accent-[#0E1B3D]" checked={picked.has(p.id)} disabled={blocked(p)} onChange={() => toggle(p.id)} />
            <span className="min-w-0 flex-1"><span className="block truncate font-bold">{p.tracking}</span><span className="block truncate text-[14px] text-[#4F5B78]">{blocked(p) ? "Colis spécial : prix à fixer" : p.content || "—"}{p.invoice_number ? ` · ${p.invoice_number}` : ""}</span></span>
            <span className="shrink-0 font-bold tabular-nums">{p.price_usd ? usd(p.price_usd + p.tax_usd) : "—"}</span>
          </label>
        ))}
      </div>
      <div className="mt-4 flex items-baseline justify-between rounded-xl bg-[#F6F8FB] px-4 py-3">
        <span className="font-bold">À payer</span>
        <span className="text-right"><b className="text-[20px] tabular-nums">{usd(due.usd)}</b>{due.htg > 0 && <span className="block text-[14px] text-[#4F5B78]">≈ {htg(due.htg)}</span>}</span>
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
        notify.success(`Facture ${undo.row.invoice_number} annulée`);
      } else {
        await api("POST", "", { action: "cancel_payment", payment_id: undo.row.id });
        notify.success("Paiement annulé");
      }
      await onDone();
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Modal title={isInvoice ? "Annuler la facture" : "Annuler le paiement"} busy={busy} onClose={onClose} footer={<>
      <button type="button" disabled={busy} onClick={onClose} className="h-12 rounded-xl border border-[#D5DBE7] px-4 font-bold">Garder</button>
      <button type="button" disabled={busy} onClick={run} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-[#B42318] text-[16px] font-extrabold text-white disabled:opacity-40">
        {busy ? <Spinner /> : <X size={18} />}{isInvoice ? "Annuler la facture" : "Annuler le paiement"}</button>
    </>}>
      {undo.kind === "invoice" ? <>
        <p className="text-[17px] font-bold">{undo.row.invoice_number} · {usd(undo.row.total_usd)} · {undo.row.package_count} colis</p>
        <p className="mt-2 text-[15px] text-[#4F5B78]">Les colis reviennent au comptoir, sans facture. Vous pourrez les corriger puis les refacturer.</p>
      </> : <>
        <p className="text-[17px] font-bold">{amountIn(undo.row.amount, undo.row.currency)} · {undo.row.method} · {undo.row.invoice_number}</p>
        <p className="mt-2 text-[15px] text-[#4F5B78]">Le montant est retiré de la facture, qui redevient à payer.</p>
      </>}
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
      <button type="button" disabled={busy || amount <= 0} onClick={confirm} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-[#0E1B3D] text-[16px] font-extrabold text-white disabled:opacity-40">
        {busy ? <Spinner /> : <Check size={18} />}Enregistrer{amount > 0 ? ` · ${amountIn(amount, line.currency)}` : ""}</button>}>
      <div className="flex items-baseline justify-between rounded-xl bg-[#F6F8FB] px-4 py-3">
        <span className="font-bold">Solde dû · {invoices.length} facture{invoices.length > 1 ? "s" : ""}</span>
        <span className="text-right"><b className="text-[20px] tabular-nums text-[#B42318]">{usd(dueUsd)}</b><span className="block text-[14px] text-[#4F5B78]">≈ {htg(dueHtg)}</span></span>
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
        <p className="mb-1.5 text-[14px] font-bold text-[#4F5B78]">Moyen de paiement</p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {PAYMENT_METHODS.map((m) => (
            <button key={m} type="button" onClick={() => pick(m)} aria-pressed={line.payment_method === m}
              className={cn("h-11 rounded-xl border text-[15px] font-bold", line.payment_method === m ? "border-[#0E1B3D] bg-[#0E1B3D] text-white" : "border-[#D5DBE7] bg-white")}>{m === "Virement bancaire" ? "Virement" : m}</button>
          ))}
        </div>
      </div>
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <p className="text-[14px] font-bold text-[#4F5B78]">Montant reçu{optional ? " (vide = rien reçu)" : ""}</p>
          <div className="flex rounded-lg border border-[#D5DBE7] p-0.5">
            {(["HTG", "USD"] as const).map((cur) => (
              <button key={cur} type="button" disabled={!currencies.includes(cur)} onClick={() => setLine({ ...line, currency: cur, amount: "" })}
                className={cn("h-11 min-w-[52px] rounded-md px-3 text-[14px] font-bold disabled:opacity-30", line.currency === cur ? "bg-[#0E1B3D] text-white" : "")}>{cur}</button>
            ))}
          </div>
        </div>
        <div className="flex gap-2">
          <input inputMode="decimal" value={line.amount} onChange={(e) => setLine({ ...line, amount: e.target.value })} placeholder="0" aria-label="Montant reçu" aria-invalid={invalid}
            className={cn("h-12 min-w-0 flex-1 rounded-xl border px-4 text-[20px] font-extrabold tabular-nums outline-none focus:border-[#0E1B3D] focus:ring-2 focus:ring-[#0E1B3D]/15", invalid ? "border-red-500" : "border-[#D5DBE7]")} />
          <button type="button" onClick={() => setLine({ ...line, amount: all })} className="h-12 shrink-0 rounded-xl border border-[#0E1B3D] px-4 font-bold">Tout · {amountIn(Number(all), line.currency)}</button>
        </div>
      </div>
      {line.payment_method !== "Espèces" && (
        <input value={line.payment_reference} onChange={(e) => setLine({ ...line, payment_reference: e.target.value })} placeholder={`Référence ${line.payment_method}`} aria-label="Référence du paiement"
          className="h-12 w-full rounded-xl border border-[#D5DBE7] px-4 text-[16px] outline-none focus:border-[#0E1B3D]" />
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
    ville_id: client?.ville_id ?? "",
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
  const input = "h-12 w-full rounded-xl border border-[#D5DBE7] bg-white px-3 text-[16px] outline-none focus:border-[#0E1B3D] disabled:bg-[#F6F8FB]";
  return (
    <Modal title={creating ? "Nouveau client" : "Modifier la fiche"} busy={busy} onClose={onClose} footer={
      <button type="button" disabled={busy || !f.fullname.trim() || !f.customer_code.trim() || !f.vip_price_per_lb.trim()} onClick={save}
        className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-[#0E1B3D] text-[16px] font-extrabold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Enregistrer</button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Code client MCPACK *"><input className={input} value={f.customer_code} onChange={set("customer_code")} placeholder="MC-12345" disabled={!creating || Boolean(client?.missing)} autoCapitalize="characters" /></Field>
        <Field label="Prix par livre (USD) *"><input className={input} value={f.vip_price_per_lb} onChange={set("vip_price_per_lb")} inputMode="decimal" placeholder="2,50" /></Field>
        <Field label="Prénom *"><input className={input} value={f.fullname} onChange={set("fullname")} /></Field>
        <Field label="Nom"><input className={input} value={f.surname} onChange={set("surname")} /></Field>
        <Field label="WhatsApp"><input className={input} value={f.whatsapp} onChange={set("whatsapp")} inputMode="tel" /></Field>
        <Field label="Téléphone"><input className={input} value={f.phone} onChange={set("phone")} inputMode="tel" /></Field>
        <Field label="E-mail"><input className={input} value={f.email} onChange={set("email")} type="email" /></Field>
        <Field label="Ville de retrait">
          <select className={input} value={f.ville_id} onChange={set("ville_id")}>
            <option value="">—</option>
            {villes.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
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
      <div className="flex max-h-[94dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-2xl bg-white sm:rounded-2xl">
        <div className="flex items-center gap-2 border-b border-[#EEF1F6] px-4 py-3 sm:px-5">
          <h2 className="flex-1 text-[19px] font-extrabold">{title}</h2>
          <button type="button" className="grid h-11 w-11 place-items-center rounded-xl hover:bg-[#F6F8FB]" onClick={onClose} disabled={busy} aria-label="Fermer"><X size={20} /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>
        <div className="flex flex-wrap items-center gap-2 border-t border-[#EEF1F6] px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3 sm:px-5">{footer}</div>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block"><span className="text-[14px] font-bold text-[#4F5B78]">{label}</span><div className="mt-1">{children}</div></label>;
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
      <button type="button" disabled={busy || !price.trim()} onClick={save} className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-[#0E1B3D] text-[16px] font-extrabold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Enregistrer</button>}>
      <Field label="Prix par livre (USD)">
        <input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" placeholder="2,50" autoFocus
          className="h-12 w-full rounded-xl border border-[#D5DBE7] px-4 text-[20px] font-extrabold tabular-nums outline-none focus:border-[#0E1B3D]" />
      </Field>
      <label className="mt-4 flex min-h-[48px] cursor-pointer items-center gap-3 rounded-xl border border-[#E3E7F0] px-3 py-2">
        <input type="checkbox" className="h-5 w-5 accent-[#0E1B3D]" checked={reprice} onChange={(e) => setReprice(e.target.checked)} />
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
  const input = "h-12 w-full rounded-xl border border-[#D5DBE7] bg-white px-3 text-[16px] outline-none focus:border-[#0E1B3D]";
  return (
    <Modal title="Mettre une taxe" busy={busy} onClose={onClose} footer={
      <button type="button" disabled={busy || !valid || !picked.size} onClick={save}
        className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-[#0E1B3D] text-[16px] font-extrabold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}{`Mettre la taxe (${picked.size})`}</button>}>
      <Field label="Taxe par colis (USD) · 0 pour retirer"><input className={input} value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="ex. 5,00" /></Field>
      <div className="mt-4 flex items-center justify-between">
        <p className="text-[15px] font-bold">Colis</p>
        <button type="button" onClick={() => setPicked(all ? new Set() : new Set(parcels.map((p) => p.id)))} className="h-11 px-2 text-[15px] font-bold underline underline-offset-2">{all ? "Tout décocher" : "Tout cocher"}</button>
      </div>
      <div className="mt-1 max-h-[45vh] overflow-y-auto rounded-xl border border-[#EEF1F6]">
        {parcels.map((p) => (
          <label key={p.id} className="flex min-h-[52px] cursor-pointer items-center gap-3 border-t border-[#EEF1F6] px-3 py-2 first:border-t-0 hover:bg-[#F6F8FB]">
            <input type="checkbox" className="h-5 w-5 shrink-0" checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
            <span className="min-w-0 flex-1"><span className="block truncate font-bold">{p.tracking || "—"}</span><span className="block truncate text-[14px] text-[#4F5B78]">{p.content || "—"}{p.special ? " · spécial" : ""}</span></span>
            <span className="shrink-0 text-right text-[14px] tabular-nums text-[#4F5B78]">{p.tax_usd > 0 ? `taxe ${usd(p.tax_usd)}` : "sans taxe"}</span>
          </label>
        ))}
      </div>
    </Modal>
  );
}

function ParcelDialog({ parcel: p, onClose, onDone }: { parcel: Parcel; onClose: () => void; onDone: () => Promise<void> }) {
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
  const input = "h-12 w-full rounded-xl border border-[#D5DBE7] bg-white px-3 text-[16px] outline-none focus:border-[#0E1B3D]";
  return (
    <Modal title={p.tracking || "Colis"} busy={busy} onClose={onClose} footer={locked
      ? <button type="button" onClick={onClose} className="h-12 flex-1 rounded-xl border border-[#D5DBE7] font-bold">Fermer</button>
      : <button type="button" disabled={busy || (!kind && !Object.keys(edits).length)} onClick={save}
          className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-[#0E1B3D] text-[16px] font-extrabold text-white disabled:opacity-40">{busy ? <Spinner /> : <Check size={18} />}Enregistrer</button>}>
      <div className="flex flex-wrap items-center gap-2">
        <StatusTag status={p.status} />
        {p.special && <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[13px] font-bold text-amber-900">Spécial{p.special_kind ? ` · ${p.special_kind}` : ""}</span>}
        {p.invoice_number && <span className="text-[14px] font-semibold text-[#4F5B78]">Facture {p.invoice_number}</span>}
      </div>
      {locked ? (
        <p className="mt-4 rounded-xl bg-[#F6F8FB] p-3 text-[15px]">{p.archived ? "Colis archivé." : "Colis facturé ou remis : il ne se modifie plus."}</p>
      ) : (
        <div className="mt-4 grid grid-cols-2 gap-3">
          <Field label="Poids (lb)"><input className={input} value={f.weight} onChange={set("weight")} inputMode="decimal" /></Field>
          <Field label={p.special ? "Prix spécial (USD)" : "Prix (USD)"}><input className={input} value={f.price_usd} onChange={set("price_usd")} inputMode="decimal" placeholder={p.special_pending ? "à fixer" : ""} /></Field>
          <Field label="Taxe (USD)"><input className={input} value={f.tax_usd} onChange={set("tax_usd")} inputMode="decimal" placeholder="0" /></Field>
          <div className="flex items-end pb-1 text-[14px] text-[#4F5B78]">{p.tax_usd > 0 ? "Mettre 0 pour retirer la taxe." : "Sans taxe pour l’instant."}</div>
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
      {!p.invoice_id && (
        <button type="button" disabled={busy} onClick={() => run({ action: "archive_parcel", package_id: p.id, archived: !p.archived }, p.archived ? "Colis désarchivé" : "Colis archivé")}
          className="mt-4 h-11 w-full rounded-xl font-bold text-[#B42318] underline underline-offset-2 disabled:opacity-40">{p.archived ? "Désarchiver" : "Archiver ce colis"}</button>
      )}
    </Modal>
  );
}
