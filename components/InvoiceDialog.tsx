"use client";
import { createBonRemiseNumber } from "@/lib/bonremise";
import { useEffect, useState } from "react";
import type { RefacturationInitial } from "@/lib/refacturation";
import { AlertTriangle, X } from "@/components/icons";
import { cancelInvoice, createBonRemiseRecord, createInvoiceFromComputation, getActivePickupAgencies, getCentralAccountCode, getOrderFeeTiers, getSmallParcelConfig, getSpecialArticles, getUsdRate, getVilles, notifyEmail, saveInvoicePdfPath } from "@/lib/db";
import { pickupLabel, pickupLocationForCity } from "@/lib/pickup-location";
import AdminDeliverSheet from "@/components/AdminDeliverSheet";
import { useRole } from "@/lib/authx";
import { computeInvoice, invoiceLineContent, InvoiceComputation, verifyTotal } from "@/lib/invoice-engine";
import { FixedPriceMap, OrderFeeTier, SpecialArticle } from "@/lib/pricing";
import { Invoice, InvoiceItem, InvoiceKind, Ville } from "@/lib/types";
import { MapPin } from "@/components/icons";
import { generateUploadDownload } from "@/lib/pdf";
import { sendInvoicePdfWhatsApp } from "@/lib/whatsapp";
import { Client, Pkg } from "@/lib/types";
import { htg, usd } from "@/lib/utils";
import { specialPackageInfo, specialPriceOf } from "@/lib/special-package";
import { Package } from "@/components/icons";
import { ShoppingBag } from "@/components/icons";
import { BusyButton } from "@/components/Loader";

import { notify, useNoticeToast } from "@/lib/notify";
/**
 * FENÊTRE DE FACTURATION — CONFIGURATION UNIQUE (Standa Commercial)
 * ════════════════════════════════════════════════════════════════
 * Konpozan sa a se SÈL sous verite pou jenerasyon fakti nan tout aplikasyon an:
 * Packages, Fiche Client, ak nenpòt paj fiti. Menm workflow, menm moteur
 * (computeInvoice), menm validasyon (verifyTotal), menm PDF/WhatsApp.
 *
 * Workflow obligatwa (menm tout kote):
 *   1) Ouvri fenèt konfigirasyon
 *   2) Mande: Taxe fixe / Frais DGA / Discount / Mode de calcul
 *   3) Montre apèsi konplè
 *   4-5) Admin verifye epi konfime
 *   6) Jenere PDF
 *   7) Anrejistre fakti a
 *
 * TAXE FIKS (V13) — SE ADMIN KI METE TAKS YO:
 *   Okenn taks otomatik ni sijesyon dapre pwa: admin an koche « Taxe fixe »
 *   oswa mete taks la sou koli a.
 *
 * COMPTE CENTRAL BUSINESS (V15):
 *   Kliyan biznis ki poko gen pwòp kont yo pase sou yon kont santral
 *   (Paramètres → code du compte central, ex: MC-36191). Kont sa a PA mare
 *   ak yon sèl vil: lè w ap fakti, yon meni parèt pou w chwazi VIL la
 *   (Gonaïves, Port-de-Paix…) epi TARIF vil sa a aplike. Konsa menm kont lan
 *   sèvi pou nenpòt destinasyon, san blokaj.
 *
 * ARTICLES À PRIX FIXE (V14):
 *   Kèk koli pa fakti pa liv (telefòn, laptòp, kamera…). Pou chak koli,
 *   admin ka chwazi yon atik nan katalòg la (Paramètres) — montan an vin
 *   yon FÒFÈ epi pwa a pa antre nan kalkil la.
 *
 * KONT BUSINESS (V13):
 *   Pwa yo adisyone ANVAN, apre sa miltipliye yon sèl fwa pa Prix/LB Business.
 *   Chwa "mode de calcul" la pa aplike sou Business (li kache).
 *
 * SERVICE ORDER — ACHA POU KLIYAN (V15):
 *   Anlè fenèt la, admin chwazi kalite fakti a:
 *     • Shipping seulement  -> egzakteman konpòtman istorik la
 *     • Service Order       -> ANPLIS transpò a, fakti a gen pri acha kòmand
 *                              lan + yon frè sèvis otomatik (tablo tranch nan
 *                              Paramètres) mwens acompte kliyan an te bay.
 *   Frè sèvis la kalkile sou TOTAL pri acha a. Admin PA ka tape l alamen —
 *   se tablo a ki deside, konsa pa gen erè manyèl sou lajan.
 *   Total HTG a vin BALANCE HTG (sa kliyan an bay nan men w).
 *
 * Itilizasyon:
 *   <InvoiceDialog client={client} pkgs={selected} footer={footer}
 *     onClose={() => ...} onDone={(msg) => ...} />
 */
