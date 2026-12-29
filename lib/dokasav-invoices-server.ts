import { paymentStatusFromAmounts } from "@/lib/invoice-payable";
import { PAYMENT_INVOICE_COLUMNS } from "@/lib/payment-allocation";

/**
 * CORRECTIONS « FACTURES / PAIEMENTS » DE L'ESPACE DOKASAV (serveur, clé service).
 * ════════════════════════════════════════════════════════════════════════════
 * - Annuler une facture : seulement sans paiement, sans colis déjà remis et
 *   sans commission d'affiliation déjà versée. Ses colis reviennent au
 *   comptoir (« Disponible », sans facture) avec leur prix, pour être corrigés
 *   puis refacturés. Une facture payée ne disparaît jamais avec son argent :
 *   il faut d'abord annuler les paiements.
 * - Annuler un paiement : seulement un paiement reçu par Dokasav, il y a moins
 *   de 24 h, pas clôturé par STANDA, et dont les colis ne sont pas encore
 *   remis. Passé ce délai, la correction se demande à STANDA.
 * L'appelant (app/api/dokasav-portal) a déjà vérifié le rôle « dokasav ».
 */
type Row = Record<string, any>;
type Fail = { ok: false; reason: string; status: number };
type Audit = (action: string, details: string, ref: string, customer: string) => Promise<void>;
type Scope = { codes: Set<string>; normalize: (value: string) => string; audit: Audit };

/** Délai pendant lequel Dokasav peut annuler un paiement qu'il a reçu. */
export const PAYMENT_UNDO_HOURS = 24;

const code = (value: unknown) => String(value ?? "").trim();
const money = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100;
const fail = (reason: string, status = 400): Fail => ({ ok: false, reason, status });

/** Règle commune (écran + serveur) : ce paiement peut-il encore être annulé par Dokasav ? */
export function paymentUndoable(payment: Row, invoiceHasDelivered: boolean, now = Date.now()) {
  const at = Date.parse(code(payment.created_at));
  return code(payment.recorded_by_role) === "dokasav" && !payment.settled_at && !invoiceHasDelivered
    && Number.isFinite(at) && now - at < PAYMENT_UNDO_HOURS * 3_600_000;
}

