"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeft, FileText, HandCoins, LogOut, PackageCheck, Pencil, RefreshCw, Search, Truck, UserPlus, Users, X
} from "@/components/icons";
import { Spinner } from "@/components/Loader";
import { supabase } from "@/lib/supabase";
import { notify } from "@/lib/notify";
import { openSecureDocument } from "@/lib/secure-document";
import { PAYMENT_METHODS, currenciesForMethod } from "@/lib/payment-allocation";
import { DUPLICATE_CANCELLED_REASON, DUPLICATE_CANCELLED_REMISE, sendWithDuplicateGuard } from "@/lib/duplicate-payment";

/**
 * ESPACE PARTENAIRE DOKASAV
 * Dokasav gère ici SES clients (liste Dokasav) : fiches, colis, factures,
 * encaissements et remises. Rien n'est lu directement dans la base : tout
 * passe par /api/dokasav-portal, qui refuse tout client hors de la liste.
 */
type Ville = { id: string; name: string };
type ClientRow = {
  customer_code: string; fullname: string; surname: string; missing?: boolean;
  whatsapp?: string; phone?: string; email?: string; ville_id?: string; ville_name?: string;
  account_type?: string; pickup_location?: string; created_at?: string | null;
  transit: number; ready: number; invoiced: number; ready_usd: number; balance_usd: number; balance_htg: number;
};
type Parcel = {
  id: string; tracking: string; content: string; weight: number; quantity: number; status: string; archived: boolean;
  price_usd: number; tax_usd: number; invoice_id: string | null; invoice_number: string; invoiceable: boolean;
  special_pending: boolean; created_at: string; delivered_at: string | null;
};
type InvoiceRow = {
  id: string; invoice_number: string; package_count: number; total_usd: number; total_htg: number; has_pdf: boolean;
  created_at: string; payment_status: string; remaining_usd: number; remaining_htg: number;
};
type PaymentRow = { id: string; invoice_number: string; amount: number; currency: string; method: string; reference: string; received_by: string; created_at: string };
type Detail = { client: ClientRow & { id?: string }; packages: Parcel[]; invoices: InvoiceRow[]; payments: PaymentRow[] };
type Line = { amount: string; currency: "USD" | "HTG"; payment_method: string; payment_reference: string };

const NAVY = "#14306b";
const fmt = (n: number) => (Number(n) || 0).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (iso?: string | null) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : new Intl.DateTimeFormat("fr-FR", { timeZone: "America/Port-au-Prince", day: "2-digit", month: "short", year: "numeric" }).format(d);
};
const fullName = (c: { fullname?: string; surname?: string }) => [c.fullname, c.surname].filter(Boolean).join(" ").trim();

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

function statusTone(status: string) {
  if (status === "Livré") return "bg-slate-100 text-slate-600";
  if (status === "Facturé") return "bg-amber-100 text-amber-800";
  if (status === "Disponible") return "bg-emerald-100 text-emerald-700";
  return "bg-sky-100 text-sky-800";
}

