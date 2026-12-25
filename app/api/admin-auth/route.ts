import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { rateLimit, tooMany, clientIp } from "@/lib/ratelimit";
import { getSupabaseAdminConfig } from "@/lib/supabase-server";
import { createClient } from "@supabase/supabase-js";
import { generateAffiliateCode, generateAffiliatePassword, hashPassword } from "@/lib/affiliate-crypto";
import { buildAffiliateApprovalEmail, sendAffiliateApprovalEmail } from "@/lib/affiliate-mail";
import { AFFILIATE_PAYOUT_METHODS, SIGNED_CONTRACT_BUCKET, toPayoutHtg } from "@/lib/affiliate-terms";
import { buildAffiliateOverview } from "@/lib/affiliate-overview";
import { SITE_URL } from "@/lib/branding";
import { ensureClientAuthAccount } from "@/lib/client-auth-server";
import { signedStaffDocUrl } from "@/lib/staff-docs";
import { updateClientEverywhere } from "@/lib/client-update-server";
import { readIssuedPassword, rememberIssuedPassword } from "@/lib/issued-password";

// Kontra afilye atik 6: komisyon peye SÈLMAN an goud, pa MonCash oswa NatCash.
const PAYOUT_METHODS = new Set<string>(AFFILIATE_PAYOUT_METHODS);

/**
 * API Authentication (kouri sou sèvè Vercel — kle sèvis la pa janm rive nan navigatè).
 * Aksyon: bootstrap (premye admin), create_staff, reset_staff_password, delete_staff,
 *         activate_client (kòd MC -> kont + modpas), reset_client_password.
 */
const SETUP_SECRET = process.env.SETUP_SECRET || "";
const staffEmail = (u: string) => `${u.trim().toLowerCase()}@staff.standacommercialsa.com`;

/**
 * Piste odit pou aksyon sansib yo (kreye/efase anplwaye, reyajiste modpas
 * anplwaye/kliyan/afilye, aksyon sou afilye). San sa a, yon kont admin
 * konpwomèt te ka pran kontwòl nenpòt kont san okenn tras — journal la se
 * SÈL prèv sa te fèt. Ekri isit la (sèvè), pa depann de frontend lan pou l
 * sonje rele l chak fwa.
 */
async function writeAudit(svc: any, req: Request, actor: { username: string; prenom: string; nom: string; role: string }, action: string, details: string, customerCode = "") {
  try {
    const name = [actor.prenom, actor.nom].filter(Boolean).join(" ") || actor.username;
    await svc.from("journal").insert({
      user_name: `${name} (${actor.role})`, action, details: details.slice(0, 2000),
      package_ref: "", customer_code: customerCode.slice(0, 60),
      ip_address: clientIp(req),
      user_agent: (req.headers.get("user-agent") ?? "").slice(0, 400)
    });
  } catch (error) { console.error("[admin-auth:audit]", error); }
}

