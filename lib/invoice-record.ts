/**
 * ENREGISTREMENT D'UNE FACTURE (factures + lignes + colis) à partir du résultat
 * du moteur (déjà vérifié). Partagé par l'administration (session Supabase du
 * navigateur, lib/db.ts) et l'agence de retrait (client « service » côté serveur,
 * app/api/pickup-agent). Mêmes gardes partout : anti double facture, colis du
 * bon client, annulation complète si une étape échoue.
 */
import { round2 } from "./pricing";
import { invoiceLineContent, verifyTotal, type InvoiceComputation } from "./invoice-engine";
import type { Client, Invoice } from "./types";

function schemaIsMissingColumn(error: unknown, column: string): boolean {
  const issue = error as { message?: unknown; details?: unknown; hint?: unknown; code?: unknown } | null;
  const text = [issue?.message, issue?.details, issue?.hint, issue?.code]
    .map((value) => String(value ?? "").toLowerCase()).join(" ");
  return text.includes(column.toLowerCase()) && (
    text.includes("schema cache") || text.includes("column") || text.includes("does not exist") || text.includes("pgrst204")
  );
}

function databaseReason(error: unknown): string {
  const issue = error as { message?: unknown; details?: unknown; hint?: unknown } | null;
  return String(issue?.message ?? issue?.details ?? issue?.hint ?? "Erreur de base de données.")
    .replace(/\s+/g, " ").trim().slice(0, 220);
}

export type InvoiceItemRow = { invoice_id: string; tracking_number: string; tracking_manual?: string; weight: number; content: string; price: number; tax: number; total: number };