export default function InvoiceDialog({
  client, pkgs, footer, onClose, onDone, initial
}: {
  client: Client;
  pkgs: Pkg[];
  footer: string;
  /** « Modifier la facture » : montants de l'ancienne facture repris (modifiables). */
  initial?: RefacturationInitial;
  onClose: () => void;
  /** `cancelled` : la facture vient d'être annulée dans cette fenêtre (aucune facture créée). */
  onDone: (message: string, info?: { cancelled?: boolean }) => void;
}) {
  const [rate, setRate] = useState(0);
  const [smallCfg, setSmallCfg] = useState({ min: 0.1, max: 0.99, price: 3.7 });
  const [ready, setReady] = useState(false);

  const [useTaxe, setUseTaxe] = useState(() => (initial?.taxeFixe ?? 0) > 0);
  const [taxeVal, setTaxeVal] = useState(() => (initial?.taxeFixe ?? 0) > 0 ? String(initial!.taxeFixe) : "");
  const [useDga, setUseDga] = useState(() => (initial?.fraisDga ?? 0) > 0);
  const [fraisDga, setFraisDga] = useState(() => (initial?.fraisDga ?? 0) > 0 ? String(initial!.fraisDga) : "");
  const [useDisc, setUseDisc] = useState(() => (initial?.discount ?? 0) > 0);
  const [discount, setDiscount] = useState(() => (initial?.discount ?? 0) > 0 ? String(initial!.discount) : "");
  const [calcMode, setCalcMode] = useState<"addition" | "small_control">(() => initial?.calcMode ?? "addition");
  /** true depi admin an manyen kaz/montan taks la — nou sispann pwopoze. */
  /** Katalòg atik a pri fiks (Paramètres). */
  const [articles, setArticles] = useState<SpecialArticle[]>([]);
  /** Chwa admin an pa koli: { [pkg.id]: article.id }. Vid = fakti pa liv. */
  const [fixedSel, setFixedSel] = useState<Record<string, string>>({});
  /** Pri manyèl obligatwa pou chak colis spécial. */
  const [specialPrices, setSpecialPrices] = useState<Record<string, string>>({});
  /** Mòd tarif chak colis spécial: "manual" (pri fiks) oswa "weight" (pa liv + taks). */
  const [specialModes, setSpecialModes] = useState<Record<string, "manual" | "weight">>({});
  const [specialTaxes, setSpecialTaxes] = useState<Record<string, string>>({});
  // Taxe ajoutée sur n'importe quel colis (colonne « Taxe » de la facture).
  const [packageTaxInputs, setPackageTaxInputs] = useState<Record<string, string>>(() =>
    // Taxe déjà posée par l'administrateur sur le colis (dossier client) : reprise ici, modifiable.
    Object.fromEntries(pkgs.filter((p) => Number(p.tax_usd) > 0).map((p) => [p.id, String(p.tax_usd)])));
  const [showPackageTaxes, setShowPackageTaxes] = useState(() => pkgs.some((p) => Number(p.tax_usd) > 0));
  /** Kont santral: lis vil yo + vil ki chwazi pou fakti sa a. */
  const [centralCode, setCentralCode] = useState("");
  const [villes, setVilles] = useState<Ville[]>([]);
  /** Compte central : points de retrait actifs, pour le lieu de récupération de la ville choisie. */
  const [agencies, setAgencies] = useState<Array<{ nom: string; ordre?: number | null; adresse?: string | null }>>([]);
  const [villeId, setVilleId] = useState("");

  /** SERVICE ORDER: kalite fakti a + montan admin an antre. */
  const [kind, setKind] = useState<InvoiceKind>("shipping");
  const [orderPurchase, setOrderPurchase] = useState("");
  const [orderDeposit, setOrderDeposit] = useState("");
  /** Devise d'encodage des montants Service Order : gourdes par défaut, converti en USD au taux des Paramètres. */
  const [orderCur, setOrderCur] = useState<"HTG" | "USD">("HTG");
  const orderToUsd = (raw: string) => {
    const value = Number(String(raw).replace(",", "."));
    if (!Number.isFinite(value)) return NaN;
    if (orderCur === "USD") return value;
    return rate > 0 ? Math.round((value / rate) * 100) / 100 : NaN;
  };
  /** Tablo tranch frè sèvis la (Paramètres). */
  const [feeTiers, setFeeTiers] = useState<OrderFeeTier[]>([]);

  const [comp, setComp] = useState<InvoiceComputation | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /**
   * FACTURE CRÉÉE, PAS ENCORE IMPRIMÉE (V20).
   * ══════════════════════════════════════════
   * Entre "Confirmer la facture" et "Imprimer / Télécharger", la facture
   * existe déjà en base (packages → "Facturé") mais aucun PDF n'a encore
   * été généré — c'est la fenêtre où agence/admin peuvent encore l'annuler
   * proprement, avant que le PDF ne soit envoyé au client.
   * Tant que `pending` est non-null, on affiche l'écran de confirmation
   * au lieu du formulaire — les champs ci-dessus ne s'appliquent plus.
   */
  const [pending, setPending] = useState<{ inv: Invoice; items: InvoiceItem[] } | null>(null);
  /**
   * ÉTAPE 3 : après l'envoi du PDF, « Les colis sont-ils remis maintenant ? ».
   * Oui : fenêtre de remise (AdminDeliverSheet) — argent reçu enregistré, colis
   * « Livré », le reste devient le solde du client. Non : ils restent « Facturé ».
   */
  const [askDelivery, setAskDelivery] = useState<{ inv: Invoice; message: string } | null>(null);
  const [payOpen, setPayOpen] = useState(false);
  const { role } = useRole();
  const isAdmin = role === "admin";
  useNoticeToast(err, setErr, { tone: "error", title: "Facture non enregistrée" });

  // Chaje to + konfigirasyon ti koli (Paramètres)
  useEffect(() => {
    (async () => {
      const [r, cfg, arts, cc, tiers] = await Promise.all([
        getUsdRate(), getSmallParcelConfig(), getSpecialArticles(), getCentralAccountCode(),
        getOrderFeeTiers()
      ]);
      setRate(r); setSmallCfg(cfg); setArticles(arts); setCentralCode(cc.toUpperCase());
      setFeeTiers(tiers);
      // Kont santral -> chaje vil yo pou admin ka chwazi destinasyon an
      if (cc && String(client.customer_code ?? "").trim().toUpperCase() === cc.toUpperCase()) {
        try {
          const [allVilles, activeAgencies] = await Promise.all([getVilles(), getActivePickupAgencies().catch(() => { notify.warning("Points de retrait non chargés : la facture affichera seulement la ville."); return []; })]);
          const vs = allVilles.filter((v) => v.active);
          setVilles(vs); setAgencies(activeAgencies);
          // Aucune ville d'office : l'administrateur doit la choisir lui-même
          // (sauf « Modifier la facture » : la ville de l'ancienne facture est reprise).
          const previous = initial?.villeName ? vs.find((v) => v.name.trim().toLowerCase() === initial.villeName.trim().toLowerCase()) : undefined;
          setVilleId(previous?.id ?? "");
        } catch { /* pa bloke fakti a */ }
      }
      setReady(true);
    })();
  }, []);

  /** true si fakti sa a se pou KONT SANTRAL la. */
  const isCentral = !!centralCode &&
    String(client.customer_code ?? "").trim().toUpperCase() === centralCode;

  /**
   * KLIYAN EFEKTIF pou motè a. Pou kont santral, nou ranplase `ville` a pa
   * vil destinasyon admin an chwazi — konsa tarif la se tarif vil sa a.
   * Nou PA touche kliyan an nan bazdone a: se yon ranplasman kalkil sèlman.
   */
  const villeChoisie = villes.find((v) => v.id === villeId) ?? null;
  /** Compte central : nom du client final, imprimé sur la facture. */
  const [endClientName, setEndClientName] = useState(() => initial?.endClientName ?? "");
  /** Compte central : informations manquantes (la facture reste bloquée). */
  const centralMissing = isCentral
    ? [!villeChoisie ? "la ville" : "", endClientName.trim().length < 2 ? "le nom du client" : ""].filter(Boolean)
    : [];
  const effClient = isCentral && villeChoisie ? { ...client, ville: villeChoisie } : client;

  const specialPackages = pkgs.map((pkg) => ({ pkg, info: specialPackageInfo(pkg) }))
    .filter(({ info }) => info.isSpecial);
  // Prix déjà fixé par l'administrateur (fiche client) : repris d'office, modifiable ici.
  useEffect(() => {
    const preset: Record<string, string> = {};
    for (const pkg of pkgs) {
      const price = specialPriceOf(pkg);
      if (price !== null && specialPackageInfo(pkg).isSpecial) preset[pkg.id] = price.toFixed(2);
    }
    if (Object.keys(preset).length) setSpecialPrices((previous) => ({ ...preset, ...previous }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pkgs]);
  const specialPackageIds = new Set(specialPackages.map(({ pkg }) => pkg.id));
  const specialPriceValue = (pkgId: string) => Number(String(specialPrices[pkgId] ?? "").replace(",", "."));
  const specialModeOf = (pkgId: string) => specialModes[pkgId] ?? "manual";
  const specialTaxValue = (pkgId: string) => {
    const raw = String(specialTaxes[pkgId] ?? "").trim().replace(",", ".");
    return raw === "" ? NaN : Number(raw);
  };
  const specialWithoutPrice = specialPackages.filter(({ pkg }) => {
    if (specialModeOf(pkg.id) === "weight") {
      const tax = specialTaxValue(pkg.id);
      return !Number.isFinite(tax) || tax < 0;
    }
    const amount = specialPriceValue(pkg.id);
    return !Number.isFinite(amount) || amount <= 0;
  });
  /** Taks colis spécial « au poids + taxe » pou motè a. */
  const specialSurcharges: Record<string, number> = {};
  for (const { pkg } of specialPackages) {
    if (specialModeOf(pkg.id) === "weight") specialSurcharges[pkg.id] = Number.isFinite(specialTaxValue(pkg.id)) ? specialTaxValue(pkg.id) : -1;
  }

  /** Kat fòfè a: { [pkg.id]: { label, price } } — sèlman koli ki gen yon atik. */
  const fixedPrices: FixedPriceMap = {};
  for (const [pkgId, artId] of Object.entries(fixedSel)) {
    if (specialPackageIds.has(pkgId)) continue;
    const a = articles.find((x) => x.id === artId);
    if (a) fixedPrices[pkgId] = { label: a.label, price: a.price };
  }
  // Yon colis spécial toujou pran pri manyèl la: pwa ni katalòg default pa
  // janm antre nan kalkil li. Yon pri vid vin 0 pou moteur a bloke fakti a.
  for (const { pkg, info } of specialPackages) {
    if (specialModeOf(pkg.id) === "weight") continue;
    fixedPrices[pkg.id] = {
      label: `Colis spécial${info.reason ? ` · ${info.reason}` : ""}`,
      price: specialPriceValue(pkg.id)
    };
  }
  const packageTaxes: Record<string, number> = {};
  for (const [pkgId, raw] of Object.entries(packageTaxInputs)) {
    const clean = String(raw ?? "").trim().replace(",", ".");
    if (clean === "") continue;
    packageTaxes[pkgId] = Number.isFinite(Number(clean)) ? Number(clean) : -1;
  }
  const packageTaxKey = JSON.stringify(packageTaxes);
  const fixedKey = JSON.stringify(fixedSel);
  const specialPriceKey = JSON.stringify([specialPrices, specialModes, specialTaxes]);

  // Rekalkile ak MOTEUR FINANCIER chak fwa yon opsyon chanje
  useEffect(() => {
    if (!ready || !pkgs.length) { setComp(null); return; }
    setComp(computeInvoice({
      client: effClient, pkgs, rate, smallCfg, mode: calcMode, fixedPrices, specialSurcharges, packageTaxes,
      taxeFixe: useTaxe ? Number(taxeVal) || 0 : 0,
      fraisDga: useDga ? Number(fraisDga) || 0 : 0,
      discount: useDisc ? Number(discount) || 0 : 0,
      // Service Order — sou "shipping" motè a inyore twa chan sa yo nèt.
      kind,
      orderPurchase: kind === "service_order" ? orderToUsd(orderPurchase) : undefined,
      orderDeposit: kind === "service_order" ? (orderToUsd(orderDeposit) || 0) : 0,
      orderFeeTiers: feeTiers
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, rate, calcMode, useTaxe, taxeVal, useDga, fraisDga, useDisc, discount, fixedKey, specialPriceKey, packageTaxKey, articles, villeId, centralCode,
      kind, orderPurchase, orderDeposit, orderCur, feeTiers]);

  /** ÉTAPE 1 — crée la facture (packages → "Facturé"). Pas encore de PDF. */
  const creerFacture = async () => {
    if (!comp) return;
    if (specialWithoutPrice.length) {
      setErr(`Prix ou taxe requis pour ${specialWithoutPrice.length} colis spécial${specialWithoutPrice.length > 1 ? "aux" : ""}.`);
      return;
    }
    if (!comp.ok) { setErr(comp.errors.join(" ")); return; }
    if (!verifyTotal(comp)) { setErr("Erreur de calcul détectée. Facture bloquée."); return; }
    setBusy(true); setErr(null);
    try {
      if (isCentral && !villeChoisie) {
        setErr("Compte central : choisissez la ville de destination avant de créer la facture.");
        return;
      }
      if (isCentral && endClientName.trim().length < 2) {
        setErr("Compte central : écrivez le nom du client avant de créer la facture.");
        return;
      }
      // Compte central : la facture porte le nom du client final et le point de retrait
      // de la ville choisie (pas celui du compte central). Le compte lui-même ne change pas.
      const billed = isCentral && villeChoisie ? {
        ...client,
        fullname: endClientName.trim().slice(0, 80),
        pickup_location: (() => { const agency = pickupLocationForCity(villeChoisie.name, agencies); return agency ? pickupLabel(agency) : villeChoisie.name; })()
      } : client;
      const inv = await createInvoiceFromComputation(billed, comp, rate, calcMode);
      const items = comp.lines.map((l) => ({
        invoice_id: inv.id, tracking_number: l.pkg.tracking_number,
        tracking_manual: l.pkg.tracking_manual ?? "",
        weight: l.weight, content: invoiceLineContent(l), price: Math.round((l.amount - l.surcharge) * 100) / 100, tax: l.surcharge, total: l.amount,
        is_small: l.isSmall, per_lb: l.perLb, fixed_label: l.isFixed ? l.fixedLabel : ""
      }));
      setPending({ inv, items });
    } catch (e: unknown) {
      setErr((e as Error)?.message ?? "Erreur");
    } finally { setBusy(false); }
  };

  /**
   * ÉTAPE 2 — imprime/télécharge le PDF et l'envoie au client.
   * Une facture n'est PAS une remise : le client demande le prix du shipping,
   * pas forcément ses colis. Les colis restent « Facturé » ; ils passent
   * « Livré » seulement quand quelqu'un les remet (agent de retrait, ou
   * changement de statut manuel par l'administration).
   */
  const imprimer = async () => {
    if (!pending) return;
    setBusy(true); setErr(null);
    try {
      const { inv, items } = pending;
      const pdf = await generateUploadDownload(inv, items, footer, { download: true });
      if (pdf.path) { await saveInvoicePdfPath(inv.id, pdf.path); inv.pdf_path = pdf.path; inv.has_pdf = true; }
      // COMPTE CENTRAL : pas de Bon automatique par Conduce. C'est ici, une
      // fois le PDF généré, que ses colis rejoignent un Bon de la VILLE de la
      // facture — l'agence de retrait de cette ville voit alors la facture.
      // Canal à part : un échec ne doit jamais annuler la facture.
      let centralInfo = "";
      if (isCentral && villeChoisie) {
        try {
          const sansBon = pkgs.filter((p) => !p.bon_remise_id);
          // Colis déjà dans un bon (facture modifiée, ou bon fait avant) : il peut être pour une autre ville.
          const dejaBon = pkgs.length - sansBon.length;
          const conduceIds = Array.from(new Set(sansBon.map((p) => String(p.conduce_id ?? "").trim()).filter(Boolean)));
          if (sansBon.length && conduceIds.length) {
            const bon = await createBonRemiseRecord({
              bonNumber: createBonRemiseNumber(), packageIds: sansBon.map((p) => p.id), conduceIds,
              packageCount: sansBon.length, destination: villeChoisie.name, who: "Facture du compte central"
            });
            centralInfo = ` Bon ${bon.bon_number} créé pour l'agence de ${villeChoisie.name}.`;
            if (dejaBon) centralInfo += ` ${dejaBon} colis déjà dans un bon de remise : vérifiez qu'il est pour ${villeChoisie.name}.`;
          } else if (sansBon.length) {
            centralInfo = ` Colis sans Conduce : créez le Bon de remise de ${villeChoisie.name} à la main.`;
          } else if (dejaBon) {
            centralInfo = ` Colis déjà dans un bon de remise : vérifiez qu'il est pour ${villeChoisie.name}.`;
          }
        } catch (e: unknown) {
          centralInfo = ` Bon de remise non créé pour ${villeChoisie.name} : ${(e as Error)?.message ?? "erreur"}`;
        }
      }
      const how = await sendInvoicePdfWhatsApp(inv, pdf.blob, pdf.filename);
      // Notification push — kanal apa, pa dwe janm bloke oswa anile fakti a
      // si l echwe (kliyan an deja gen PDF la sou WhatsApp kanmenm).
      notifyEmail({
        type: "facture",
        client: {
          name: [client.fullname, client.surname].filter(Boolean).join(" ") || client.customer_code,
          code: client.customer_code, email: client.email ?? undefined
        },
        packages: items.map((it) => ({ tracking_number: it.tracking_number, tracking_manual: it.tracking_manual }))
      }).catch(() => undefined);
      setPending(null);
      setAskDelivery({
        inv,
        message: `Facture ${inv.invoice_number} créée · ${items.length} colis → Facturé, taux ${rate.toFixed(2)}. ` +
          (how === "file" ? "PDF pataje sou WhatsApp."
            : how === "manual" ? "WhatsApp ouvri · telechaje PDF la epi atache li." : "Fakti a nan Invoices.") + centralInfo,
      });
    } catch (e: unknown) {
      setErr((e as Error)?.message ?? "Erreur");
    } finally { setBusy(false); }
  };

  /** Non : les colis restent « Facturé » jusqu'au paiement. */
  const keepFactured = () => {
    if (!askDelivery) return;
    onDone(askDelivery.message + " Colis gardés en « Facturé » jusqu'au paiement.");
    onClose();
  };

  /** Annule une facture PAS ENCORE imprimée — colis remis "Disponible". */
  const annulerFacture = async () => {
    if (!pending) return;
    if (!confirm(`Annuler la facture ${pending.inv.invoice_number} ?\n\nLes colis redeviendront « Disponible » et pourront être refacturés.`)) return;
    setBusy(true); setErr(null);
    try {
      const r = await cancelInvoice(pending.inv.id);
      if (!r.ok) { setErr(r.reason ?? "Annulation impossible."); return; }
      onDone(`Facture ${pending.inv.invoice_number} annulée · ${r.restored} colis remis en « Disponible ».`, { cancelled: true });
      onClose();
    } catch (e: unknown) {
      setErr((e as Error)?.message ?? "Erreur");
    } finally { setBusy(false); }
  };

  /** Ferme la fenêtre — demande confirmation si une facture est en attente d'impression. */
  const requestClose = () => {
    if (busy || payOpen) return;
    if (askDelivery) { keepFactured(); return; }
    if (pending && !confirm(
      `Fermer sans imprimer ?\n\nLa facture ${pending.inv.invoice_number} reste enregistrée ` +
      `dans Factures sans PDF. ` +
      `Vous pourrez l'imprimer ou l'annuler plus tard depuis Factures.`
    )) return;
    onClose();
  };

  const clientName = [client.fullname, client.surname].filter(Boolean).join(" ") || client.customer_code;
  const totalWeight = comp?.totalWeight ?? 0;

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-start justify-center overflow-y-auto p-2 sm:items-center sm:p-4"
      onClick={requestClose}>
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg px-6 pb-6 max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-h-[92dvh]"
        onClick={(e) => e.stopPropagation()}>
        {/* En-tête fixe : les boutons d'action restent visibles même quand l'écran est zoomé. */}
        <div className="sticky top-0 z-10 -mx-6 mb-4 border-b border-line bg-white px-6 pb-3 pt-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-lg font-extrabold text-navy">{askDelivery ? "Remise des colis" : pending ? "Facture créée · Livraison" : "Générer la facture · options"}</h2>
            <button className="text-slate-400 hover:text-slate-600" onClick={requestClose} disabled={busy} aria-label="Fermer"><X size={18} /></button>
          </div>
          {!askDelivery && <div className="mt-3 flex gap-2">
            {pending ? (
              <button className="btn flex-1" onClick={imprimer} disabled={busy}>
                {busy ? "..." : "Imprimer / Télécharger"}
              </button>
            ) : (
              <button className="btn flex-1" onClick={creerFacture} disabled={busy || !comp || !comp.ok || centralMissing.length > 0}
                title={centralMissing.length ? `À compléter : ${centralMissing.join(" et ")}` : undefined}>
                {busy ? "Création..." : "Confirmer la facture"}
              </button>
            )}
            <button
              className={pending ? "btn border border-red-200 text-red-600 hover:bg-red-50" : "btn btn-ghost border border-line"}
              onClick={pending ? annulerFacture : requestClose} disabled={busy}>
              {pending ? "Annuler cette facture" : "Annuler"}
            </button>
          </div>}
        </div>
        <p className="text-sm text-slate-600 mb-3">
          <b className="text-navy">{client.customer_code}</b> · {clientName} · {pkgs.length} colis
        </p>

        {askDelivery && (
          <div className="space-y-4">
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-900">
              <p><b>Facture {askDelivery.inv.invoice_number} envoyée</b> · {pkgs.length} colis, {usd(askDelivery.inv.total_usd)}.</p>
            </div>
            <div className="rounded-xl border border-line p-4">
              <p className="text-[15px] font-bold text-navy">Les colis sont-ils remis au client maintenant ?</p>
              <p className="mt-1 text-[12.5px] leading-relaxed text-slate-600">
                <b>Oui</b> : le client repart avec ses colis. L&apos;argent reçu est enregistré ; le reste devient son solde.<br />
                <b>Non</b> : les colis restent « Facturé » tant que le client n&apos;a pas payé.
              </p>
              {!isAdmin && <p className="mt-2 text-[12px] text-amber-700">Seul l&apos;administrateur peut enregistrer le paiement. Les colis restent « Facturé ».</p>}
              <div className="mt-4 flex flex-wrap gap-2">
                <button type="button" className="btn flex-1" disabled={!isAdmin} onClick={() => setPayOpen(true)}>Oui, remettre les colis</button>
                <button type="button" className="btn btn-ghost flex-1 border border-line" onClick={keepFactured}>Non, garder en Facturé</button>
              </div>
            </div>
            {payOpen && (
              <AdminDeliverSheet customerCode={client.customer_code} customerName={clientName} showModes={false}
                title="Remise des colis" cancelLabel="Pas maintenant"
                note={<>Facture <b>{askDelivery.inv.invoice_number}</b> envoyée. Ce qui n&apos;est pas payé maintenant devient le solde du client.</>}
                pkgs={pkgs.map((p) => ({ ...p, invoice_id: askDelivery.inv.id, status: "Facturé" }))}
                onClose={() => setPayOpen(false)}
                onDone={(result) => {
                  onDone(`${askDelivery.message} ${result.delivered} colis → Livré` +
                    (result.balance_usd > 0.01 ? ` · solde du client ${result.balance_usd.toFixed(2)} USD.` : " · facture payée."));
                  onClose();
                }} />
            )}
          </div>
        )}

        {pending && (
          <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-900">
            <p><b>Facture {pending.inv.invoice_number} créée</b> · {pending.items.length} colis, {usd(pending.inv.total_usd)}.</p>
            <p className="mt-1 text-[12px] leading-relaxed text-emerald-800">
              Imprimez ou téléchargez la facture pour l&apos;envoyer au client. Les colis restent
              <b> Facturé</b> : ils passeront « Livré » seulement quand ils seront remis.
              Vous pouvez encore annuler cette facture tant que le PDF n&apos;est pas généré.
            </p>
          </div>
        )}

        {!pending && !askDelivery && (<>
        {/* TYPE DE FACTURE — Shipping seulement ou Service Order */}
        <div className="border border-line rounded-lg p-3 mb-3">
          <p className="text-xs font-bold text-navy uppercase mb-2 flex items-center gap-1.5">
            <ShoppingBag size={13} /> Type de facture
          </p>
          <label className="flex items-start gap-2 text-sm py-1 cursor-pointer">
            <input type="radio" name="ikind" className="mt-1" checked={kind === "shipping"}
              onChange={() => setKind("shipping")} />
            <span><b>Expédition seulement</b> · transport des colis</span>
          </label>
          <label className="flex items-start gap-2 text-sm py-1 cursor-pointer">
            <input type="radio" name="ikind" className="mt-1" checked={kind === "service_order"}
              onChange={() => setKind("service_order")} />
            <span><b>Service Order</b> · commande achetée par STANDA + frais de service,
              <span className="text-slate-500"> en plus du transport</span></span>
          </label>

          {kind === "service_order" && (
            <div className="mt-2 border-t border-line pt-2.5 space-y-2">
              <div className="flex items-center gap-2 text-sm">
                <span className="flex-1 font-semibold text-navy">Devise d'encodage</span>
                <div className="flex gap-1">{(["HTG", "USD"] as const).map((cur) => (
                  <button key={cur} type="button" aria-pressed={orderCur === cur} onClick={() => setOrderCur(cur)}
                    className={`rounded-lg px-3 py-1 text-xs font-bold ${orderCur === cur ? "bg-navy text-white" : "bg-slate-100 text-slate-700"}`}>
                    {cur === "HTG" ? "Gourdes" : "Dollars"}
                  </button>
                ))}</div>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <span className="flex-1">Prix d&apos;achat de la commande
                  <span className="block text-[10px] text-slate-400 leading-tight">
                    Total de toutes les commandes de cette facture · {orderCur === "HTG" ? "HTG" : "USD"}
                  </span>
                </span>
                <input type="number" step="0.01" min="0" placeholder="0.00" autoFocus
                  className="input !w-32 !py-1 text-right shrink-0" value={orderPurchase}
                  onChange={(e) => setOrderPurchase(e.target.value)} />
              </label>
              <label className="flex items-center gap-2 text-sm">
                <span className="flex-1">Acompte déjà versé
                  <span className="block text-[10px] text-slate-400 leading-tight">
                    Laisser vide si le client n&apos;a rien payé
                  </span>
                </span>
                <input type="number" step="0.01" min="0" placeholder="0.00"
                  className="input !w-32 !py-1 text-right shrink-0" value={orderDeposit}
                  onChange={(e) => setOrderDeposit(e.target.value)} />
              </label>
              {orderCur === "HTG" && (
                <p className="text-[11px] text-slate-500 bg-mist rounded-lg px-2.5 py-1.5">
                  Taux : 1 USD = <b>{rate.toFixed(2)} HTG</b>
                  {comp?.ok && comp.orderPurchase > 0 && <> · achat = <b className="font-mono">{usd(comp.orderPurchase)}</b></>}
                  {comp?.ok && comp.orderDeposit > 0 && <> · acompte = <b className="font-mono">{usd(comp.orderDeposit)}</b></>}
                </p>
              )}
              {comp?.ok && comp.orderServiceFee > 0 ? (
                <p className="text-[11px] text-brand-dark bg-brand/5 border border-brand/30 rounded-lg px-2.5 py-1.5">
                  Frais de service calculé automatiquement :{" "}
                  <b className="font-mono">{usd(comp.orderServiceFee)}</b>
                  {comp.orderFeeLabel && <> · tranche <b>{comp.orderFeeLabel}</b></>}
                </p>
              ) : (
                <p className="text-[11px] text-slate-500 bg-mist rounded-lg px-2.5 py-1.5">
                  Les frais de service sont calculés automatiquement d&apos;après le tableau
                  des tranches. Ils ne se saisissent pas à la main.
                </p>
              )}
            </div>
          )}
        </div>

        {/* COMPTE CENTRAL — chwazi vil destinasyon an (tarif flexib) */}
        {isCentral && (
          <div className="border border-brand/40 bg-brand/5 rounded-lg p-3 mb-3">
            <p className="text-xs font-bold text-brand-dark uppercase mb-1 flex items-center gap-1.5">
              <MapPin size={13} /> Compte central, {client.customer_code}
            </p>
            <label className="mb-3 block">
              <span className="text-[11px] font-semibold text-slate-700">Nom du client *</span>
              <input className="input mt-1 !py-1.5 !text-sm" value={endClientName} onChange={(e) => setEndClientName(e.target.value)}
                placeholder="Nom et prénom du client" maxLength={80} />
              <span className="mt-0.5 block text-[11px] text-slate-500">Ce nom apparaît sur la facture et chez l&apos;agence, suivi de « (Compte central) ».</span>
            </label>
            <p className="text-[11px] text-slate-600 mb-2 leading-relaxed">
              Ce compte n&apos;est lié à aucune ville. Choisissez la <b>ville de destination</b> :
              c&apos;est son tarif qui sera appliqué à cette facture.
            </p>
            <select className="input !py-1.5 !text-sm w-full" value={villeId}
              onChange={(e) => setVilleId(e.target.value)}>
              <option value="">{villes.length ? "Choisissez la ville de destination *" : "Aucune ville active"}</option>
              {villes.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name} · {usd(client.account_type === "Business" ? v.price_business : v.price_personal)}/lb
                </option>
              ))}
            </select>
          </div>
        )}

        {/* KONT VIP — pri pa liv pwòp kliyan an */}
        {client.account_type === "VIP" && (
          <div className="border border-amber-300 bg-amber-50 rounded-lg p-3 mb-3">
            <p className="text-xs font-bold text-amber-900 uppercase mb-1">Compte VIP · {client.vip_price_per_lb ? `${usd(Number(client.vip_price_per_lb))}/lb` : "prix non défini"}</p>
            <p className="text-[12px] text-amber-900 leading-relaxed">
              Tous les poids sont additionnés puis multipliés par le prix VIP de ce client. Pas de tarif petits colis.
            </p>
          </div>
        )}

        {/* KONT BUSINESS — pwa yo adisyone ANVAN, yon sèl miltiplikasyon */}
        {client.account_type === "Business" && (
          <div className="border border-navy/20 bg-blue-50 rounded-lg p-3 mb-3">
            <p className="text-xs font-bold text-navy uppercase mb-1">Compte Business</p>
            <p className="text-[12px] text-slate-600 leading-relaxed">
              Tous les poids sont <b>additionnés d&apos;abord</b>, puis multipliés une seule fois
              par le Prix/LB Business. Le tarif « petits colis » ne s&apos;applique pas.
            </p>
          </div>
        )}

        {/* MODE DE CALCUL — lòt kont yo sèlman */}
        {client.account_type !== "Business" && client.account_type !== "VIP" && (
        <div className="border border-line rounded-lg p-3 mb-3">
          <p className="text-xs font-bold text-navy uppercase mb-2">Mode de calcul des colis</p>
          <label className="flex items-start gap-2 text-sm py-1 cursor-pointer">
            <input type="radio" name="im" className="mt-1" checked={calcMode === "addition"}
              onChange={() => setCalcMode("addition")} />
            <span><b>Additionner tous les poids</b> · chaque colis = poids × Prix/LB</span>
          </label>
          <label className="flex items-start gap-2 text-sm py-1 cursor-pointer">
            <input type="radio" name="im" className="mt-1" checked={calcMode === "small_control"}
              onChange={() => setCalcMode("small_control")} />
            <span><b>Contrôle des petits colis</b> · {smallCfg.min} à {smallCfg.max} lb = tarif fixe {usd(smallCfg.price)} ; les autres = poids × Prix/LB</span>
          </label>
        </div>
        )}

        {/* COLIS SPÉCIAUX — prix manuel obligatoire, jamais au poids */}
        {specialPackages.length > 0 && (
          <section className="mb-3 rounded-lg border border-amber-300 bg-amber-50 p-3">
            <p className="flex items-center gap-1.5 text-xs font-bold uppercase text-amber-900">
              <AlertTriangle size={14} /> {specialPackages.length} colis spécial{specialPackages.length > 1 ? "aux" : ""} à tarifer
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-amber-900">
              Pour chaque colis : un <b>prix fixe</b>, ou le <b>prix au poids + une taxe</b> (les deux montants restent séparés sur la facture).
            </p>
            <div className="mt-3 divide-y divide-amber-200">
              {specialPackages.map(({ pkg, info }) => {
                const mode = specialModeOf(pkg.id);
                const line = comp?.lines.find((l) => l.pkg.id === pkg.id);
                const weightPart = line ? Math.round((line.amount - line.surcharge) * 100) / 100 : 0;
                return (
                <div key={pkg.id} className="py-2.5 text-sm">
                  <span className="block truncate font-mono text-[12px] font-bold text-amber-950">* {pkg.tracking_number} · {Number(pkg.weight || 0).toFixed(2)} lb</span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-amber-800">{info.reason || "Colis spécial"}</span>
                  <div className="mt-2 grid grid-cols-2 gap-1.5">
                    {([["manual", "Prix fixe"], ["weight", "Au poids + taxe"]] as const).map(([value, label]) => (
                      <button key={value} type="button" aria-pressed={mode === value}
                        onClick={() => setSpecialModes((previous) => ({ ...previous, [pkg.id]: value }))}
                        className={`min-h-9 rounded-lg border-2 px-2 text-xs font-bold ${mode === value ? "border-amber-700 bg-amber-700 text-white" : "border-amber-300 bg-white text-amber-900"}`}>{label}</button>
                    ))}
                  </div>
                  {mode === "manual" ? (
                    <label className="mt-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-amber-900">Prix du colis (USD)</span>
                      <input type="number" inputMode="decimal" step="0.01" min="0.01" required
                        aria-label={`Prix manuel pour ${pkg.tracking_number}`}
                        placeholder="0.00" className="input !w-28 !py-1 text-right font-bold"
                        value={specialPrices[pkg.id] ?? ""}
                        onChange={(event) => setSpecialPrices((previous) => ({ ...previous, [pkg.id]: event.target.value }))} />
                    </label>
                  ) : (
                    <>
                      <label className="mt-2 flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-amber-900">Taxe en plus (USD)</span>
                        <input type="number" inputMode="decimal" step="0.01" min="0" required
                          aria-label={`Taxe pour ${pkg.tracking_number}`}
                          placeholder="0.00" className="input !w-28 !py-1 text-right font-bold"
                          value={specialTaxes[pkg.id] ?? ""}
                          onChange={(event) => setSpecialTaxes((previous) => ({ ...previous, [pkg.id]: event.target.value }))} />
                      </label>
                      {line && <p className="mt-1.5 text-right text-xs text-amber-950">
                        Au poids {usd(weightPart)} + taxe {usd(line.surcharge)} = <b>{usd(line.amount)}</b>
                      </p>}
                    </>
                  )}
                </div>
                );
              })}
            </div>
            {specialWithoutPrice.length > 0 && <p className="mt-2 text-[11px] font-bold text-red-700">Encodez le prix fixe ou la taxe de chaque colis spécial.</p>}
          </section>
        )}

        {/* ARTICLES À PRIX FIXE — koli ki pa fakti pa liv */}
        {articles.length > 0 && pkgs.some((pkg) => !specialPackageIds.has(pkg.id)) && (
          <div className="border border-line rounded-lg p-3 mb-3">
            <p className="text-xs font-bold text-navy uppercase mb-1 flex items-center gap-1.5">
              <Package size={13} /> Articles à prix fixe
            </p>
            <p className="text-[11px] text-slate-500 mb-2 leading-relaxed">
              Téléphone, laptop, caméra… Choisissez l&apos;article : le poids ne sera pas facturé,
              c&apos;est le forfait qui s&apos;applique.
            </p>
            <div className="max-h-44 overflow-y-auto divide-y divide-line">
              {pkgs.filter((pkg) => !specialPackageIds.has(pkg.id)).map((p) => (
                <div key={p.id} className="flex items-center gap-2 py-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="font-mono text-[11px] font-semibold text-ink truncate">{p.tracking_number}</p>
                    <p className="text-[10px] text-slate-400 truncate">
                      {p.content || "·"} · {Number(p.weight) > 0 ? `${Number(p.weight).toFixed(2)} lb` : "·"}
                    </p>
                  </div>
                  <select
                    className="input !w-44 !py-1 !text-[11px] shrink-0"
                    value={fixedSel[p.id] ?? ""}
                    onChange={(e) => setFixedSel((prev) => {
                      const n = { ...prev };
                      if (e.target.value) n[p.id] = e.target.value; else delete n[p.id];
                      return n;
                    })}>
                    <option value="">Au poids</option>
                    {articles.map((a) => (
                      <option key={a.id} value={a.id}>{a.label} · {usd(a.price)}</option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAXE PAR COLIS — s'ajoute au prix shipping, colonne « Taxe » de la facture */}
        {pkgs.length > 0 && (
          <div className="border border-line rounded-lg p-3 mb-3">
            <button type="button" onClick={() => setShowPackageTaxes((open) => !open)} className="flex w-full items-center justify-between gap-2 text-left">
              <span className="text-xs font-bold text-navy uppercase">Taxe sur un colis</span>
              <span className="text-[11px] font-semibold text-navy">{Object.keys(packageTaxes).length ? `${Object.keys(packageTaxes).length} colis taxé${Object.keys(packageTaxes).length > 1 ? "s" : ""}` : showPackageTaxes ? "Fermer" : "Ajouter"}</span>
            </button>
            {showPackageTaxes && <>
              <div className="mt-2 max-h-52 overflow-y-auto divide-y divide-line">
                {pkgs.map((p) => (
                  <label key={p.id} className="flex items-center gap-2 py-1.5">
                    <span className="min-w-0 flex-1">
                      <span className="block font-mono text-[11px] font-semibold text-ink truncate">{p.tracking_number}</span>
                      <span className="block text-[10px] text-slate-400 truncate">{p.content || "·"} · {Number(p.weight) > 0 ? `${Number(p.weight).toFixed(2)} lb` : "·"}</span>
                    </span>
                    <input type="number" inputMode="decimal" step="0.01" min="0" placeholder="0.00"
                      aria-label={`Taxe pour ${p.tracking_number}`}
                      className="input !w-24 !py-1 text-right text-[12px] font-bold shrink-0"
                      value={packageTaxInputs[p.id] ?? ""}
                      onChange={(event) => setPackageTaxInputs((previous) => ({ ...previous, [p.id]: event.target.value }))} />
                  </label>
                ))}
              </div>
            </>}
          </div>
        )}

        {/* ÉTAPES: Taxe / DGA / Discount */}
        <div className="space-y-2 mb-2">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={useTaxe}
              onChange={(e) => setUseTaxe(e.target.checked)} />
            <b>Taxe fixe</b>
            {useTaxe && <input type="number" step="0.01" min="0" placeholder="0.00"
              className="input !w-28 !py-1 text-right ml-auto" value={taxeVal}
              onChange={(e) => setTaxeVal(e.target.value)} />}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={useDga} onChange={(e) => setUseDga(e.target.checked)} />
            <b>Frais DGA</b>
            {useDga && <input type="number" step="0.01" min="0" placeholder="0.00"
              className="input !w-28 !py-1 text-right ml-auto" value={fraisDga} onChange={(e) => setFraisDga(e.target.value)} />}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={useDisc} onChange={(e) => setUseDisc(e.target.checked)} />
            <b>Réduction</b>
            {useDisc && <input type="number" step="0.01" min="0" placeholder="0.00"
              className="input !w-28 !py-1 text-right ml-auto" value={discount} onChange={(e) => setDiscount(e.target.value)} />}
          </label>
        </div>

        {/* PRIX/LB — lecture seule (Paramètres) */}
        <div className="flex items-center justify-between bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 mb-2">
          <span className="text-xs text-slate-600">Prix/LB utilisé</span>
          <b className="text-navy font-mono">{comp && comp.ok ? usd(comp.perLb) : "·"}
            {comp && comp.ok && <span className="text-slate-400 font-normal"> / {comp.ville}</span>}</b>
        </div>

        {/* ERÈ validasyon — bloke */}
        {comp && !comp.ok && (
          <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2 mb-2 space-y-1">
            <p className="text-xs font-bold text-red-700">❌ Facture bloquée · corrigez avant de continuer :</p>
            {comp.errors.map((e, i) => <p key={i} className="text-[11px] text-red-600">• {e}</p>)}
          </div>
        )}

        {/* APERÇU */}
        <div className="bg-mist rounded-lg p-3 space-y-1.5 text-sm">
          <div className="flex justify-between"><span className="text-slate-500">Poids total</span><b>{totalWeight.toFixed(2)} LB</b></div>
          {comp?.ok && comp.lines.some((l) => l.isFixed) && (
            <div className="flex justify-between"><span className="text-slate-500">
              dont forfaits ({comp.lines.filter((l) => l.isFixed).length} colis)</span>
              <b>{usd(comp.lines.filter((l) => l.isFixed).reduce((s, l) => s + l.amount, 0))}</b></div>
          )}
          {comp?.ok && comp.orderPurchase > 0 && (
            <div className="flex justify-between"><span className="text-slate-500">Prix d&apos;achat de la commande</span><b>{usd(comp.orderPurchase)} <span className="text-[10px] font-normal text-slate-400">{htg(comp.orderPurchase * rate)}</span></b></div>
          )}
          {comp?.ok && comp.orderServiceFee > 0 && (
            <div className="flex justify-between"><span className="text-slate-500">Frais de service</span><b>{usd(comp.orderServiceFee)}</b></div>
          )}
          <div className="flex justify-between"><span className="text-slate-500">Total partiel colis</span><b>{usd(comp?.subtotal ?? 0)}</b></div>
          {useTaxe && Number(taxeVal) > 0 && <div className="flex justify-between"><span className="text-slate-500">Taxe fixe</span><b>{usd(Number(taxeVal))}</b></div>}
          {useDga && Number(fraisDga) > 0 && <div className="flex justify-between"><span className="text-slate-500">Frais DGA</span><b>{usd(Number(fraisDga))}</b></div>}
          {useDisc && Number(discount) > 0 && <div className="flex justify-between"><span className="text-slate-500">Discount</span><b>−{usd(Number(discount))}</b></div>}
          <div className="flex justify-between border-t border-line pt-1.5 text-navy"><span className="font-bold">TOTAL USD</span><b>{usd(comp?.totalUsd ?? 0)}</b></div>
          {comp?.ok && comp.orderDeposit > 0 && (
            <>
              <div className="flex justify-between"><span className="text-slate-500">Acompte versé</span><b>−{usd(comp.orderDeposit)} <span className="text-[10px] font-normal text-slate-400">{htg(comp.orderDeposit * rate)}</span></b></div>
              <div className="flex justify-between border-t border-line pt-1.5 text-navy"><span className="font-bold">BALANCE À PAYER</span><b>{usd(comp.balanceDue)}</b></div>
            </>
          )}
          <div className="flex justify-between items-center bg-navy text-white rounded-lg px-3 py-2 mt-1">
            <span className="font-semibold">{comp?.ok && comp.orderDeposit > 0 ? "SOLDE HTG" : "TOTAL HTG"}</span><b className="text-lg">{htg(comp?.totalHtg ?? 0)}</b>
          </div>
          <p className="text-[11px] text-slate-400 text-right">Taux: 1 USD = {rate.toFixed(2)} HTG · Prix/LB non modifié</p>
        </div>
        </>)}

        {!askDelivery && !pending && centralMissing.length > 0 && (
          <p className="mt-4 rounded-lg bg-amber-50 px-3 py-2 text-[12px] font-semibold text-amber-800">
            Facture bloquée : renseignez {centralMissing.join(" et ")} du compte central.
          </p>
        )}
      </div>
    </div>
  );
}