/** Konparezon konstant nan tan — anpeche atak timing sou SETUP_SECRET. */
function secretOk(provided: string): boolean {
  if (!SETUP_SECRET) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(SETUP_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Modpas inisyal: lèt + chif sèlman, fasil pou tape, san karaktè ki konfonn.
 *  Li rete yon modpas nòmal jiskaske kliyan an chwazi chanje li. */
function generatedPassword(len = 12): string {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let out = "";
  const buf = new Uint32Array(len);
  crypto.getRandomValues(buf);
  for (let i = 0; i < len; i++) out += chars[buf[i] % chars.length];
  return out;
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return NextResponse.json({ ok: false, reason: "Requête invalide." }, { status: 400 });
  const action = String(body.action ?? "");

  // Rate limiting — aksyon admin: 20 / 10 min pa IP (anti brute-force).
  // Lekti sèlman (gade espas yon afilye, louvri kontra siyen li) gen pwòp
  // bidjè pa yo: fè navigasyon nan dosye afilye yo pa dwe bloke yon admin
  // ki bezwen apwouve oswa peye apre sa.
  const readOnly = action === "affiliate_overview" || action === "affiliate_contract_url" || action === "staff_doc_url";
  const rl = readOnly
    ? await rateLimit("adminauth-read:" + clientIp(req), 150, 600000)
    : await rateLimit("adminauth:" + clientIp(req), 20, 600000);
  if (!rl.ok) return tooMany(rl.retryAfter);

  try {
    const config = getSupabaseAdminConfig();
    if (!config) {
      return NextResponse.json({ ok: false, reason: "SUPABASE_SECRET_KEY pa konfigire sou sèvè a. Ajoute l nan Vercel epi Redeploy." });
    }
    const svc = createClient(config.url, config.key, { auth: { persistSession: false, autoRefreshToken: false } });

    // ---------- moun k ap fè demann lan (yon sèl rekèt, itilize pou wòl + piste odit) ----------
    type CallerRow = { username: string; prenom: string; nom: string; role: string };
    let callerRow: CallerRow | null = null;
    async function caller(): Promise<CallerRow | null> {
      if (callerRow) return callerRow;
      const token = String(body.token ?? "");
      if (!token) return null;
      const { data } = await svc.auth.getUser(token);
      if (!data.user) return null;
      const { data: s } = await svc.from("staff").select("username, prenom, nom, role").eq("auth_user_id", data.user.id).maybeSingle();
      if (!s) return null;
      callerRow = { username: String(s.username ?? ""), prenom: String(s.prenom ?? ""), nom: String(s.nom ?? ""), role: String(s.role ?? "") };
      return callerRow;
    }
    async function callerRole(): Promise<"admin" | "employe" | "agent_retrait" | "agent_reception" | "comptable" | "dokasav" | null> {
      const c = await caller();
      return (c?.role as "admin" | "employe" | "agent_retrait" | "agent_reception" | "comptable" | "dokasav") ?? null;
    }
    /** Piste odit (journal) — ne fait rien si, par un bug ailleurs, l'appelant n'a pas pu être identifié. */
    async function auditCaller(req: Request, action: string, details: string, customerCode = "") {
      const c = await caller();
      if (c) await writeAudit(svc, req, c, action, details, customerCode);
    }

    // ---------- bootstrap: premye admin (sèlman si staff vid + SETUP_SECRET) ----------
    if (action === "bootstrap") {
      // SEKIRITE: san sa a, nenpòt moun ki jwenn deplwaman an anvan mèt la —
      // oswa nenpòt lè tab `staff` la vin vid — te ka kreye pwòp kont admin li.
      if (!SETUP_SECRET) {
        return NextResponse.json({ ok: false, reason: "SETUP_SECRET pa konfigire nan Vercel. Ajoute l epi Redeploy pou kreye premye admin nan." });
      }
      if (!secretOk(String(body.setup_secret ?? ""))) {
        return NextResponse.json({ ok: false, reason: "Clé d'installation invalide." }, { status: 403 });
      }
      const { count } = await svc.from("staff").select("*", { count: "exact", head: true });
      if ((count ?? 0) > 0) return NextResponse.json({ ok: false, reason: "Sistèm nan deja gen yon administratè." });
      const username = String(body.username ?? "").trim();
      const password = String(body.password ?? "");
      if (!username || password.length < 10) return NextResponse.json({ ok: false, reason: "Username + modpas 10 karaktè minimòm obligatwa." });
      const { data: u, error } = await svc.auth.admin.createUser({
        email: staffEmail(username), password, email_confirm: true
      });
      if (error) return NextResponse.json({ ok: false, reason: error.message });
      const { error: e2 } = await svc.from("staff").insert({
        auth_user_id: u.user.id, role: "admin", username,
        nom: String(body.nom ?? ""), prenom: String(body.prenom ?? "")
      });
      if (e2) return NextResponse.json({ ok: false, reason: e2.message });
      // Pa gen "caller" — se premye admin lan k ap kreye tèt li. Ekri jounal
      // la dirèkteman, san pase pa auditCaller() ki mande yon sesyon staff.
      try {
        await svc.from("journal").insert({
          user_name: `${username} · admin`, action: "Premier administrateur créé",
          details: `Compte "${username}" créé via SETUP_SECRET.`, package_ref: "", customer_code: "",
          ip_address: clientIp(req),
          user_agent: (req.headers.get("user-agent") ?? "").slice(0, 400)
        });
      } catch (error) { console.error("[admin-auth:audit-bootstrap]", error); }
      return NextResponse.json({ ok: true });
    }

    const role = await callerRole();

    // ---------- create_staff (admin sèlman) ----------
    if (action === "create_staff") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const username = String(body.username ?? "").trim();
      const password = String(body.password ?? "");
      const newRole = body.role === "admin"
        ? "admin"
        : body.role === "agent_retrait" ? "agent_retrait"
        : body.role === "agent_reception" ? "agent_reception"
        : body.role === "comptable" ? "comptable"
        : body.role === "dokasav" ? "dokasav" : "employe";
      const pickupVilleId = String(body.pickup_ville_id ?? "").trim();
      if (!username || password.length < 10) return NextResponse.json({ ok: false, reason: "Username + modpas 10 karaktè minimòm obligatwa." });
      if (newRole === "agent_retrait" && !pickupVilleId) {
        return NextResponse.json({ ok: false, reason: "Chwazi zòn/pwen rekiperasyon ajan an." });
      }
      const { data: u, error } = await svc.auth.admin.createUser({
        email: staffEmail(username), password, email_confirm: true
      });
      if (error) return NextResponse.json({ ok: false, reason: error.message.includes("already") ? "Username sa a egziste deja." : error.message });
      const { error: e2 } = await svc.from("staff").insert({
        auth_user_id: u.user.id, role: newRole, username,
        nom: String(body.nom ?? ""), prenom: String(body.prenom ?? ""),
        email: String(body.email ?? ""), phone: String(body.phone ?? ""),
        id_number: String(body.id_number ?? ""), id_photo_url: String(body.id_photo_url ?? ""),
        pickup_ville_id: newRole === "agent_retrait" ? pickupVilleId : null
      });
      if (e2) { await svc.auth.admin.deleteUser(u.user.id); return NextResponse.json({ ok: false, reason: e2.message }); }
      await auditCaller(req, "Employé créé", `${username} (${newRole})`);
      return NextResponse.json({ ok: true });
    }

    // ---------- reset_staff_password (admin sèlman) ----------
    // Yon admin ka re-bay yon modpas pou yon anplwaye san efase kont li,
    // konsa istorik travay ak referans kont lan rete entak.
    if (action === "reset_staff_password") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const staffId = String(body.staff_id ?? "");
      const password = String(body.password ?? "");
      if (!staffId || password.length < 10) {
        return NextResponse.json({ ok: false, reason: "Mot de passe 10 karaktè minimòm obligatwa." });
      }
      const { data: member } = await svc.from("staff").select("auth_user_id, username").eq("id", staffId).maybeSingle();
      if (!member?.auth_user_id) return NextResponse.json({ ok: false, reason: "Compte employé introuvable." });
      const { error } = await svc.auth.admin.updateUserById(member.auth_user_id, { password });
      if (error) return NextResponse.json({ ok: false, reason: error.message });
      await auditCaller(req, "Modpas anplwaye reyajiste", String(member.username ?? staffId));
      return NextResponse.json({ ok: true });
    }

    // ---------- update_staff (admin sèlman) ----------
    // Modifye enfòmasyon yon kont (non, telefòn, zòn, non itilizatè) epi,
    // si admin nan bay youn, yon nouvo modpas. Non itilizatè a se idantifyan
    // koneksyon an (imèl entèn) : li chanje nan Supabase Auth tou.
    if (action === "update_staff") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const staffId = String(body.staff_id ?? "");
      const { data: member } = await svc.from("staff").select("id, auth_user_id, username, role").eq("id", staffId).maybeSingle();
      if (!member?.auth_user_id) return NextResponse.json({ ok: false, reason: "Compte employé introuvable." });
      const oldUsername = String(member.username ?? "");
      const username = String(body.username ?? oldUsername).trim();
      const usernameChanged = username.toLowerCase() !== oldUsername.toLowerCase();
      if (!username) return NextResponse.json({ ok: false, reason: "Nom d'utilisateur obligatoire." });
      if (usernameChanged && !/^[a-z0-9._-]{3,40}$/i.test(username)) {
        return NextResponse.json({ ok: false, reason: "Nom d'utilisateur : 3 à 40 caractères, lettres, chiffres, point, tiret." });
      }
      const password = String(body.password ?? "");
      if (password && password.length < 10) return NextResponse.json({ ok: false, reason: "Mot de passe : 10 caractères minimum." });
      const pickupVilleId = String(body.pickup_ville_id ?? "").trim();
      if (member.role === "agent_retrait" && !pickupVilleId) return NextResponse.json({ ok: false, reason: "Chwazi zòn/pwen rekiperasyon ajan an." });
      if (usernameChanged) {
        const { data: taken } = await svc.from("staff").select("id").ilike("username", username).neq("id", staffId).limit(1);
        if (taken?.length) return NextResponse.json({ ok: false, reason: "Ce nom d'utilisateur est déjà pris." });
      }
      const authPatch: { email?: string; password?: string; email_confirm?: boolean } = {};
      if (usernameChanged) { authPatch.email = staffEmail(username); authPatch.email_confirm = true; }
      if (password) authPatch.password = password;
      if (Object.keys(authPatch).length) {
        const { error } = await svc.auth.admin.updateUserById(member.auth_user_id, authPatch);
        if (error) return NextResponse.json({ ok: false, reason: error.message.includes("already") ? "Ce nom d'utilisateur est déjà pris." : error.message });
      }
      const { error: e2 } = await svc.from("staff").update({
        username, nom: String(body.nom ?? ""), prenom: String(body.prenom ?? ""),
        email: String(body.email ?? ""), phone: String(body.phone ?? ""), id_number: String(body.id_number ?? ""),
        ...(member.role === "agent_retrait" ? { pickup_ville_id: pickupVilleId } : {})
      }).eq("id", staffId);
      if (e2) {
        // Remet l'identifiant de connexion d'origine : le compte reste utilisable.
        if (usernameChanged) await svc.auth.admin.updateUserById(member.auth_user_id, { email: staffEmail(oldUsername), email_confirm: true }).catch(() => null);
        return NextResponse.json({ ok: false, reason: e2.message });
      }
      await auditCaller(req, "Compte employé modifié", `${oldUsername}${usernameChanged ? " → " + username : ""}${password ? " · nouveau mot de passe" : ""}`);
      return NextResponse.json({ ok: true, username });
    }

    // ---------- delete_staff (admin sèlman) ----------
    if (action === "delete_staff") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const id = String(body.staff_id ?? "");
      const { data: s } = await svc.from("staff").select("auth_user_id, username, role").eq("id", id).maybeSingle();
      if (s?.auth_user_id) await svc.auth.admin.deleteUser(s.auth_user_id).catch(() => null);
      await svc.from("staff").delete().eq("id", id);
      await auditCaller(req, "Employé supprimé", `${s?.username ?? id} (${s?.role ?? "?"})`);
      return NextResponse.json({ ok: true });
    }

    // ---------- activate_client: kòd MC -> kont + modpas inisyal ----------
    if (action === "activate_client") {
      if (role !== "admin" && role !== "employe") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const clientId = String(body.client_id ?? "");
      // Nòmalizasyon V7.2: "25487" -> "MC-25487" — kle inik kliyan an
      const rawCode = String(body.mc_code ?? "").trim().replace(/\s+/g, "").toUpperCase();
      const code = rawCode ? (rawCode.startsWith("MC-") ? rawCode : "MC-" + rawCode.replace(/^MC/, "").replace(/^-+/, "")) : "";
      if (!clientId || !code) return NextResponse.json({ ok: false, reason: "Kòd MC obligatwa." });
      const pass = generatedPassword();
      const linked = await ensureClientAuthAccount(svc, clientId, code, pass, { activate: true });
      if (!linked.ok) return NextResponse.json({ ok: false, reason: linked.reason });
      await rememberIssuedPassword(svc, linked.authUserId, pass);
      await auditCaller(req, "Compte client activé", `Kòd MC ${code}`, code);
      return NextResponse.json({ ok: true, password: pass, username: code });
    }

    // ---------- update_client (admin, employé) : fiche + recopie partout ----------
    if (action === "update_client") {
      if (role !== "admin" && role !== "employe") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const clientId = String(body.client_id ?? "");
      const r = await updateClientEverywhere(svc, clientId, body.client ?? {}, { isAdmin: role === "admin" });
      if (!r.ok) return NextResponse.json(r);
      const code = String(body.client?.customer_code ?? "");
      if (r.changes.length) await auditCaller(req, "Modification client", r.changes.join(" · "), code);
      return NextResponse.json(r);
    }

    // ---------- client_credentials : renvoyer les identifiants actuels (sans les changer) ----------
    if (action === "client_credentials") {
      if (role !== "admin" && role !== "employe") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const { data: c } = await svc.from("clients").select("customer_code, auth_user_id").eq("id", String(body.client_id ?? "")).maybeSingle();
      const code = String(c?.customer_code ?? "").trim();
      if (!c || !code) return NextResponse.json({ ok: false, reason: "Ce client n'a pas encore de compte actif." });
      if (!c.auth_user_id) return NextResponse.json({ ok: false, reason: "Ce client n'a pas encore d'accès en ligne. Envoyez-lui un nouveau mot de passe." });
      const r = await readIssuedPassword(svc, c.auth_user_id, code);
      if (!r.ok) return NextResponse.json(r);
      await auditCaller(req, "Identifiants client renvoyés", code, code);
      return NextResponse.json({ ok: true, username: code, password: r.password });
    }

    // ---------- reset_client_password ----------
    if (action === "reset_client_password") {
      if (role !== "admin" && role !== "employe") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const clientId = String(body.client_id ?? "");
      const { data: c } = await svc.from("clients")
        .select("customer_code").eq("id", clientId).maybeSingle();
      if (!c) return NextResponse.json({ ok: false, reason: "Kliyan pa jwenn." });
      const code = String(c.customer_code ?? "").trim();
      if (!code) return NextResponse.json({ ok: false, reason: "Kliyan sa a poko gen kòd MC · sèvi ak 'Créer compte MCPACK' pito." });
      const pass = generatedPassword();
      const linked = await ensureClientAuthAccount(svc, clientId, code, pass);
      if (!linked.ok) return NextResponse.json({ ok: false, reason: linked.reason });
      await rememberIssuedPassword(svc, linked.authUserId, pass);
      await auditCaller(req, "Modpas kliyan reyajiste", code, code);
      return NextResponse.json({ ok: true, password: pass, username: code });
    }

    // ---------- Kreye/renouvle yon liy afilye + voye imèl (pataje ant approve/renew) ----------
    // Jenere yon kòd/lyen/login TOUNÈF, yon kontra 3 mwa, epi voye yon imèl
    // (kontra PDF STANDA telechaje + lyen + kredansyèl). Retounen { ok:false, reason }
    // si yon bagay echwe, sinon { ok:true, aff, username, password, referralLink, mailSent, mailError }.
    async function createAffiliateAndNotify(basis: {
      application_id: string | null; fullname: string; email: string; phone: string; whatsapp: string;
      renewed_from_affiliate_id: string | null;
    }) {
      const isRenewal = !!basis.renewed_from_affiliate_id;
      const { data: settingsRows } = await svc.from("app_settings").select("*").in("key", ["affiliate_commission_amount", "affiliate_contract_pdf_url"]);
      const settings = Object.fromEntries((settingsRows ?? []).map((s: { key: string; value: string }) => [s.key, s.value]));
      const commissionAmount = Number(settings.affiliate_commission_amount) > 0 ? Number(settings.affiliate_commission_amount) : 10;
      // Le modèle de contrat est dans un compartiment privé : lien temporaire de 10 min
      // pour que le serveur d'envoi puisse le joindre au courriel.
      const contractRaw = String(settings.affiliate_contract_pdf_url ?? "").trim();
      const contractPdfUrl = contractRaw ? await signedStaffDocUrl(svc, contractRaw, 600) : null;

      let code = generateAffiliateCode(basis.fullname);
      // Kòd dwe inik — reesye kèk fwa si koyensidans (ra men posib).
      for (let i = 0; i < 5; i++) {
        const { data: exists } = await svc.from("affiliates").select("id").eq("code", code).maybeSingle();
        if (!exists) break;
        code = generateAffiliateCode(basis.fullname);
      }
      const password = generateAffiliatePassword();
      const contractStart = new Date();
      const contractEnd = new Date(contractStart);
      contractEnd.setMonth(contractEnd.getMonth() + 3);
      const toISODate = (d: Date) => d.toISOString().slice(0, 10);
      const referralLink = `${SITE_URL}/inscription?ref=${code}`;

      const { data: aff, error: affErr } = await svc.from("affiliates").insert({
        application_id: basis.application_id, fullname: basis.fullname, email: basis.email,
        phone: basis.phone, whatsapp: basis.whatsapp, code, username: code,
        password_hash: hashPassword(password), referral_link: referralLink,
        contract_start: toISODate(contractStart), contract_end: toISODate(contractEnd),
        status: "active", commission_amount: commissionAmount,
        renewed_from_affiliate_id: basis.renewed_from_affiliate_id
      }).select("*").single();
      if (affErr) return { ok: false as const, reason: affErr.message.includes("duplicate") ? "Code déjà utilisé, réessayez." : affErr.message };

      let mailSent = false, mailError = "";
      const key = process.env.RESEND_API_KEY;
      if (key) {
        const { subject, html } = buildAffiliateApprovalEmail({
          fullname: basis.fullname, code, username: code, password, referralLink,
          contractStart: toISODate(contractStart), contractEnd: toISODate(contractEnd), commissionAmount, isRenewal
        });
        const r = await sendAffiliateApprovalEmail(key, basis.email, subject, html, contractPdfUrl);
        mailSent = r.ok;
        if (!r.ok) mailError = r.message;
      } else {
        mailError = "RESEND_API_KEY pa konfigire · imèl la pa voye.";
      }

      return { ok: true as const, aff, username: code, password, referralLink, contractStart: toISODate(contractStart), contractEnd: toISODate(contractEnd), mailSent, mailError };
    }

    // ---------- affiliate_approve (admin sèlman) ----------
    if (action === "affiliate_approve") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const applicationId = String(body.application_id ?? "");
      // Reklame kandidati a ATOMIKMAN: de klik rapid (oswa de admin) te ka
      // kreye DE afilye (de kòd, de modpas, de imèl) pou menm moun lan.
      const { data: appRow } = await svc.from("affiliate_applications").update({ status: "approved" })
        .eq("id", applicationId).eq("status", "pending").select("*").maybeSingle();
      if (!appRow) {
        const { data: exists } = await svc.from("affiliate_applications").select("id").eq("id", applicationId).maybeSingle();
        return NextResponse.json({ ok: false, reason: exists ? "Cette candidature a déjà été traitée." : "Candidature introuvable." });
      }

      const r = await createAffiliateAndNotify({
        application_id: appRow.id, fullname: appRow.fullname, email: appRow.email,
        phone: appRow.phone, whatsapp: appRow.whatsapp, renewed_from_affiliate_id: null
      });
      if (!r.ok) {
        await svc.from("affiliate_applications").update({ status: "pending" }).eq("id", appRow.id);
        return NextResponse.json(r);
      }
      await auditCaller(req, "Affilié approuvé", `${r.username} · ${appRow.fullname}`);
      return NextResponse.json({ ok: true, affiliate: r.aff, username: r.username, password: r.password, referralLink: r.referralLink, mailSent: r.mailSent, mailError: r.mailError });
    }

    // ---------- affiliate_reject (admin sèlman) ----------
    if (action === "affiliate_reject") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const applicationId = String(body.application_id ?? "");
      const { error } = await svc.from("affiliate_applications").update({ status: "rejected" }).eq("id", applicationId).eq("status", "pending");
      if (error) return NextResponse.json({ ok: false, reason: error.message });
      await auditCaller(req, "Candidature affilié rejetée", applicationId);
      return NextResponse.json({ ok: true });
    }

    // ---------- affiliate_revoke (admin sèlman) — bloke lyen an anvan 3 mwa ----------
    if (action === "affiliate_revoke") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const affiliateId = String(body.affiliate_id ?? "");
      const { error } = await svc.from("affiliates").update({ status: "revoked" }).eq("id", affiliateId);
      if (error) return NextResponse.json({ ok: false, reason: error.message });
      await svc.from("affiliate_sessions").delete().eq("affiliate_id", affiliateId);
      await auditCaller(req, "Affilié révoqué", affiliateId);
      return NextResponse.json({ ok: true });
    }

    // ---------- affiliate_reactivate (admin sèlman) — anile yon revokasyon ----------
    // MENM kòd, MENM lyen, MENM modpas: afilye a ka rekonekte touswit e
    // komisyon yo rekòmanse pou fakti ki fèt APRE reaktivasyon an. Si kontra
    // a te deja fini pandan revokasyon an, nou louvri yon nouvo peryòd 3 mwa
    // (sinon trigger komisyon an — ki tcheke dat yo — pa ta janm peye l).
    if (action === "affiliate_reactivate") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const affiliateId = String(body.affiliate_id ?? "");
      const { data: aff } = await svc.from("affiliates").select("id, status, contract_start, contract_end").eq("id", affiliateId).maybeSingle();
      if (!aff) return NextResponse.json({ ok: false, reason: "Affilié introuvable." });
      if (aff.status !== "revoked") return NextResponse.json({ ok: false, reason: "Seul un affilié révoqué peut être réactivé." });

      const today = new Date().toISOString().slice(0, 10);
      const patch: Record<string, string> = { status: "active" };
      const restarted = String(aff.contract_end) < today;
      if (restarted) {
        const end = new Date();
        end.setMonth(end.getMonth() + 3);
        patch.contract_start = today;
        patch.contract_end = end.toISOString().slice(0, 10);
      }
      // Kondisyon status=revoked nan UPDATE la: de klik rapid pa fè de reaktivasyon.
      const { data: updated, error } = await svc.from("affiliates").update(patch)
        .eq("id", affiliateId).eq("status", "revoked").select("contract_start, contract_end").maybeSingle();
      if (error) return NextResponse.json({ ok: false, reason: error.message });
      if (!updated) return NextResponse.json({ ok: false, reason: "Cet affilié a déjà été réactivé." });
      await auditCaller(req, "Affilié réactivé", `${affiliateId}${restarted ? ` · nouveau contrat ${updated.contract_start} → ${updated.contract_end}` : ""}`);
      return NextResponse.json({ ok: true, restarted, contractStart: updated.contract_start, contractEnd: updated.contract_end });
    }

    // ---------- affiliate_renew (admin sèlman) ----------
    // Renouvèlman = NOUVO liy afilye (nouvo kòd/lyen/login/imèl), JAMÈ yon
    // modifikasyon sou plas — jan STANDA konfime l la. Ansyen liy la pase
    // "expired" epi rete kòm istorik (kliyan ki te enskri anba li kontinye
    // konte pou komisyon sèlman pandan fenèt ANSYEN kontra a, deja ekspire).
    if (action === "affiliate_renew") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const affiliateId = String(body.affiliate_id ?? "");
      const { data: old } = await svc.from("affiliates").select("*").eq("id", affiliateId).maybeSingle();
      if (!old) return NextResponse.json({ ok: false, reason: "Affilié introuvable." });
      if (old.status === "revoked") return NextResponse.json({ ok: false, reason: "Cet affilié a été révoqué : il ne peut pas être renouvelé." });
      // Sans ce contrôle, renouveler deux fois le même contrat créait deux
      // lignes actives (deux liens valides) pour la même personne.
      const { data: successor } = await svc.from("affiliates").select("id").eq("renewed_from_affiliate_id", old.id).limit(1).maybeSingle();
      if (successor) return NextResponse.json({ ok: false, reason: "Ce contrat a déjà été renouvelé." });

      const r = await createAffiliateAndNotify({
        application_id: old.application_id, fullname: old.fullname, email: old.email,
        phone: old.phone, whatsapp: old.whatsapp, renewed_from_affiliate_id: old.id
      });
      if (!r.ok) return NextResponse.json(r);

      // L'ancien lien s'éteint SEULEMENT une fois le nouveau créé avec succès
      // (jamais les deux à la fois inactifs si l'insert échoue plus haut).
      await svc.from("affiliates").update({ status: "expired" }).eq("id", old.id);
      await svc.from("affiliate_sessions").delete().eq("affiliate_id", old.id);
      await auditCaller(req, "Affilié renouvelé", `${old.code} -> ${r.username}`);

      return NextResponse.json({
        ok: true, affiliate: r.aff, username: r.username, password: r.password, referralLink: r.referralLink,
        contractStart: r.contractStart, contractEnd: r.contractEnd, mailSent: r.mailSent, mailError: r.mailError
      });
    }

    // ---------- affiliate_reset_password (admin sèlman) ----------
    // Menm prensip ak reset_client_password/reset_staff_password: username
    // (kòd/lyen) pa chanje, sèlman modpas la. Ansyen sesyon yo envalide.
    if (action === "affiliate_reset_password") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const affiliateId = String(body.affiliate_id ?? "");
      const { data: aff } = await svc.from("affiliates").select("id").eq("id", affiliateId).maybeSingle();
      if (!aff) return NextResponse.json({ ok: false, reason: "Affilié introuvable." });
      const password = generateAffiliatePassword();
      const { error } = await svc.from("affiliates").update({ password_hash: hashPassword(password) }).eq("id", affiliateId);
      if (error) return NextResponse.json({ ok: false, reason: error.message });
      await svc.from("affiliate_sessions").delete().eq("affiliate_id", affiliateId);
      await auditCaller(req, "Modpas affilié reyajiste", affiliateId);
      return NextResponse.json({ ok: true, password });
    }

    // ---------- affiliate_mark_commission_paid (admin sèlman) ----------
    if (action === "affiliate_mark_commission_paid") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const commissionId = String(body.commission_id ?? "");
      const method = String(body.payout_method ?? "");
      if (!PAYOUT_METHODS.has(method)) return NextResponse.json({ ok: false, reason: "Mode de paiement invalide." });
      const paidBy = (await caller())?.username ?? "";
      const { data: commission } = await svc.from("affiliate_commissions").select("amount").eq("id", commissionId).maybeSingle();
      if (!commission) return NextResponse.json({ ok: false, reason: "Commission introuvable." });
      const { error } = await svc.from("affiliate_commissions").update({
        status: "paid", paid_at: new Date().toISOString(), payout_method: method, paid_by: paidBy,
        paid_amount_htg: toPayoutHtg(Number(commission.amount))
      }).eq("id", commissionId).eq("status", "due");
      if (error) return NextResponse.json({ ok: false, reason: error.message });
      await auditCaller(req, "Commission affilié payée", `${commissionId} · ${method}`);
      return NextResponse.json({ ok: true });
    }

    // ---------- affiliate_contract_url (admin sèlman) — kontra siyen afilye a ----------
    // Bucket PRIVE: lyen siyen 5 minit, jamè yon URL piblik pèmanan.
    // ---------- staff_doc_url (admin) : lien temporaire vers une pièce interne ----------
    if (action === "staff_doc_url") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const url = await signedStaffDocUrl(svc, String(body.url ?? ""), 300);
      if (!url) return NextResponse.json({ ok: false, reason: "Document indisponible." });
      return NextResponse.json({ ok: true, url });
    }

    if (action === "affiliate_contract_url") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const affiliateId = String(body.affiliate_id ?? "");
      const { data: aff } = await svc.from("affiliates").select("signed_contract_path").eq("id", affiliateId).maybeSingle();
      if (!aff?.signed_contract_path) return NextResponse.json({ ok: false, reason: "Cet affilié n'a pas encore envoyé son contrat signé." });
      const { data, error } = await svc.storage.from(SIGNED_CONTRACT_BUCKET).createSignedUrl(aff.signed_contract_path, 300);
      if (error || !data?.signedUrl) return NextResponse.json({ ok: false, reason: "Contrat indisponible." });
      return NextResponse.json({ ok: true, url: data.signedUrl });
    }

    // ---------- affiliate_overview (admin sèlman) — "antre" nan espas yon afilye ----------
    // LEKTI SÈLMAN. Admin nan wè EGZAKTEMAN sa afilye a wè (menm fonksyon
    // buildAffiliateOverview ak /api/affiliate-portal "me"), plis tout sa ki
    // gen rapò ak li: kandidati + pyès idantite, istorik renouvèlman,
    // koneksyon, detay chak komisyon, eta kont kliyan li refere yo.
    // Pa gen enpèsonasyon (admin pa janm resevwa yon sesyon afilye): li pa ka
    // aji nan non afilye a (chanje nimewo peman li, voye yon kontra, elatriye).
    if (action === "affiliate_overview") {
      if (role !== "admin") return NextResponse.json({ ok: false, reason: "Accès refusé." });
      const affiliateId = String(body.affiliate_id ?? "");
      const { data: aff } = await svc.from("affiliates").select("*").eq("id", affiliateId).maybeSingle();
      if (!aff) return NextResponse.json({ ok: false, reason: "Affilié introuvable." });

      const overview = await buildAffiliateOverview(svc, aff);
      if (!overview.ok) return NextResponse.json({ ok: false, reason: overview.reason });

      const commissionIds = overview.data.commissions.map((c: { invoice_id: string }) => c.invoice_id).filter(Boolean);
      const clientIds = overview.data.referredClients.map((c) => c.id);
      const [applicationRes, predecessorRes, successorsRes, sessionsRes, invoicesRes, clientsRes, eventsRes] = await Promise.all([
        aff.application_id
          ? svc.from("affiliate_applications").select("fullname, email, phone, whatsapp, city, id_type, id_number, motivation, status, created_at").eq("id", aff.application_id).maybeSingle()
          : Promise.resolve({ data: null }),
        aff.renewed_from_affiliate_id
          ? svc.from("affiliates").select("id, code, status, contract_start, contract_end").eq("id", aff.renewed_from_affiliate_id).maybeSingle()
          : Promise.resolve({ data: null }),
        svc.from("affiliates").select("id, code, status, contract_start, contract_end").eq("renewed_from_affiliate_id", aff.id).order("created_at", { ascending: true }),
        svc.from("affiliate_sessions").select("created_at, expires_at").eq("affiliate_id", aff.id).order("created_at", { ascending: false }).limit(20),
        commissionIds.length
          ? svc.from("invoices").select("id, invoice_number, customer_code, customer_name").in("id", commissionIds)
          : Promise.resolve({ data: [] }),
        clientIds.length
          ? svc.from("clients").select("id, account_status, phone, whatsapp").in("id", clientIds)
          : Promise.resolve({ data: [] }),
        svc.from("staff_notifications").select("event_key, title, message, created_at")
          .eq("source_affiliate_id", aff.id).order("created_at", { ascending: false }).limit(200),
      ]);
      // Yon evènman = yon liy pa admin; nou regwoupe yo pa eventId (event_key = affiliate:<eventId>:staff:<id>).
      const seenEvents = new Set<string>();
      const events = ((eventsRes.data ?? []) as Array<{ event_key: string; title: string; message: string; created_at: string }>)
        .filter((e) => { const k = e.event_key.split(":staff:")[0]; if (seenEvents.has(k)) return false; seenEvents.add(k); return true; })
        .slice(0, 50)
        .map(({ title, message, created_at }) => ({ title, message, created_at }));

      const nowIso = new Date().toISOString();
      const sessions = (sessionsRes.data ?? []) as Array<{ created_at: string; expires_at: string }>;
      const invoiceById = new Map(((invoicesRes.data ?? []) as Array<{ id: string; invoice_number: string; customer_code: string; customer_name: string }>).map((i) => [i.id, i]));
      const clientById = new Map(((clientsRes.data ?? []) as Array<{ id: string; account_status: string | null; phone: string | null; whatsapp: string | null }>).map((c) => [c.id, c]));

      return NextResponse.json({
        ok: true,
        ...overview.data,
        commissions: overview.data.commissions.map((c: { invoice_id: string }) => {
          const inv = invoiceById.get(c.invoice_id);
          return { ...c, invoice_number: inv?.invoice_number ?? "", customer_code: inv?.customer_code ?? "", customer_name: inv?.customer_name ?? "" };
        }),
        referredClients: overview.data.referredClients.map((c) => ({
          ...c,
          account_status: clientById.get(c.id)?.account_status ?? "",
          phone: clientById.get(c.id)?.phone ?? clientById.get(c.id)?.whatsapp ?? ""
        })),
        admin: {
          id: aff.id, email: aff.email, phone: aff.phone, whatsapp: aff.whatsapp, username: aff.username,
          created_at: aff.created_at, has_signed_contract: !!aff.signed_contract_path,
          application: applicationRes.data ?? null,
          predecessor: predecessorRes.data ?? null,
          successors: successorsRes.data ?? [],
          last_login_at: sessions[0]?.created_at ?? null,
          active_sessions: sessions.filter((s) => s.expires_at > nowIso).length,
          events
        }
      });
    }

    return NextResponse.json({ ok: false, reason: "Aksyon enkoni." });
  } catch (e) {
    // Pa gen detay entèn (non tab, erè Postgres, stack) ki soti bay kliyan an.
    console.error("[admin-auth]", e);
    return NextResponse.json({ ok: false, reason: "Erreur serveur." }, { status: 500 });
  }
}