export async function insertInvoiceRecord(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any, client: Client, comp: InvoiceComputation, rate: number, mode: "addition" | "small_control"
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ inv: any; invoice_number: string; items: InvoiceItemRow[] }> {
  // Sekirite: refize si moteur la pa t valide, oswa total pa kòrèk
  if (!comp.ok) throw new Error("Facture refusée : " + comp.errors.join(" "));
  if (!verifyTotal(comp)) throw new Error("Erreur de calcul détectée. Facture bloquée.");

  // ══ GAD #1: ANTI DOUB-FAKTI (verifye kont BAZDONE a, pa ekran an) ══
  const pkgIds = comp.lines.map((l) => l.pkg.id);
  if (!pkgIds.length) throw new Error("Aucun colis à facturer.");
  const { data: fresh, error: eCheck } = await db.from("packages")
    .select("id, tracking_number, customer_code, status, invoice_id").in("id", pkgIds);
  if (eCheck) throw eCheck;
  if (!fresh || fresh.length !== pkgIds.length) {
    throw new Error("Certains colis n'existent plus. Rafraîchissez la page.");
  }
  const deja = fresh.filter((p: any) => p.invoice_id || p.status === "Facturé");
  if (deja.length) {
    const { data: dinv } = await db.from("invoices")
      .select("invoice_number, created_at, customer_name")
      .in("id", deja.map((p: any) => p.invoice_id).filter(Boolean));
    const ref = (dinv ?? [])[0];
    throw new Error(
      `Ce colis est déjà facturé (${deja.map((p: any) => p.tracking_number).slice(0, 3).join(", ")})` +
      (ref ? ` · Facture ${ref.invoice_number}, ${new Date(ref.created_at).toLocaleDateString("fr-FR")}, ${ref.customer_name}.` : ".")
    );
  }
  // ══ GAD #2: tout koli dwe apateni kliyan an ══
  const mauvais = fresh.filter((p: any) => p.customer_code !== client.customer_code);
  if (mauvais.length) {
    throw new Error(`Colis d'un autre client détecté (${mauvais[0].tracking_number}). Facture bloquée.`);
  }

  // Sifiks o aza: anpeche kolizyon (2 fakti nan menm milisegond) epi
  // anpeche yon moun devine nimewo fakti youn apre lòt.
  const invRand = (globalThis.crypto ?? crypto).randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase();
  const invoice_number = "SC-" + Date.now().toString().slice(-6) + "-" + invRand;
  const { data: inv, error } = await db.from("invoices").insert({
    invoice_number,
    customer_code: client.customer_code,
    customer_name: client.fullname,
    whatsapp: client.whatsapp,
    pickup_location: client.pickup_location,
    ville: comp.ville,
    subtotal: comp.subtotal,
    tax: comp.taxeFixe,
    frais_dga: comp.fraisDga,
    discount: comp.discount,
    grand_total: comp.totalUsd,
    exchange_rate_used: rate,
    total_usd: comp.totalUsd,
    total_htg: comp.totalHtg,
    package_count: comp.lines.length,
    total_weight: comp.totalWeight,
    calc_mode: mode,
    per_lb_used: comp.perLb,
    // ── SERVICE ORDER (V15) ──
    // Sou yon fakti shipping klasik, motè a bay 0 pou tout chan sa yo epi
    // balance_due == total_usd — donk anrejistreman an rete menm jan ak anvan.
    invoice_kind: comp.kind ?? "shipping",
    order_purchase: comp.orderPurchase ?? 0,
    order_service_fee: comp.orderServiceFee ?? 0,
    order_deposit: comp.orderDeposit ?? 0,
    balance_due: comp.balanceDue ?? comp.totalUsd
  }).select().single();
  if (error) throw error;

  const items = comp.lines.map((l) => ({
    invoice_id: inv.id,
    tracking_number: l.pkg.tracking_number,
    tracking_manual: l.pkg.tracking_manual ?? "",
    weight: l.weight,
    content: invoiceLineContent(l),
    // Colis spécial « au poids + taxe » : les deux parts restent séparées.
    price: round2(l.amount - (l.surcharge || 0)),
    tax: round2(l.surcharge || 0),
    total: l.amount
  }));
  let { error: e2 } = await db.from("invoice_items").insert(items);
  // Les installations très anciennes n'avaient pas encore tracking_manual
  // sur les lignes de facture. Conserver la compatibilité sans perdre la
  // facture ni les colis: le numéro principal (Guía) reste toujours présent.
  if (e2 && schemaIsMissingColumn(e2, "tracking_manual")) {
    ({ error: e2 } = await db.from("invoice_items").insert(items.map(({ tracking_manual: _trackingManual, ...item }) => item)));
  }
  if (e2) {
    // ROLLBACK konpansatwa: pa kite yon fakti òfelen nan bazdone a
    await db.from("invoices").delete().eq("id", inv.id);
    throw new Error(`Impossible d’enregistrer les lignes de la facture : ${databaseReason(e2)}`);
  }

  // FACTURATION: statut + lyen fakti + dat tras (koli PA JANM efase).
  // `invoiced_at` se yon kolòn tras: sou yon ansyen baz ki poko resevwa
  // migration lan, n ap rekòmanse ekriti a san li pou faktirasyon pa bloke.
  const invoicedAt = new Date().toISOString();
  const applyInvoiceToPackage = async (line: typeof comp.lines[number]) => {
    const pricing = {
      status: "Facturé", invoice_id: inv.id,
      price_usd: round2(line.amount - (line.surcharge || 0)), tax_usd: round2(line.surcharge || 0),
      // Totaux dérivés automatiquement de price_* + tax_* dans Supabase.
      // Les inclure ici bloque toute la facture (colonnes générées).
      price_htg: round2((line.amount - (line.surcharge || 0)) * rate), tax_htg: round2((line.surcharge || 0) * rate)
    };
    let result = await db.from("packages").update({ ...pricing, invoiced_at: invoicedAt })
      .eq("id", line.pkg.id).select("id");
    if (result.error && schemaIsMissingColumn(result.error, "invoiced_at")) {
      result = await db.from("packages").update(pricing).eq("id", line.pkg.id).select("id");
    }
    return result;
  };
  const results = await Promise.all(comp.lines.map(applyInvoiceToPackage));
  const failed = results.find((result) => result.error || (result.data ?? []).length !== 1);
  if (failed) {
    // ROLLBACK: détache les colis qui ont déjà été modifiés, puis supprime les
    // lignes et la facture. Un essai suivant repart toujours d'un état propre.
    const clearInvoiceLink = async () => {
      let result = await db.from("packages").update({
        status: "Disponible", invoice_id: null, invoiced_at: null
      }).eq("invoice_id", inv.id);
      if (result.error && schemaIsMissingColumn(result.error, "invoiced_at")) {
        result = await db.from("packages").update({ status: "Disponible", invoice_id: null })
          .eq("invoice_id", inv.id);
      }
      return result;
    };
    await clearInvoiceLink();
    await db.from("invoice_items").delete().eq("invoice_id", inv.id);
    await db.from("invoices").delete().eq("id", inv.id);
    const reason = failed.error ? databaseReason(failed.error) : "Un colis a changé avant la validation.";
    throw new Error(`La facture n’a pas été finalisée : ${reason} Les colis restent disponibles.`);
  }

  return { inv, invoice_number, items };
}
