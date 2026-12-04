/**
 * Facture PDF générée côté serveur (point de retrait : « fakti otomatik »).
 * Même modèle que la facture de l'administration (generateInvoicePdf) ;
 * seuls le chargement des réglages, du logo et des polices diffèrent
 * (clé service, ressources publiques relues depuis l'origine du site).
 * À n'importer que depuis app/api/* : reçoit le client Supabase service.
 */
import { generateInvoicePdf, type InvoiceBrand } from "./pdf";
import type { Invoice, InvoiceItem } from "./types";
import { DEFAULT_INVOICE_ADVICE, INVOICE_ADVICE_KEY, INVOICE_PATENT_KEY, parseInvoiceAdvice } from "./invoice-advice";
import { DOKASAV_BRAND_KEY, DOKASAV_LOGO, dokasavCodesFrom, isDokasavCode, parseDokasavBrand } from "./invoice-brand";

export const DEFAULT_INVOICE_FOOTER = "Mèsi paske ou fè Standa Commercial konfyans.";

async function fetchBase64(origin: string, path: string): Promise<string | null> {
  try {
    const res = await fetch(new URL(path, origin), { cache: "force-cache" });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer()).toString("base64");
  } catch { return null; }
}
const dataUrl = (b64: string | null) => (b64 ? `data:image/png;base64,${b64}` : null);

/** Construit le PDF, le dépose dans le bucket privé `invoices` puis marque la facture émise. */
export async function issueInvoicePdfServer(db: any, origin: string, inv: Invoice, items: InvoiceItem[]) {
  const { data } = await db.from("app_settings").select("key, value")
    .in("key", [INVOICE_ADVICE_KEY, INVOICE_PATENT_KEY, "mcpack_ergens_codes", DOKASAV_BRAND_KEY, "invoice_footer"]);
  const map = Object.fromEntries(((data ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  const advice = map[INVOICE_ADVICE_KEY] ? parseInvoiceAdvice(map[INVOICE_ADVICE_KEY]) : DEFAULT_INVOICE_ADVICE;
  const footer = String(map.invoice_footer ?? "").trim() || DEFAULT_INVOICE_FOOTER;
  const patent = String(map[INVOICE_PATENT_KEY] ?? "").trim();

  let brand: InvoiceBrand | undefined;
  if (isDokasavCode(dokasavCodesFrom(map.mcpack_ergens_codes), inv.customer_code, inv.customer_name)) {
    const [logo, regular, bold] = await Promise.all([
      fetchBase64(origin, DOKASAV_LOGO),
      fetchBase64(origin, "/fonts/Poppins-Regular.ttf"),
      fetchBase64(origin, "/fonts/Poppins-SemiBold.ttf"),
    ]);
    brand = { kind: "dokasav", logo: dataUrl(logo), info: parseDokasavBrand(map[DOKASAV_BRAND_KEY]), fonts: regular && bold ? { regular, bold } : null };
  }
  const logo = dataUrl(await fetchBase64(origin, "/logo.png"));

  const doc = generateInvoicePdf(inv, items, footer, logo, advice, patent, brand);
  const bytes = new Uint8Array(doc.output("arraybuffer") as ArrayBuffer);
  // Bucket privé + jeton aléatoire cryptographique (lecture via /api/documents seulement).
  const token = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
  const path = `${inv.invoice_number}-${token}.pdf`;
  const up = await db.storage.from("invoices").upload(path, bytes, { upsert: true, contentType: "application/pdf" });
  if (up.error) throw new Error("Dépôt du PDF de la facture impossible.");
  const saved = await db.from("invoices").update({ pdf_path: path, pdf_url: null, has_pdf: true }).eq("id", inv.id);
  if (saved.error) throw new Error("Enregistrement du PDF de la facture impossible.");
  return path;
}
