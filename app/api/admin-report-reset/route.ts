import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdminConfig } from "@/lib/supabase-server";
import { clientIp, rateLimit, tooMany } from "@/lib/ratelimit";
import { periodStart, resetReport } from "@/lib/report-reset-server";

function bearerToken(req: Request) {
  const header = req.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

/**
 * Remise à zéro du rapport STANDA ou Ergens, réservée à l'administrateur.
 * Les totaux de la période sont calculés ici (jamais envoyés par le navigateur)
 * et gardés dans l'historique ; aucune donnée n'est supprimée.
 */
export async function POST(req: Request) {
  const rl = await rateLimit(`admin-report-reset:${clientIp(req)}`, 6, 60_000);
  if (!rl.ok) return tooMany(rl.retryAfter);

  try {
    const config = getSupabaseAdminConfig();
    if (!config) return NextResponse.json({ ok: false, reason: "Service indisponible." }, { status: 503 });
    const token = bearerToken(req);
    if (!token) return NextResponse.json({ ok: false, reason: "Session requise." }, { status: 401 });
    const body = await req.json().catch(() => null);
    const scope = body?.scope === "ergens" ? "ergens" : body?.scope === "standa" ? "standa" : null;
    if (!scope) return NextResponse.json({ ok: false, reason: "Rapport inconnu." }, { status: 400 });

    const db: any = createClient(config.url, config.key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: auth } = await db.auth.getUser(token);
    if (!auth.user) return NextResponse.json({ ok: false, reason: "Session invalide." }, { status: 401 });
    const { data: staff } = await db.from("staff").select("username, prenom, nom, role").eq("auth_user_id", auth.user.id).maybeSingle();
    if (!staff || staff.role !== "admin") return NextResponse.json({ ok: false, reason: "Accès administrateur requis." }, { status: 403 });
    const staffName = [staff.prenom, staff.nom].filter(Boolean).join(" ") || staff.username;

    // L'administrateur confirme la période qu'il voit : si elle a changé entre-temps
    // (autre remise à zéro), on refuse au lieu de fermer une autre période.
    const start = await periodStart(db, scope);
    const expected = typeof body?.expected_start === "string" ? body.expected_start : null;
    if ((expected ? Date.parse(expected) : null) !== (start ? Date.parse(start) : null)) {
      return NextResponse.json({ ok: false, reason: "Le rapport vient de changer. Actualisez la page." }, { status: 409 });
    }
    // Coupure 5 s en arrière : un paiement en cours d'écriture va dans la période suivante.
    const result = await resetReport(db, { scope, by: staffName, start, cutoff: new Date(Date.now() - 5000).toISOString() });
    if (!result.ok) return NextResponse.json({ ok: false, reason: result.reason }, { status: result.status });

    const t = result.reset.totals ?? {};
    try {
      const journal = await db.from("journal").insert({
        user_name: `${staffName} · admin`, action: "Rapport remis à zéro",
        details: `${scope === "standa" ? "Budget STANDA" : "Budget Ergens"} · ${t.payments ?? 0} paiement(s) · ${Number(t.cash_usd ?? 0).toFixed(2)} USD · ${Number(t.cash_htg ?? 0).toFixed(2)} HTG · ${t.invoices ?? 0} facture(s)`,
        package_ref: "", customer_code: "",
        ip_address: clientIp(req),
        user_agent: (req.headers.get("user-agent") ?? "").slice(0, 400)
      });
      if (journal.error) console.error("[journal]", journal.error);
    } catch (journalError) { console.error("[journal]", journalError); }

    return NextResponse.json({ ok: true, reset: result.reset });
  } catch (error) {
    console.error("[admin-report-reset]", error);
    return NextResponse.json({ ok: false, reason: "Remise à zéro impossible." }, { status: 500 });
  }
}