export async function cancelDokasavInvoice(db: any, input: { id: string } & Scope): Promise<{ ok: true; restored: number } | Fail> {
  const found = await db.from("invoices")
    .select("id, invoice_number, customer_code, total_usd, payment_paid_usd, payment_paid_htg, pdf_path, pdf_url").eq("id", input.id).maybeSingle();
  if (found.error) throw found.error;
  const invoice = found.data as Row | null;
  if (!invoice) return fail("Facture introuvable. Actualisez l'écran.", 404);
  if (!input.codes.has(input.normalize(code(invoice.customer_code)))) return fail("Cette facture n'est pas à un client Dokasav.", 403);

  const [payments, commissions, parcels] = await Promise.all([
    db.from("invoice_payments").select("id", { count: "exact", head: true }).eq("invoice_id", invoice.id),
    db.from("affiliate_commissions").select("id", { count: "exact", head: true }).eq("invoice_id", invoice.id).eq("status", "paid"),
    db.from("packages").select("id, status").eq("invoice_id", invoice.id),
  ]);
  if (payments.error) throw payments.error;
  if (commissions.error) throw commissions.error;
  if (parcels.error) throw parcels.error;
  if ((payments.count ?? 0) > 0 || money(invoice.payment_paid_usd) > 0 || money(invoice.payment_paid_htg) > 0) {
    return fail("Cette facture a déjà des paiements : annulez d'abord ses paiements.", 409);
  }
  if ((commissions.count ?? 0) > 0) return fail("La commission de cette facture est déjà versée à un affilié : demandez la correction à STANDA.", 409);
  const list = (parcels.data ?? []) as Row[];
  if (list.some((p) => code(p.status) === "Livré")) {
    return fail("Des colis de cette facture sont déjà remis au client : elle ne peut plus être annulée.", 409);
  }

  // 1) Les colis quittent la facture D'ABORD (seulement s'ils sont encore au comptoir).
  //    Une remise lancée en même temps sur un autre appareil ne peut plus les marquer
  //    « Livré » sans facture (counterDeliver exige invoice_id) : la dette ne disparaît pas.
  const statusById = new Map(list.map((p) => [code(p.id), code(p.status)]));
  const ids = Array.from(statusById.keys());
  const restore = async (moved: string[]) => {
    for (const status of new Set(moved.map((id) => statusById.get(id) ?? "Disponible"))) {
      const group = moved.filter((id) => (statusById.get(id) ?? "Disponible") === status);
      const back = await db.from("packages").update({ invoice_id: invoice.id, status }).in("id", group).is("invoice_id", null).eq("status", "Disponible");
      if (back.error) console.error("[dokasav-invoices:rollback]", back.error);
    }
  };
  let moved: string[] = [];
  if (ids.length) {
    const detach = await db.from("packages").update({ status: "Disponible", invoice_id: null })
      .in("id", ids).eq("invoice_id", invoice.id).in("status", ["Disponible", "Facturé"]).select("id");
    if (detach.error) throw detach.error;
    moved = ((detach.data ?? []) as Row[]).map((p) => code(p.id));
    if (moved.length !== ids.length) {
      await restore(moved);
      return fail("Un colis de cette facture vient de changer (remis ou modifié). Actualisez l'écran.", 409);
    }
  }

  // 2) Suppression gardée : si un paiement arrive entre-temps, la facture n'est plus à 0 et rien n'est supprimé.
  //    (invoice_items et une commission non versée suivent la facture.)
  const removed = await db.from("invoices").delete().eq("id", invoice.id)
    .eq("payment_paid_usd", 0).eq("payment_paid_htg", 0).select("id");
  if (removed.error || !(removed.data ?? []).length) {
    await restore(moved);
    if (removed.error) throw removed.error;
    return fail("Un paiement vient d'être enregistré sur cette facture. Actualisez l'écran.", 409);
  }

  const pdf = code(invoice.pdf_path || invoice.pdf_url);
  if (pdf) {
    try {
      const path = decodeURIComponent(pdf.split("/invoices/").pop() ?? "");
      if (path) await db.storage.from("invoices").remove([path]);
    } catch (error) { console.error("[dokasav-invoices:pdf]", error); }
  }
  await input.audit("Annulation Facture",
    `${invoice.invoice_number} supprimée · ${money(invoice.total_usd)} USD · ${ids.length} colis remis au comptoir · espace Dokasav`,
    code(invoice.invoice_number), code(invoice.customer_code));
  return { ok: true, restored: ids.length };
}

