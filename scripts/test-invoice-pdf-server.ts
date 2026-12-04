/** Le PDF de facture se génère côté serveur (Node, sans window). */
import { generateInvoicePdf } from "../lib/pdf";
import type { Invoice, InvoiceItem } from "../lib/types";

const inv = {
  id: "x", invoice_number: "SC-123456-ABCD", customer_code: "SC-100", customer_name: "Test Client",
  whatsapp: "", pickup_location: "", ville: "Gonaïves", subtotal: 42.5, tax: 0, frais_dga: 0, discount: 0,
  grand_total: 42.5, exchange_rate_used: 132, total_usd: 42.5, total_htg: 5610, package_count: 2,
  total_weight: 10, calc_mode: "addition", per_lb_used: 4.25, created_at: new Date().toISOString(),
} as unknown as Invoice;
const items = [
  { invoice_id: "x", tracking_number: "TBA1", weight: 10, content: "Shoes", price: 42.5, tax: 0, total: 42.5 },
  { invoice_id: "x", tracking_number: "TBA2", weight: 0, content: "Phone · Colis spécial", price: 30, tax: 0, total: 30 },
] as unknown as InvoiceItem[];
const doc = generateInvoicePdf(inv, items, "Mèsi", null);
const bytes = new Uint8Array(doc.output("arraybuffer") as ArrayBuffer);
const head = Buffer.from(bytes.subarray(0, 5)).toString();
if (head !== "%PDF-" || bytes.length < 2000) { console.error("FAIL", head, bytes.length); process.exit(1); }
console.log(`OK PDF serveur ${bytes.length} octets`);
