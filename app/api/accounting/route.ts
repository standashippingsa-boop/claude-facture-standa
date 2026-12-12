import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdminConfig } from "@/lib/supabase-server";
import { clientIp, rateLimit, tooMany } from "@/lib/ratelimit";
import { buildReport, EXPENSE_CATEGORIES, localDay, todayLocal, type ConduceRow, type ExpenseRow, type InvoiceRow, type PackageRow, type PaymentRow } from "@/lib/accounting";

/**
 * COMPTABILITÉ — seul point d'accès aux chiffres et aux dépenses.
 * ══════════════════════════════════════════════════════════════
 *  - rapport (GET)              : administrateur, comptable
 *  - dépenses d'un Conduce      : + employé, agent de réception (saisie terrain)
 *  - suppression d'une dépense  : administrateur, comptable
 * Le rôle `comptable` n'est pas dans is_staff() : rien n'est lu en direct
 * depuis le navigateur, tout passe ici avec la clé service.
 */
type Staff = { id: string; username: string; prenom: string; nom: string; role: string };
const REPORT_ROLES = new Set(["admin", "comptable"]);
const EXPENSE_ROLES = new Set(["admin", "comptable", "employe", "agent_reception"]);
const DELETE_ROLES = new Set(["admin", "comptable"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const EXPENSE_COLUMNS = "id, conduce_id, entity, category, label, amount, currency, amount_usd, spent_on, created_by_name, created_by_role, created_at";

function bearer(req: Request) {
  const h = req.headers.get("authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}
const fail = (reason: string, status = 400) => NextResponse.json({ ok: false, reason }, { status });

async function context(req: Request): Promise<{ ok: true; db: any; staff: Staff } | { ok: false; response: NextResponse }> {
  const config = getSupabaseAdminConfig();
  if (!config) return { ok: false, response: fail("Service indisponible.", 503) };
  const token = bearer(req);
  if (!token) return { ok: false, response: fail("Session requise.", 401) };
  const db: any = createClient(config.url, config.key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: auth } = await db.auth.getUser(token);
  if (!auth.user) return { ok: false, response: fail("Session invalide.", 401) };
  const { data } = await db.from("staff").select("id, username, prenom, nom, role").eq("auth_user_id", auth.user.id).maybeSingle();
  if (!data) return { ok: false, response: fail("Compte interne requis.", 403) };
  return { ok: true, db, staff: data as Staff };
}

/** PostgREST plafonne à 1 000 lignes : on lit par pages. */
async function fetchAll<T>(build: (from: number, to: number) => any, cap = 50_000): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; offset < cap; offset += 1000) {
    const { data, error } = await build(offset, offset + 999);
    if (error) throw error;
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) break;
  }
  return out;
}

async function exchangeRate(db: any) {
  const { data } = await db.from("exchange_rate").select("usd_rate").eq("id", 1).maybeSingle();
  const rate = Number(data?.usd_rate);
  return Number.isFinite(rate) && rate > 0 ? rate : 0;
}

export async function GET(req: Request) {
  const rl = await rateLimit(`accounting:${clientIp(req)}`, 120, 60_000);
  if (!rl.ok) return tooMany(rl.retryAfter);
  try {
    const ctx = await context(req);
    if (!ctx.ok) return ctx.response;
    if (!REPORT_ROLES.has(ctx.staff.role)) return fail("Accès réservé à la comptabilité.", 403);
    const { db } = ctx;
    const url = new URL(req.url);
    const today = todayLocal();
    let from = url.searchParams.get("from") ?? today;
    let to = url.searchParams.get("to") ?? today;
    if (!DAY.test(from) || !DAY.test(to)) return fail("Période invalide.");
    if (from > to) [from, to] = [to, from];

    const [settings, rate, conduces, packages, invoices, payments, expenses] = await Promise.all([
      db.from("app_settings").select("key, value").in("key", ["mcpack_rate_usd", "mcpack_ergens_codes"]),
      exchangeRate(db),
      fetchAll<ConduceRow>((a, b) => db.from("conduces").select("id, conduce_number, conduce_date, created_at, payment_status, payment_paid_at").order("id").range(a, b)),
      fetchAll<PackageRow>((a, b) => db.from("packages").select("id, customer_code, customer_name, weight, mcpack_billed_lbs, conduce_id, invoice_id").not("conduce_id", "is", null).order("id").range(a, b)),
      fetchAll<InvoiceRow>((a, b) => db.from("invoices").select("id, invoice_number, customer_code, customer_name, invoice_kind, total_usd, total_htg, grand_total, exchange_rate_used, order_purchase, order_deposit, balance_due, payment_paid_usd, payment_paid_htg, payment_status, created_at").order("id").range(a, b)),
      fetchAll<PaymentRow>((a, b) => db.from("invoice_payments").select("id, invoice_id, amount, currency, amount_usd, payment_method, received_by_name, created_at").order("id").range(a, b)),
      fetchAll<ExpenseRow>((a, b) => db.from("accounting_expenses").select(EXPENSE_COLUMNS).order("id").range(a, b))
    ]);
    if (settings.error) throw settings.error;
    const map = new Map<string, string>((settings.data ?? []).map((r: { key: string; value: string }) => [r.key, String(r.value ?? "")]));
    const mcRate = Number(map.get("mcpack_rate_usd"));

    const report = buildReport({
      from, to, rate: Number.isFinite(mcRate) && mcRate > 0 ? mcRate : 3, exchangeRate: rate,
      ergensCodes: map.get("mcpack_ergens_codes") ?? "{}",
      conduces, packages, invoices, payments, expenses
    });
    return NextResponse.json({ ok: true, report, role: ctx.staff.role }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("[accounting:get]", error);
    return fail("Rapport comptable indisponible.", 500);
  }
}

export async function POST(req: Request) {
  const rl = await rateLimit(`accounting-post:${clientIp(req)}`, 120, 60_000);
  if (!rl.ok) return tooMany(rl.retryAfter);
  try {
    const ctx = await context(req);
    if (!ctx.ok) return ctx.response;
    const { db, staff } = ctx;
    if (!EXPENSE_ROLES.has(staff.role)) return fail("Accès refusé.", 403);
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action ?? "");

    // Liste courte des Conduces récents (choisir le dossier d'une dépense).
    if (action === "recent_conduces") {
      const { data, error } = await db.from("conduces").select("id, conduce_number, conduce_date, created_at").order("created_at", { ascending: false }).limit(60);
      if (error) throw error;
      const ids = (data ?? []).map((c: { id: string }) => c.id);
      const { data: exp, error: e2 } = ids.length ? await db.from("accounting_expenses").select("conduce_id, amount_usd").in("conduce_id", ids) : { data: [], error: null };
      if (e2) throw e2;
      const totals = new Map<string, number>();
      for (const x of exp ?? []) totals.set(x.conduce_id, (totals.get(x.conduce_id) ?? 0) + Number(x.amount_usd || 0));
      return NextResponse.json({ ok: true, conduces: (data ?? []).map((c: any) => ({ id: c.id, number: c.conduce_number, date: localDay(c.conduce_date) || localDay(c.created_at), depensesUsd: Math.round((totals.get(c.id) ?? 0) * 100) / 100 })) });
    }

    if (action === "list_expenses") {
      const conduceId = String(body.conduce_id ?? "");
      if (!UUID.test(conduceId)) return fail("Conduce invalide.");
      const [{ data, error }, pk] = await Promise.all([
        db.from("accounting_expenses").select(EXPENSE_COLUMNS).eq("conduce_id", conduceId).order("created_at", { ascending: false }),
        db.from("packages").select("weight, mcpack_billed_lbs").eq("conduce_id", conduceId).limit(5000)
      ]);
      if (error) throw error;
      const rows = (pk.data ?? []) as Array<{ weight: number | null; mcpack_billed_lbs: number | null }>;
      const lbs = rows.reduce((s, p) => s + (Number(p.mcpack_billed_lbs) > 0 ? Number(p.mcpack_billed_lbs) : Number(p.weight) || 0), 0);
      return NextResponse.json({ ok: true, expenses: data ?? [], colis: rows.length, livres: Math.round(lbs * 100) / 100, canDelete: DELETE_ROLES.has(staff.role), exchangeRate: await exchangeRate(db) });
    }

    if (action === "add_expense") {
      const conduceId = body.conduce_id ? String(body.conduce_id) : null;
      if (conduceId && !UUID.test(conduceId)) return fail("Conduce invalide.");
      // Réception / employé : toujours sur un dossier de Conduce.
      if (!conduceId && !DELETE_ROLES.has(staff.role)) return fail("Choisissez le Conduce de la dépense.");
      const amount = Math.round(Number(body.amount) * 100) / 100;
      const currency = body.currency === "USD" ? "USD" : body.currency === "HTG" ? "HTG" : "";
      if (!(amount > 0) || amount > 10_000_000) return fail("Montant invalide.");
      if (!currency) return fail("Devise invalide.");
      const category = (EXPENSE_CATEGORIES as readonly string[]).includes(String(body.category)) ? String(body.category) : "Autre";
      const entity = body.entity === "standa" || body.entity === "dokasav" ? body.entity : "auto";
      const label = String(body.label ?? "").trim().slice(0, 200);
      const spentOn = DAY.test(String(body.spent_on ?? "")) ? String(body.spent_on) : todayLocal();
      if (spentOn > todayLocal()) return fail("La date ne peut pas être dans le futur.");
      const rate = await exchangeRate(db);
      if (currency === "HTG" && !(rate > 0)) return fail("Taux du dollar introuvable : enregistrez-le dans Paramètres.");
      if (conduceId) {
        const { data: c } = await db.from("conduces").select("id").eq("id", conduceId).maybeSingle();
        if (!c) return fail("Conduce introuvable.");
      }
      const name = [staff.prenom, staff.nom].filter(Boolean).join(" ") || staff.username;
      const { data, error } = await db.from("accounting_expenses").insert({
        conduce_id: conduceId, entity, category, label, amount, currency,
        exchange_rate_used: rate, amount_usd: currency === "USD" ? amount : Math.round((amount / rate) * 100) / 100,
        spent_on: spentOn, created_by_staff_id: staff.id, created_by_name: name, created_by_role: staff.role
      }).select(EXPENSE_COLUMNS).single();
      if (error) throw error;
      try {
        await db.from("journal").insert({
          user_name: `${staff.username} · ${staff.role}`, action: "Dépense enregistrée",
          details: `${category} · ${amount} ${currency}${label ? ` · ${label}` : ""}`, package_ref: "", customer_code: "",
          ip_address: clientIp(req), user_agent: (req.headers.get("user-agent") ?? "").slice(0, 400)
        });
      } catch (e) { console.error("[accounting:journal]", e); }
      return NextResponse.json({ ok: true, expense: data });
    }

    if (action === "delete_expense") {
      if (!DELETE_ROLES.has(staff.role)) return fail("Seul l'administrateur ou le comptable peut supprimer une dépense.", 403);
      const id = String(body.id ?? "");
      if (!UUID.test(id)) return fail("Dépense invalide.");
      const { data, error } = await db.from("accounting_expenses").delete().eq("id", id).select("category, amount, currency").maybeSingle();
      if (error) throw error;
      if (!data) return fail("Dépense introuvable.", 404);
      try {
        await db.from("journal").insert({
          user_name: `${staff.username} · ${staff.role}`, action: "Dépense supprimée",
          details: `${data.category} · ${data.amount} ${data.currency}`, package_ref: "", customer_code: "",
          ip_address: clientIp(req), user_agent: (req.headers.get("user-agent") ?? "").slice(0, 400)
        });
      } catch (e) { console.error("[accounting:journal]", e); }
      return NextResponse.json({ ok: true });
    }

    return fail("Action inconnue.");
  } catch (error) {
    console.error("[accounting:post]", error);
    return fail("Opération comptable impossible.", 500);
  }
}
