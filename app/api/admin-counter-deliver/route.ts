import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdminConfig } from "@/lib/supabase-server";
import { clientIp, rateLimit, tooMany } from "@/lib/ratelimit";
import { readPaymentLines, safeJournal } from "@/lib/invoice-payment-server";
import { assetOrigin, counterDeliver, readPackageIds } from "@/lib/counter-deliver-server";

const text = (value: unknown) => String(value ?? "").trim();

/**
 * Remise de colis par l'administration — même règle et même fenêtre que le
 * point de retrait : facture automatique des colis non facturés, argent reçu
 * enregistré, reste en solde du client. Administrateur seulement (il encaisse).
 */
export async function POST(req: Request) {
  const rl = await rateLimit(`admin-counter-deliver:${clientIp(req)}`, 30, 60_000);
  if (!rl.ok) return tooMany(rl.retryAfter);
  try {
    const config = getSupabaseAdminConfig();
    if (!config) return NextResponse.json({ ok: false, reason: "Service indisponible." }, { status: 503 });
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return NextResponse.json({ ok: false, reason: "Session expirée. Veuillez vous reconnecter." }, { status: 401 });
    const body = await req.json().catch(() => null);
    const packageIds = readPackageIds(body);
    if (!packageIds) return NextResponse.json({ ok: false, reason: "Sélection de colis invalide." }, { status: 400 });
    const hasLines = Array.isArray(body?.lines) && body.lines.length > 0;
    const parsed = hasLines ? readPaymentLines(body) : { ok: true as const, lines: [] };
    if (!parsed.ok) return NextResponse.json({ ok: false, reason: parsed.reason }, { status: 400 });

    const db: any = createClient(config.url, config.key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: auth } = await db.auth.getUser(token);
    if (!auth.user) return NextResponse.json({ ok: false, reason: "Session expirée. Veuillez vous reconnecter." }, { status: 401 });
    const { data: staff } = await db.from("staff").select("id, username, prenom, nom, role").eq("auth_user_id", auth.user.id).maybeSingle();
    if (!staff || staff.role !== "admin") return NextResponse.json({ ok: false, reason: "Accès administrateur requis." }, { status: 403 });
    const staffName = [text(staff.prenom), text(staff.nom)].filter(Boolean).join(" ") || text(staff.username) || "Administrateur";

    const central = await db.from("app_settings").select("value").eq("key", "central_account_code").maybeSingle();
    const result = await counterDeliver(db, {
      packageIds, mode: text(body?.mode) === "facturer" ? "facturer" : "livrer", lines: parsed.lines,
      recorder: { staffId: staff.id, staffName, role: "admin" }, allowDuplicate: body?.allow_duplicate === true,
      deliveredBy: `${staffName} · Administration`, place: "administration",
      assetOrigin: assetOrigin(req), centralCode: text(central.data?.value).toUpperCase(),
      audit: (action, details, ref, customerCode) => safeJournal(db, {
        user_name: `${staffName} · admin`, action, details,
        package_ref: ref.slice(0, 120), customer_code: customerCode.slice(0, 60),
      }),
    });
    if (!result.ok) return NextResponse.json({ ok: false, reason: result.reason, duplicate: result.duplicate === true }, { status: result.status });
    return NextResponse.json(result);
  } catch (error) {
    console.error("[admin-counter-deliver]", error);
    return NextResponse.json({ ok: false, reason: "Impossible d'enregistrer la remise pour le moment." }, { status: 500 });
  }
}
