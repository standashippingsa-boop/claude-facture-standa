/**
 * Chargement des données du rapport de conduce / de dossier (session admin, RLS staff).
 * Le calcul et le PDF sont dans lib/conduce-report.ts.
 */
import { supabase } from "./supabase";
import { loadMcpackSettings } from "./mcpack-payable";
import { specialPackageInfo } from "./special-package";
import { loadLogo } from "./pdf";
import { buildConduceReport, conducePdf, dossierPdf, normCode, type ReportClient, type ReportConduce, type ReportParcel } from "./conduce-report";

type ConduceRow = { id: string; conduce_number: string; office: string | null; conduce_date: string | null; created_at: string; payment_status: string | null };
type ParcelRow = {
  tracking_number: string | null; conduce_id: string; customer_code: string | null; customer_name: string | null;
  weight: number | string | null; mcpack_billed_lbs: number | string | null; status: string | null; invoice_id: string | null;
  archived: boolean | null; content: string | null; mcpack_data: Record<string, string> | null;
};

const chunks = <T,>(list: T[], size: number) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
const day = (c: ConduceRow) => /^\d{4}-\d{2}-\d{2}/.test(String(c.conduce_date ?? "")) ? String(c.conduce_date).slice(0, 10) : String(c.created_at).slice(0, 10);

async function loadReport(conduceIds: string[]) {
  if (!conduceIds.length) throw new Error("Aucune conduce sélectionnée.");
  const [conducesRes, linksRes, settings] = await Promise.all([
    supabase.from("conduces").select("id, conduce_number, office, conduce_date, created_at, payment_status").in("id", conduceIds),
    supabase.from("mcpack_invoice_conduces").select("conduce_id, invoice_id").in("conduce_id", conduceIds),
    loadMcpackSettings(),
  ]);
  if (conducesRes.error) throw conducesRes.error;
  const links = (linksRes.data ?? []) as Array<{ conduce_id: string; invoice_id: string }>;
  const invoiceIds = Array.from(new Set(links.map((l) => l.invoice_id)));
  const invoices = invoiceIds.length
    ? ((await supabase.from("mcpack_invoices").select("id, file_name, status").in("id", invoiceIds)).data ?? []) as Array<{ id: string; file_name: string | null; status: string | null }>
    : [];
  const invoiceById = new Map(invoices.map((i) => [i.id, i]));

  // Colis, page par page (Supabase plafonne chaque lecture à 1000 lignes).
  const parcels: ParcelRow[] = [];
  for (const chunk of chunks(conduceIds, 100)) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase.from("packages")
        .select("id, tracking_number, conduce_id, customer_code, customer_name, weight, mcpack_billed_lbs, status, invoice_id, archived, content, mcpack_data")
        .in("conduce_id", chunk).order("id", { ascending: true }).range(from, from + 999);
      if (error) throw error;
      parcels.push(...((data ?? []) as ParcelRow[]));
      if (!data || data.length < 1000) break;
    }
  }
  const live = parcels.filter((p) => !p.archived);

  // Fiches clients des codes présents : absentes ou créées par un import = non enregistrées.
  const codes = Array.from(new Set(live.map((p) => normCode(p.customer_code)).filter(Boolean)));
  const clients: ReportClient[] = [];
  for (const chunk of chunks(codes, 200)) {
    const { data, error } = await supabase.from("clients").select("customer_code, fullname, surname, import_new").in("customer_code", chunk);
    if (error) throw error;
    for (const c of (data ?? []) as Array<{ customer_code: string; fullname: string | null; surname: string | null; import_new: boolean | null }>) {
      clients.push({ code: c.customer_code, name: [c.fullname, c.surname].filter(Boolean).join(" ").trim(), registered: !c.import_new });
    }
  }

  const conduces: ReportConduce[] = ((conducesRes.data ?? []) as ConduceRow[]).map((c) => {
    const inv = links.filter((l) => l.conduce_id === c.id).map((l) => invoiceById.get(l.invoice_id)).filter(Boolean) as Array<{ file_name: string | null; status: string | null }>;
    const paid = c.payment_status === "Payé" || (inv.length > 0 && inv.every((i) => i.status === "Payée"));
    return {
      id: c.id, number: c.conduce_number, day: day(c), office: c.office ?? "",
      paymentStatus: paid ? "Payée" : inv.length ? "Facturée · à payer" : "Non facturée",
      mcpackInvoices: inv.map((i) => String(i.file_name ?? "").replace(/\.pdf$/i, "") || "Facture MCPACK"),
    };
  });

  const rows: ReportParcel[] = live.map((p) => ({
    tracking_number: p.tracking_number, conduce_id: p.conduce_id, customer_code: p.customer_code, customer_name: p.customer_name,
    weight: p.weight, mcpack_billed_lbs: p.mcpack_billed_lbs, status: p.status, invoice_id: p.invoice_id,
    special: specialPackageInfo(p).isSpecial,
  }));
  return buildConduceReport({ rate: settings.rate, conduces, parcels: rows, clients, ergensCodes: [...settings.codes.dokasav, ...settings.codes.blic] });
}

const safe = (s: string) => s.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");

/** Télécharge le PDF d'une conduce. */
export async function downloadConduceReport(conduceId: string) {
  const [rep, logo] = await Promise.all([loadReport([conduceId]), loadLogo()]);
  const n = rep.conduces[0]?.conduce.number ?? "conduce";
  conducePdf(rep, logo).save(`Rapport-conduce-${safe(n)}.pdf`);
}

/** Télécharge le PDF d'un dossier (classeur d'une journée). */
export async function downloadDossierReport(conduceIds: string[], label: string, key: string) {
  const [rep, logo] = await Promise.all([loadReport(conduceIds), loadLogo()]);
  dossierPdf(rep, logo, label).save(`Rapport-dossier-${safe(key)}.pdf`);
}
