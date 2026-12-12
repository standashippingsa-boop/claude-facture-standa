"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2, Wallet } from "@/components/icons";
import { Spinner } from "@/components/Loader";
import { supabase } from "@/lib/supabase";
import { EXPENSE_CATEGORIES, todayLocal } from "@/lib/accounting";

/**
 * DÉPENSES D'UN DOSSIER DE CONDUCE — administration, réception, comptable.
 * Chaque dépense saisie ici est rattachée au Conduce, donc à l'ensemble de
 * ses colis : la comptabilité la répartit au poids sur ces colis et entre
 * Standa et Dokasav selon les livres de chacun.
 */
type Expense = { id: string; category: string; label: string; amount: number; currency: "USD" | "HTG"; amount_usd: number; spent_on: string; created_by_name: string; entity: string };

const usd = (n: number) => `${(Number(n) || 0).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;
const amountText = (n: number, c: string) => c === "USD" ? usd(n) : `${(Number(n) || 0).toLocaleString("fr-FR", { maximumFractionDigits: 2 })} HTG`;

export async function accountingPost<T = any>(body: Record<string, unknown>): Promise<T> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Session expirée : reconnectez-vous.");
  const res = await fetch("/api/accounting", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  if (!json?.ok) throw new Error(json?.reason || "Opération impossible.");
  return json as T;
}

export function ExpenseForm({ conduceId, onSaved, allowGeneral = false, compact = false }: {
  conduceId: string | null; onSaved: () => void; allowGeneral?: boolean; compact?: boolean;
}) {
  const [category, setCategory] = useState<string>(EXPENSE_CATEGORIES[0]);
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState<"HTG" | "USD">("HTG");
  const [entity, setEntity] = useState<"auto" | "standa" | "dokasav">("auto");
  const [label, setLabel] = useState("");
  const [spentOn, setSpentOn] = useState(todayLocal());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const submit = async () => {
    if (busy) return;
    const value = Number(amount.replace(/\s/g, "").replace(",", "."));
    if (!(value > 0)) { setMsg({ ok: false, text: "Entrez un montant." }); return; }
    if (!conduceId && !allowGeneral) { setMsg({ ok: false, text: "Choisissez le Conduce." }); return; }
    setBusy(true); setMsg(null);
    try {
      await accountingPost({ action: "add_expense", conduce_id: conduceId, category, amount: value, currency, entity, label, spent_on: spentOn });
      setAmount(""); setLabel("");
      setMsg({ ok: true, text: "Dépense enregistrée." });
      onSaved();
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
    finally { setBusy(false); }
  };

  const field = "w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-900 focus:border-orange-400 focus:outline-none";
  return (
    <div className={`grid gap-3 ${compact ? "" : "sm:grid-cols-2"}`}>
      <label className="block"><span className="text-xs font-semibold text-slate-500">Nature</span>
        <select className={field} value={category} onChange={(e) => setCategory(e.target.value)}>
          {EXPENSE_CATEGORIES.map((c) => <option key={c}>{c}</option>)}
        </select>
      </label>
      <label className="block"><span className="text-xs font-semibold text-slate-500">Date</span>
        <input type="date" className={field} value={spentOn} max={todayLocal()} onChange={(e) => setSpentOn(e.target.value)} />
      </label>
      <div className="block"><span className="text-xs font-semibold text-slate-500">Montant</span>
        <div className="flex gap-2">
          <input inputMode="decimal" className={`${field} font-mono`} placeholder="0,00" value={amount} onChange={(e) => setAmount(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") submit(); }} />
          <div className="flex shrink-0 rounded-xl border border-slate-200 bg-slate-50 p-0.5">
            {(["HTG", "USD"] as const).map((c) => (
              <button key={c} type="button" onClick={() => setCurrency(c)}
                className={`rounded-lg px-3 text-xs font-bold ${currency === c ? "bg-slate-900 text-white" : "text-slate-500"}`}>{c}</button>
            ))}
          </div>
        </div>
      </div>
      <label className="block"><span className="text-xs font-semibold text-slate-500">Compte</span>
        <select className={field} value={entity} onChange={(e) => setEntity(e.target.value as typeof entity)}>
          <option value="auto">Partagé selon les livres (recommandé)</option>
          <option value="standa">Standa seulement</option>
          <option value="dokasav">Dokasav seulement</option>
        </select>
      </label>
      <label className={`block ${compact ? "" : "sm:col-span-2"}`}><span className="text-xs font-semibold text-slate-500">Note (facultatif)</span>
        <input className={field} value={label} maxLength={200} placeholder="Ex. reçu n° 1452, camion Port-au-Prince → Cap" onChange={(e) => setLabel(e.target.value)} />
      </label>
      <div className={`flex flex-wrap items-center gap-3 ${compact ? "" : "sm:col-span-2"}`}>
        <button type="button" onClick={submit} disabled={busy}
          className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[#E2580F] px-5 text-sm font-bold text-white disabled:opacity-60">
          {busy ? <Spinner /> : <Plus size={16} />} Enregistrer la dépense
        </button>
        {msg && <span className={`text-sm font-semibold ${msg.ok ? "text-emerald-700" : "text-red-700"}`}>{msg.text}</span>}
      </div>
    </div>
  );
}

export default function ConduceExpenses({ conduceId, conduceNumber }: { conduceId: string; conduceNumber?: string }) {
  const [rows, setRows] = useState<Expense[]>([]);
  const [meta, setMeta] = useState<{ colis: number; livres: number; canDelete: boolean }>({ colis: 0, livres: 0, canDelete: false });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const json = await accountingPost<{ expenses: Expense[]; colis: number; livres: number; canDelete: boolean }>({ action: "list_expenses", conduce_id: conduceId });
      setRows(json.expenses); setMeta({ colis: json.colis, livres: json.livres, canDelete: json.canDelete }); setError(null);
    } catch (e) { setError((e as Error).message); }
    finally { setLoading(false); }
  }, [conduceId]);
  useEffect(() => { load(); }, [load]);

  const remove = async (id: string) => {
    if (!confirm("Supprimer cette dépense ?")) return;
    try { await accountingPost({ action: "delete_expense", id }); load(); } catch (e) { setError((e as Error).message); }
  };

  const total = rows.reduce((s, r) => s + Number(r.amount_usd || 0), 0);
  const perLb = meta.livres > 0 ? total / meta.livres : 0;
  const perColis = meta.colis > 0 ? total / meta.colis : 0;

  return (
    <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-4 py-3">
        <div className="flex items-center gap-3">
          <span className="grid h-10 w-10 place-items-center rounded-xl bg-orange-50 text-[#E2580F]"><Wallet size={18} /></span>
          <div>
            <h2 className="text-base font-extrabold text-slate-900">Dépenses du Conduce{conduceNumber ? ` ${conduceNumber}` : ""}</h2>
            <p className="text-xs text-slate-500">Réparties sur {meta.colis} colis · {meta.livres.toLocaleString("fr-FR")} lb</p>
          </div>
        </div>
        <button type="button" onClick={() => setOpen((v) => !v)}
          className="inline-flex min-h-[40px] items-center gap-2 rounded-xl border border-slate-200 px-4 text-sm font-bold text-slate-800 hover:bg-slate-50">
          <Plus size={15} /> {open ? "Fermer" : "Ajouter une dépense"}
        </button>
      </header>
      {open && <div className="border-b border-slate-100 bg-slate-50/60 p-4"><ExpenseForm conduceId={conduceId} onSaved={load} /></div>}
      <div className="grid grid-cols-3 divide-x divide-slate-100 border-b border-slate-100 text-center">
        <div className="p-3"><p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Total</p><p className="font-mono text-base font-bold text-slate-900">{usd(total)}</p></div>
        <div className="p-3"><p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Par livre</p><p className="font-mono text-base font-bold text-slate-900">{usd(perLb)}</p></div>
        <div className="p-3"><p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Par colis</p><p className="font-mono text-base font-bold text-slate-900">{usd(perColis)}</p></div>
      </div>
      {loading ? <div className="grid place-items-center p-6"><Spinner /></div>
        : error ? <p className="p-4 text-sm font-semibold text-red-700">{error}</p>
        : rows.length === 0 ? <p className="p-5 text-center text-sm text-slate-500">Aucune dépense saisie sur ce Conduce.</p>
        : (
          <ul className="divide-y divide-slate-100">
            {rows.map((r) => (
              <li key={r.id} className="flex items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-slate-900">{r.category}{r.entity !== "auto" && <span className="ml-2 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">{r.entity === "dokasav" ? "Dokasav" : "Standa"}</span>}</p>
                  <p className="truncate text-xs text-slate-500">{[r.spent_on.split("-").reverse().join("/"), r.label, r.created_by_name].filter(Boolean).join(" · ")}</p>
                </div>
                <div className="text-right">
                  <p className="font-mono text-sm font-bold text-red-700">− {amountText(r.amount, r.currency)}</p>
                  {r.currency === "HTG" && <p className="font-mono text-[11px] text-slate-500">≈ {usd(r.amount_usd)}</p>}
                </div>
                {meta.canDelete && <button type="button" aria-label="Supprimer" onClick={() => remove(r.id)} className="grid h-9 w-9 place-items-center rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-700"><Trash2 size={16} /></button>}
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}

/**
 * Sélecteur de Conduce + dépenses — pour la réception (téléphone) : on
 * choisit le dossier parmi les Conduces récents, puis on saisit la dépense.
 */
export function ConduceExpensePicker() {
  const [list, setList] = useState<Array<{ id: string; number: string; date: string; depensesUsd: number }>>([]);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    try {
      const json = await accountingPost<{ conduces: Array<{ id: string; number: string; date: string; depensesUsd: number }> }>({ action: "recent_conduces" });
      setList(json.conduces); setError(null);
      setSelected((cur) => cur || json.conduces[0]?.id || "");
    } catch (e) { setError((e as Error).message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { reload(); }, [reload]);
  const current = list.find((c) => c.id === selected);
  if (loading) return <div className="grid place-items-center py-8"><Spinner /></div>;
  if (error) return <p className="py-6 text-center text-sm font-semibold text-red-700">{error}</p>;
  return (
    <div className="space-y-3">
      <label className="block"><span className="text-xs font-semibold text-slate-500">Conduce</span>
        <select value={selected} onChange={(e) => setSelected(e.target.value)}
          className="w-full rounded-2xl border border-slate-200 bg-white px-4 py-3.5 font-mono text-[15px] font-bold text-slate-900 focus:border-orange-400 focus:outline-none">
          {list.map((c) => <option key={c.id} value={c.id}>{c.number} · {c.date.split("-").reverse().join("/")}{c.depensesUsd > 0 ? ` · ${usd(c.depensesUsd)}` : ""}</option>)}
        </select>
      </label>
      {current ? <ConduceExpenses key={current.id} conduceId={current.id} conduceNumber={current.number} /> : <p className="text-center text-sm text-slate-500">Aucun Conduce enregistré.</p>}
    </div>
  );
}