export async function cancelDokasavPayment(db: any, input: { id: string } & Scope): Promise<{ ok: true; invoice_number: string } | Fail> {
  const found = await db.from("invoice_payments")
    .select("id, invoice_id, amount, currency, payment_method, applied_usd, applied_htg, recorded_by_role, settled_at, created_at").eq("id", input.id).maybeSingle();
  if (found.error) throw found.error;
  const payment = found.data as Row | null;
  if (!payment) return fail("Paiement introuvable. Actualisez l'écran.", 404);
  const [inv, delivered] = await Promise.all([
    db.from("invoices").select(PAYMENT_INVOICE_COLUMNS + ", payment_status, payment_paid_at, payment_paid_by").eq("id", payment.invoice_id).maybeSingle(),
    db.from("packages").select("id", { count: "exact", head: true }).eq("invoice_id", payment.invoice_id).eq("status", "Livré"),
  ]);
  if (inv.error) throw inv.error;
  if (delivered.error) throw delivered.error;
  const invoice = inv.data as Row | null;
  if (!invoice) return fail("Facture introuvable.", 404);
  if (!input.codes.has(input.normalize(code(invoice.customer_code)))) return fail("Ce paiement n'est pas à un client Dokasav.", 403);
  if (code(payment.recorded_by_role) !== "dokasav") return fail("Ce paiement a été reçu par STANDA : demandez la correction à STANDA.", 403);
  if (payment.settled_at) return fail("Ce paiement est déjà clôturé par STANDA : il ne peut plus être annulé ici.", 409);
  if ((delivered.count ?? 0) > 0) return fail("Les colis de cette facture sont déjà remis : demandez la correction à STANDA.", 409);
  if (!paymentUndoable(payment, false)) return fail(`Un paiement ne s'annule ici que dans les ${PAYMENT_UNDO_HOURS} h : demandez la correction à STANDA.`, 409);
  const appliedUsd = money(payment.applied_usd);
  const appliedHtg = money(payment.applied_htg);
  if (appliedUsd <= 0 && appliedHtg <= 0) return fail("Ce paiement ne peut pas être annulé ici : demandez la correction à STANDA.", 409);

  const priorUsd = money(invoice.payment_paid_usd);
  const priorHtg = money(invoice.payment_paid_htg);
  const nextUsd = Math.max(0, money(priorUsd - appliedUsd));
  const nextHtg = Math.max(0, money(priorHtg - appliedHtg));
  const status = paymentStatusFromAmounts({ ...invoice, payment_paid_usd: nextUsd, payment_paid_htg: nextHtg } as never);
  const keepPaid = status === "Payé";
  // Écriture optimiste : si le solde a bougé depuis la lecture, on n'écrit rien.
  const update = await db.from("invoices").update({
    payment_status: status, payment_paid_usd: nextUsd, payment_paid_htg: nextHtg,
    ...(keepPaid ? {} : { payment_paid_at: null, payment_paid_by: null })
  }).eq("id", invoice.id).eq("payment_paid_usd", priorUsd).eq("payment_paid_htg", priorHtg).select("id");
  if (update.error) throw update.error;
  if (!(update.data ?? []).length) return fail("Le solde vient de changer sur un autre appareil. Actualisez puis recommencez.", 409);

  const removed = await db.from("invoice_payments").delete().eq("id", payment.id).is("settled_at", null).select("id");
  if (removed.error || !(removed.data ?? []).length) {
    // Le paiement reste : on rajoute son montant à la facture (relu à chaque essai, au cas où elle bouge encore).
    let restored = false;
    for (let attempt = 0; attempt < 3 && !restored; attempt++) {
      const now = await db.from("invoices").select(PAYMENT_INVOICE_COLUMNS).eq("id", invoice.id).maybeSingle();
      if (now.error || !now.data) break;
      const usd = money(money(now.data.payment_paid_usd) + appliedUsd);
      const htg = money(money(now.data.payment_paid_htg) + appliedHtg);
      const back = await db.from("invoices").update({
        payment_status: paymentStatusFromAmounts({ ...now.data, payment_paid_usd: usd, payment_paid_htg: htg } as never),
        payment_paid_usd: usd, payment_paid_htg: htg,
        ...(keepPaid ? {} : { payment_paid_at: invoice.payment_paid_at ?? null, payment_paid_by: invoice.payment_paid_by ?? null })
      }).eq("id", invoice.id).eq("payment_paid_usd", now.data.payment_paid_usd).eq("payment_paid_htg", now.data.payment_paid_htg).select("id");
      restored = !back.error && (back.data ?? []).length > 0;
    }
    if (!restored) {
      console.error("[dokasav-invoices:payment-revert] facture", invoice.invoice_number, "paiement", payment.id);
      await input.audit("Paiement — correction à vérifier",
        `${invoice.invoice_number} · annulation du paiement ${money(payment.amount)} ${code(payment.currency)} interrompue : vérifier le solde · espace Dokasav`,
        code(invoice.invoice_number), code(invoice.customer_code));
    }
    if (removed.error) throw removed.error;
    return fail("Ce paiement vient d'être clôturé par STANDA : il ne peut plus être annulé ici.", 409);
  }
  await input.audit("Paiement annulé",
    `${invoice.invoice_number} · ${money(payment.amount)} ${code(payment.currency)} ${code(payment.payment_method)} annulé · espace Dokasav`,
    code(invoice.invoice_number), code(invoice.customer_code));
  return { ok: true, invoice_number: code(invoice.invoice_number) };
}