export default function DokasavPortal() {
  const router = useRouter();
  const [me, setMe] = useState<{ name: string } | null>(null);
  const [villes, setVilles] = useState<Ville[]>([]);
  const [clients, setClients] = useState<ClientRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [form, setForm] = useState<{ mode: "create" | "update"; client?: ClientRow } | null>(null);

  const load = useCallback(async () => {
    try {
      const json = await api<{ me: { name: string }; villes: Ville[]; clients: ClientRow[] }>("GET");
      setMe(json.me); setVilles(json.villes); setClients(json.clients); setError(null);
    } catch (e) { setError((e as Error).message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const logout = async () => { await supabase.auth.signOut({ scope: "local" }); router.replace("/dokasav-login"); };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = [...clients].sort((a, b) => (b.balance_usd - a.balance_usd) || fullName(a).localeCompare(fullName(b)));
    if (!q) return rows;
    return rows.filter((c) => [c.customer_code, fullName(c), c.whatsapp, c.phone, c.ville_name].some((v) => String(v ?? "").toLowerCase().includes(q)));
  }, [clients, query]);
  const totals = useMemo(() => clients.reduce((t, c) => ({
    balance: t.balance + c.balance_usd, ready: t.ready + c.ready, transit: t.transit + c.transit
  }), { balance: 0, ready: 0, transit: 0 }), [clients]);

  return (
    <div className="min-h-screen bg-[#eef2f8] text-ink">
      <header className="sticky top-0 z-20 text-white shadow" style={{ background: NAVY }}>
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-lg font-black tracking-wide">Dokasav · Espace partenaire</p>
            <p className="truncate text-xs text-blue-100">{me?.name ?? "…"} · vos clients, colis, factures et paiements</p>
          </div>
          <button type="button" className="rounded-xl bg-white/10 p-2 hover:bg-white/20" onClick={() => { setLoading(true); void load(); }} aria-label="Actualiser"><RefreshCw size={18} /></button>
          <button type="button" className="inline-flex items-center gap-1.5 rounded-xl bg-white/10 px-3 py-2 text-sm font-semibold hover:bg-white/20" onClick={logout}><LogOut size={16} /> Quitter</button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-4 px-4 py-5">
        {error && <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}

        {selected ? (
          <ClientDetail code={selected} onBack={() => { setSelected(null); void load(); }}
            onEdit={(client) => setForm({ mode: "update", client })} />
        ) : (
          <>
            <section className="grid gap-3 sm:grid-cols-3">
              <Stat label="Clients Dokasav" value={String(clients.length)} />
              <Stat label="Solde dû par vos clients" value={`${fmt(totals.balance)} $`} tone="text-red-600" />
              <Stat label="Colis disponibles à facturer" value={String(totals.ready)} sub={`${totals.transit} en route`} />
            </section>

            <section className="card p-4">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[220px] flex-1">
                  <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input className="input pl-9" placeholder="Rechercher : code, nom, téléphone, ville" value={query} onChange={(e) => setQuery(e.target.value)} />
                </div>
                <button type="button" className="btn" onClick={() => setForm({ mode: "create" })}><UserPlus size={16} /> Nouveau client</button>
              </div>

              {loading ? <div className="grid place-items-center py-16"><Spinner /></div> : filtered.length === 0 ? (
                <p className="py-12 text-center text-sm text-mute">{clients.length ? "Aucun client ne correspond à la recherche." : "Aucun client Dokasav pour le moment."}</p>
              ) : (
                <div className="mt-4 overflow-x-auto">
                  <table className="w-full min-w-[720px] text-sm">
                    <thead><tr className="border-b border-line text-left text-xs uppercase tracking-wide text-mute">
                      <th className="py-2 pr-3">Client</th><th className="py-2 pr-3">Ville</th><th className="py-2 pr-3 text-right">En route</th>
                      <th className="py-2 pr-3 text-right">Disponibles</th><th className="py-2 pr-3 text-right">Facturés</th><th className="py-2 text-right">Solde dû</th>
                    </tr></thead>
                    <tbody>
                      {filtered.map((c) => (
                        <tr key={c.customer_code} className="cursor-pointer border-b border-line/60 hover:bg-mist" onClick={() => setSelected(c.customer_code)}>
                          <td className="py-2.5 pr-3"><p className="font-bold text-navy">{fullName(c) || <span className="italic text-mute">Fiche à compléter</span>}</p><p className="text-xs text-mute">{c.customer_code}{c.whatsapp ? ` · ${c.whatsapp}` : ""}</p></td>
                          <td className="py-2.5 pr-3 text-xs">{c.ville_name || "—"}</td>
                          <td className="py-2.5 pr-3 text-right">{c.transit || "·"}</td>
                          <td className="py-2.5 pr-3 text-right">{c.ready ? <span className="font-bold text-emerald-700">{c.ready}</span> : "·"}</td>
                          <td className="py-2.5 pr-3 text-right">{c.invoiced || "·"}</td>
                          <td className={`py-2.5 text-right font-bold ${c.balance_usd > 0 ? "text-red-600" : "text-slate-400"}`}>{c.balance_usd > 0 ? `${fmt(c.balance_usd)} $` : "0"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </main>

      {form && (
        <ClientForm mode={form.mode} client={form.client} villes={villes} onClose={() => setForm(null)}
          onSaved={(customerCode) => { setForm(null); void load(); setSelected(customerCode); }} />
      )}
    </div>
  );
}

function Stat({ label, value, sub, tone = "text-navy" }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="card p-4">
      <p className="text-xs font-semibold uppercase tracking-wide text-mute">{label}</p>
      <p className={`mt-1 text-2xl font-black ${tone}`}>{value}</p>
      {sub && <p className="text-xs text-mute">{sub}</p>}
    </div>
  );
}

/* ───────────────────────── Dossier d'un client ───────────────────────── */

function ClientDetail({ code, onBack, onEdit }: { code: string; onBack: () => void; onEdit: (client: ClientRow) => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [tab, setTab] = useState<"colis" | "factures" | "paiements">("colis");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [pickedInvoices, setPickedInvoices] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [payFor, setPayFor] = useState<{ kind: "invoices" } | { kind: "deliver" } | null>(null);
  const [showDelivered, setShowDelivered] = useState(false);

  const load = useCallback(async () => {
    try {
      const json = await api<Detail>("GET", `?client=${encodeURIComponent(code)}`);
      setDetail(json); setPicked(new Set()); setPickedInvoices(new Set());
    } catch (e) { notify.error((e as Error).message); }
  }, [code]);
  useEffect(() => { void load(); }, [load]);

  if (!detail) return <div className="card grid place-items-center py-20"><Spinner /></div>;
  const c = detail.client;
  const atCounter = detail.packages.filter((p) => !p.archived && (p.status === "Disponible" || p.status === "Facturé"));
  const visible = detail.packages.filter((p) => !p.archived && (showDelivered || p.status !== "Livré"));
  const pickedRows = atCounter.filter((p) => picked.has(p.id));
  const canInvoice = pickedRows.length > 0 && pickedRows.every((p) => p.invoiceable);
  const openInvoices = detail.invoices.filter((i) => i.has_pdf && i.remaining_usd > 0);
  const balance = openInvoices.reduce((t, i) => t + i.remaining_usd, 0);
  const toggle = (set: Set<string>, id: string) => { const next = new Set(set); if (next.has(id)) next.delete(id); else next.add(id); return next; };

  const invoiceSelection = async () => {
    setBusy(true);
    try {
      const json = await api<{ invoice: { invoice_number: string } }>("POST", "", { action: "invoice_parcels", package_ids: pickedRows.map((p) => p.id) });
      notify.success(`Facture ${json.invoice.invoice_number} créée`);
      await load(); setTab("factures");
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <section className="space-y-4">
      <button type="button" className="inline-flex items-center gap-1.5 text-sm font-semibold text-navy" onClick={onBack}><ArrowLeft size={16} /> Tous les clients</button>

      <div className="card flex flex-wrap items-start gap-4 p-4">
        <div className="min-w-0 flex-1">
          <p className="text-xl font-black text-navy">{fullName(c) || "Fiche à compléter"}</p>
          <p className="text-sm text-mute">{c.customer_code} · {c.account_type || "Personnel"}{c.ville_name ? ` · ${c.ville_name}` : ""}</p>
          <p className="mt-1 text-sm">{[c.whatsapp && `WhatsApp ${c.whatsapp}`, c.phone && `Tél. ${c.phone}`, c.email].filter(Boolean).join(" · ") || <span className="text-mute">Aucun contact</span>}</p>
          {c.pickup_location && <p className="text-xs text-mute">Retrait : {c.pickup_location}</p>}
        </div>
        <div className="text-right">
          <p className="text-xs font-semibold uppercase text-mute">Solde dû</p>
          <p className={`text-2xl font-black ${balance > 0 ? "text-red-600" : "text-emerald-700"}`}>{fmt(balance)} $</p>
        </div>
        <button type="button" className="btn btn-ghost" onClick={() => onEdit({ ...c, transit: 0, ready: 0, invoiced: 0, ready_usd: 0, balance_usd: 0, balance_htg: 0 })}>
          <Pencil size={15} /> {c.missing ? "Créer la fiche" : "Modifier"}
        </button>
      </div>

      <div className="flex gap-1 rounded-xl bg-white p-1 shadow-sm">
        {([["colis", `Colis (${visible.length})`], ["factures", `Factures (${detail.invoices.length})`], ["paiements", `Paiements (${detail.payments.length})`]] as const).map(([key, label]) => (
          <button key={key} type="button" onClick={() => setTab(key)}
            className={`flex-1 rounded-lg px-3 py-2 text-sm font-semibold ${tab === key ? "bg-navy text-white" : "text-navy hover:bg-mist"}`}>{label}</button>
        ))}
      </div>

      {tab === "colis" && (
        <div className="card p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <label className="mr-auto inline-flex items-center gap-2 text-xs text-mute"><input type="checkbox" checked={showDelivered} onChange={(e) => setShowDelivered(e.target.checked)} /> Afficher les colis livrés</label>
            <button type="button" className="btn btn-ghost" disabled={!canInvoice || busy} onClick={invoiceSelection}><FileText size={15} /> Facturer ({pickedRows.length})</button>
            <button type="button" className="btn" disabled={!pickedRows.length || busy} onClick={() => setPayFor({ kind: "deliver" })}><Truck size={15} /> Remettre au client</button>
          </div>
          {visible.length === 0 ? <p className="py-10 text-center text-sm text-mute">Aucun colis.</p> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] text-sm">
                <thead><tr className="border-b border-line text-left text-xs uppercase tracking-wide text-mute">
                  <th className="w-8 py-2" /><th className="py-2 pr-3">Colis</th><th className="py-2 pr-3">Statut</th>
                  <th className="py-2 pr-3 text-right">Poids</th><th className="py-2 pr-3 text-right">Prix</th><th className="py-2">Facture</th>
                </tr></thead>
                <tbody>
                  {visible.map((p) => {
                    const selectable = p.status === "Disponible" || p.status === "Facturé";
                    return (
                      <tr key={p.id} className="border-b border-line/60">
                        <td className="py-2">{selectable && <input type="checkbox" checked={picked.has(p.id)} onChange={() => setPicked(toggle(picked, p.id))} aria-label={`Choisir ${p.tracking}`} />}</td>
                        <td className="py-2 pr-3"><p className="font-semibold">{p.tracking || "—"}</p><p className="text-xs text-mute">{p.content || "—"} · {day(p.created_at)}</p></td>
                        <td className="py-2 pr-3"><span className={`badge ${statusTone(p.status)}`}>{p.status}</span>{p.special_pending && <p className="mt-0.5 text-[11px] text-amber-700">Prix à fixer par STANDA</p>}</td>
                        <td className="py-2 pr-3 text-right">{p.weight ? `${p.weight} lb` : "—"}</td>
                        <td className="py-2 pr-3 text-right">{p.price_usd ? `${fmt(p.price_usd + p.tax_usd)} $` : "—"}</td>
                        <td className="py-2 text-xs">{p.invoice_number || "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-3 text-xs text-mute">« Facturer » crée la facture des colis disponibles choisis. « Remettre au client » facture automatiquement ce qui n&apos;a pas encore de facture, enregistre le paiement reçu (facultatif) et marque les colis livrés ; le reste devient le solde du client.</p>
        </div>
      )}

      {tab === "factures" && (
        <div className="card p-4">
          <div className="mb-3 flex items-center justify-end">
            <button type="button" className="btn" disabled={!pickedInvoices.size} onClick={() => setPayFor({ kind: "invoices" })}><HandCoins size={15} /> Encaisser ({pickedInvoices.size})</button>
          </div>
          {detail.invoices.length === 0 ? <p className="py-10 text-center text-sm text-mute">Aucune facture.</p> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-sm">
                <thead><tr className="border-b border-line text-left text-xs uppercase tracking-wide text-mute">
                  <th className="w-8 py-2" /><th className="py-2 pr-3">Facture</th><th className="py-2 pr-3 text-right">Total</th>
                  <th className="py-2 pr-3 text-right">Reste dû</th><th className="py-2 pr-3">Statut</th><th className="py-2 text-right">PDF</th>
                </tr></thead>
                <tbody>
                  {detail.invoices.map((i) => (
                    <tr key={i.id} className="border-b border-line/60">
                      <td className="py-2">{i.has_pdf && i.remaining_usd > 0 && <input type="checkbox" checked={pickedInvoices.has(i.id)} onChange={() => setPickedInvoices(toggle(pickedInvoices, i.id))} aria-label={`Choisir ${i.invoice_number}`} />}</td>
                      <td className="py-2 pr-3"><p className="font-semibold">{i.invoice_number}</p><p className="text-xs text-mute">{day(i.created_at)} · {i.package_count} colis</p></td>
                      <td className="py-2 pr-3 text-right">{fmt(i.total_usd)} $</td>
                      <td className={`py-2 pr-3 text-right font-bold ${i.remaining_usd > 0 ? "text-red-600" : "text-emerald-700"}`}>{fmt(i.remaining_usd)} $</td>
                      <td className="py-2 pr-3 text-xs">{i.payment_status}</td>
                      <td className="py-2 text-right">{i.has_pdf
                        ? <button type="button" className="text-xs font-semibold text-navy underline" onClick={() => openSecureDocument("invoice", i.id).catch((e) => notify.error((e as Error).message))}>Ouvrir</button>
                        : <span className="text-xs text-mute">en attente</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === "paiements" && (
        <div className="card p-4">
          {detail.payments.length === 0 ? <p className="py-10 text-center text-sm text-mute">Aucun paiement.</p> : (
            <ul className="divide-y divide-line">
              {detail.payments.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center gap-2 py-2.5 text-sm">
                  <span className="font-bold text-navy">{fmt(p.amount)} {p.currency}</span>
                  <span className="text-mute">· {p.method}{p.reference ? ` (${p.reference})` : ""} · {p.invoice_number}</span>
                  <span className="ml-auto text-xs text-mute">{day(p.created_at)}{p.received_by ? ` · ${p.received_by}` : ""}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {payFor && (
        <PaymentDialog
          title={payFor.kind === "deliver" ? `Remettre ${pickedRows.length} colis` : "Encaisser"}
          optional={payFor.kind === "deliver"}
          onClose={() => setPayFor(null)}
          onConfirm={async (lines) => {
            const body = payFor.kind === "deliver"
              ? { action: "counter_deliver", mode: "livrer", package_ids: pickedRows.map((p) => p.id), lines }
              : { action: "record_payment", invoice_ids: Array.from(pickedInvoices), lines };
            await api("POST", "", body);
            notify.success(payFor.kind === "deliver" ? "Colis remis au client" : "Paiement enregistré");
            setPayFor(null); await load();
          }} />
      )}
    </section>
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
    ville_id: client?.ville_id ?? "", account_type: client?.account_type === "Business" ? "Business" : client?.account_type === "VIP" ? "VIP" : "Personnel",
  });
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [key]: e.target.value });
  const save = async () => {
    setBusy(true);
    try {
      const json = await api<{ customer_code: string }>("POST", "", { action: creating ? "create_client" : "update_client", ...f });
      notify.success(creating ? "Client créé et ajouté à la liste Dokasav" : "Fiche enregistrée");
      onSaved(json.customer_code);
    } catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Modal title={creating ? "Nouveau client Dokasav" : "Modifier la fiche"} onClose={onClose}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Code client MCPACK *"><input className="input" value={f.customer_code} onChange={set("customer_code")} placeholder="MC-12345" disabled={!creating || Boolean(client?.missing)} autoCapitalize="characters" /></Field>
        <Field label="Type de compte">
          <select className="input" value={f.account_type} onChange={set("account_type")} disabled={f.account_type === "VIP"}>
            <option value="Personnel">Personnel</option><option value="Business">Business</option>
            {f.account_type === "VIP" && <option value="VIP">VIP (fixé par STANDA)</option>}
          </select>
        </Field>
        <Field label="Prénom / nom *"><input className="input" value={f.fullname} onChange={set("fullname")} /></Field>
        <Field label="Nom de famille"><input className="input" value={f.surname} onChange={set("surname")} /></Field>
        <Field label="WhatsApp"><input className="input" value={f.whatsapp} onChange={set("whatsapp")} inputMode="tel" /></Field>
        <Field label="Téléphone"><input className="input" value={f.phone} onChange={set("phone")} inputMode="tel" /></Field>
        <Field label="E-mail"><input className="input" value={f.email} onChange={set("email")} type="email" /></Field>
        <Field label="Ville (point de retrait)">
          <select className="input" value={f.ville_id} onChange={set("ville_id")}>
            <option value="">—</option>
            {villes.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </Field>
      </div>
      {creating && <p className="mt-3 text-xs text-mute">Le client est ajouté automatiquement à la liste Dokasav : ses factures portent les coordonnées de Dokasav. Un code qui appartient déjà à un client STANDA est refusé.</p>}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
        <button type="button" className="btn" disabled={busy || !f.fullname.trim() || !f.customer_code.trim()} onClick={save}>{busy ? <Spinner /> : <Users size={15} />} Enregistrer</button>
      </div>
    </Modal>
  );
}

/* ───────────────────────── Encaissement ───────────────────────── */

function PaymentDialog({ title, optional, onClose, onConfirm }: {
  title: string; optional: boolean; onClose: () => void; onConfirm: (lines: Line[]) => Promise<void>;
}) {
  const [withPayment, setWithPayment] = useState(!optional);
  const [line, setLine] = useState<Line>({ amount: "", currency: "HTG", payment_method: "Espèces", payment_reference: "" });
  const [busy, setBusy] = useState(false);
  const currencies = currenciesForMethod(line.payment_method);
  const setMethod = (method: string) => {
    const allowed = currenciesForMethod(method);
    setLine({ ...line, payment_method: method, currency: allowed.includes(line.currency) ? line.currency : allowed[0] });
  };
  const confirm = async () => {
    setBusy(true);
    try { await onConfirm(withPayment ? [line] : []); }
    catch (e) { notify.error((e as Error).message); }
    finally { setBusy(false); }
  };
  const valid = !withPayment || Number(line.amount.replace(",", ".")) > 0;
  return (
    <Modal title={title} onClose={onClose}>
      {optional && (
        <label className="mb-3 inline-flex items-center gap-2 text-sm"><input type="checkbox" checked={withPayment} onChange={(e) => setWithPayment(e.target.checked)} /> Le client paie maintenant</label>
      )}
      {withPayment && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Moyen de paiement">
            <select className="input" value={line.payment_method} onChange={(e) => setMethod(e.target.value)}>
              {PAYMENT_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </Field>
          <Field label="Devise">
            <select className="input" value={line.currency} onChange={(e) => setLine({ ...line, currency: e.target.value as "USD" | "HTG" })}>
              {currencies.map((cur) => <option key={cur} value={cur}>{cur === "USD" ? "Dollars (USD)" : "Gourdes (HTG)"}</option>)}
            </select>
          </Field>
          <Field label="Montant reçu"><input className="input" value={line.amount} onChange={(e) => setLine({ ...line, amount: e.target.value })} inputMode="decimal" placeholder="0,00" /></Field>
          <Field label="Référence (facultatif)"><input className="input" value={line.payment_reference} onChange={(e) => setLine({ ...line, payment_reference: e.target.value })} /></Field>
        </div>
      )}
      <p className="mt-3 text-xs text-mute">Le montant est réparti sur les factures, la plus ancienne d&apos;abord. Ce qui n&apos;est pas payé reste dans le solde du client.</p>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
        <button type="button" className="btn" disabled={busy || !valid} onClick={confirm}>{busy ? <Spinner /> : <PackageCheck size={15} />} Confirmer</button>
      </div>
    </Modal>
  );
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl">
        <div className="mb-4 flex items-center gap-2">
          <h2 className="flex-1 text-lg font-black text-navy">{title}</h2>
          <button type="button" className="rounded-lg p-1.5 hover:bg-mist" onClick={onClose} aria-label="Fermer"><X size={18} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block"><span className="text-xs font-medium text-slate-500">{label}</span><div className="mt-1">{children}</div></label>;
}
