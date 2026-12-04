/**
 * RAPPORT DE CONDUCE / DE DOSSIER (classeur d'une journée) — PDF sobre, style relevé bancaire.
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * Trois parts :
 *  - Ergens (Dokasav, Blic Express, clients Dokasav) : mêmes règles que « À payer à MCPACK »
 *    (codes réglés dans Paramètres + reconnaissance par le nom).
 *  - Clients non enregistrés : code absent de la table clients, ou fiche créée par un import
 *    (import_new). Calcul séparé. Un compte Ergens reste toujours dans la part Ergens.
 *  - STANDA (Fadonal) : tous les autres.
 * Montant = poids facturé par MCPACK (mcpack_billed_lbs) × tarif MCPACK des Paramètres ;
 * sans poids facturé, le poids de la conduce est utilisé (identique au tableau de bord).
 *
 * Ce fichier ne lit pas la base : `buildConduceReport` est pur (testé par
 * scripts/test-conduce-report.ts), le chargement est dans lib/conduce-report-data.ts.
 */
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";

export type ReportPart = "ergens" | "standa" | "nouveau";

export type ReportParcel = {
  tracking_number?: string | null;
  conduce_id: string;
  customer_code: string | null;
  customer_name: string | null;
  weight: number | string | null;
  mcpack_billed_lbs?: number | string | null;
  status?: string | null;
  invoice_id?: string | null;
  special?: boolean;
};
export type ReportConduce = {
  id: string; number: string; day: string; office: string;
  paymentStatus: string; mcpackInvoices: string[];
};
export type ReportClient = { code: string; name: string; registered: boolean };

export type ClientLine = { code: string; name: string; colis: number; lb: number; billed: number };
export type PartTotals = { colis: number; lb: number; billed: number };
export type ConduceLine = { conduce: ReportConduce; parts: Record<ReportPart, PartTotals>; total: PartTotals };

export type ConduceReport = {
  rate: number;
  conduces: ConduceLine[];
  clients: Record<ReportPart, ClientLine[]>;
  parts: Record<ReportPart, PartTotals>;
  total: PartTotals;
  specialCount: number;
  facturedCount: number;
  heaviest: { tracking: string; code: string; lb: number } | null;
  statuses: Array<[string, number]>;
};

const ERGENS_NAME = [/doka\s*-?\s*sav/i, /\bblic\b/i];
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const billedOf = (p: ReportParcel) => {
  const b = p.mcpack_billed_lbs;
  return b !== null && b !== undefined && b !== "" && Number.isFinite(Number(b)) ? Number(b) : num(p.weight);
};
export const normCode = (v: unknown) => {
  const s = String(v ?? "").trim().toUpperCase().replace(/\s+/g, "");
  if (!s) return "";
  return s.startsWith("MC-") ? s : "MC-" + s.replace(/^MC/, "").replace(/^-+/, "");
};
const zero = (): PartTotals => ({ colis: 0, lb: 0, billed: 0 });
const add = (t: PartTotals, colis: number, lb: number, billed: number) => { t.colis += colis; t.lb += lb; t.billed += billed; };
const r2 = (n: number) => Math.round(n * 100) / 100;

export function buildConduceReport(input: {
  rate: number;
  conduces: ReportConduce[];
  parcels: ReportParcel[];
  clients: ReportClient[];
  ergensCodes: string[];
}): ConduceReport {
  const clientOf = new Map(input.clients.map((c) => [normCode(c.code), c]));
  const ergens = new Set(input.ergensCodes.map(normCode).filter(Boolean));
  // Reconnaissance par le nom : fiche client ou nom MCPACK d'un colis (comme le tableau de bord).
  for (const c of input.clients) if (ERGENS_NAME.some((rx) => rx.test(c.name))) ergens.add(normCode(c.code));
  for (const p of input.parcels) if (ERGENS_NAME.some((rx) => rx.test(String(p.customer_name ?? "")))) { const c = normCode(p.customer_code); if (c) ergens.add(c); }

  const partOf = (code: string): ReportPart => {
    if (code && ergens.has(code)) return "ergens";
    const client = code ? clientOf.get(code) : undefined;
    return client && client.registered ? "standa" : "nouveau";
  };

  const lineOf = new Map(input.conduces.map((c) => [c.id, { conduce: c, parts: { ergens: zero(), standa: zero(), nouveau: zero() }, total: zero() } as ConduceLine]));
  const byClient: Record<ReportPart, Map<string, ClientLine>> = { ergens: new Map(), standa: new Map(), nouveau: new Map() };
  const statuses = new Map<string, number>();
  let specialCount = 0, facturedCount = 0;
  let heaviest: ConduceReport["heaviest"] = null;

  for (const p of input.parcels) {
    const line = lineOf.get(p.conduce_id);
    if (!line) continue;
    const code = normCode(p.customer_code);
    const part = partOf(code);
    const lb = num(p.weight), billed = billedOf(p);
    add(line.parts[part], 1, lb, billed);
    add(line.total, 1, lb, billed);
    const key = code || "(sans code)";
    const name = (code && clientOf.get(code)?.name) || String(p.customer_name ?? "").trim() || "—";
    const cl = byClient[part].get(key) ?? { code: key, name, colis: 0, lb: 0, billed: 0 };
    cl.colis += 1; cl.lb += lb; cl.billed += billed;
    byClient[part].set(key, cl);
    if (p.special) specialCount++;
    if (p.invoice_id) facturedCount++;
    const st = String(p.status ?? "").trim() || "Sans statut";
    statuses.set(st, (statuses.get(st) ?? 0) + 1);
    if (!heaviest || billed > heaviest.lb) heaviest = { tracking: String(p.tracking_number ?? ""), code: key, lb: billed };
  }

  const conduces = Array.from(lineOf.values()).sort((a, b) => a.conduce.day.localeCompare(b.conduce.day) || a.conduce.number.localeCompare(b.conduce.number));
  const parts = { ergens: zero(), standa: zero(), nouveau: zero() };
  for (const l of conduces) for (const k of ["ergens", "standa", "nouveau"] as ReportPart[]) add(parts[k], l.parts[k].colis, l.parts[k].lb, l.parts[k].billed);
  const total = zero();
  for (const k of ["ergens", "standa", "nouveau"] as ReportPart[]) add(total, parts[k].colis, parts[k].lb, parts[k].billed);
  const sortClients = (m: Map<string, ClientLine>) => Array.from(m.values()).sort((a, b) => b.billed - a.billed || a.code.localeCompare(b.code));
  return {
    rate: input.rate, conduces,
    clients: { ergens: sortClients(byClient.ergens), standa: sortClients(byClient.standa), nouveau: sortClients(byClient.nouveau) },
    parts, total, specialCount, facturedCount, heaviest,
    statuses: Array.from(statuses.entries()).sort((a, b) => b[1] - a[1]),
  };
}

// ───────────────────────────── PDF ─────────────────────────────
type Rgb = [number, number, number];
const INK: Rgb = [20, 24, 33], MUTE: Rgb = [100, 106, 118], RULE: Rgb = [170, 174, 182], NAVY: Rgb = [14, 37, 84], HAIR: Rgb = [215, 218, 224];
const f2 = (n: number) => r2(n).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/[  ]/g, " ");
const money = (n: number) => f2(n) + " $";
const pct = (n: number, t: number) => (t ? f2((n / t) * 100) + " %" : "—");
const dayFr = (d: string) => /^\d{4}-\d{2}-\d{2}/.test(d) ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : d;
const PART_LABEL: Record<ReportPart, string> = { ergens: "Ergens (Dokasav, Blic Express)", standa: "STANDA (Fadonal)", nouveau: "Clients non enregistrés" };
const RIGHT = { halign: "right" as const };

type Doc = jsPDF & { lastAutoTable?: { finalY: number } };

function header(doc: Doc, logo: string | null, title: string, sub: string, ref: Array<[string, string]>) {
  const W = doc.internal.pageSize.getWidth();
  if (logo) {
    try { const p = doc.getImageProperties(logo); const h = 10, w = Math.min(40, (p.width / p.height) * h); doc.addImage(logo, "PNG", 14, 11, w, h, undefined, "FAST"); } catch { /* logo illisible : on continue */ }
  }
  doc.setFont("times", "bold"); doc.setFontSize(15); doc.setTextColor(...NAVY); doc.text(title, 14, 30);
  doc.setFont("helvetica", "normal"); doc.setFontSize(8.5); doc.setTextColor(...MUTE); doc.text(sub, 14, 35);
  doc.setFontSize(7.5);
  let y = 13;
  for (const [k, v] of ref) {
    doc.setTextColor(...MUTE); doc.text(k, W - 76, y);
    doc.setTextColor(...INK); doc.text(doc.splitTextToSize(v, 46)[0] ?? "", W - 14, y, { align: "right" }); y += 4.2;
  }
  doc.setDrawColor(...INK); doc.setLineWidth(0.5); doc.line(14, 39, W - 14, 39); doc.setLineWidth(0.15); doc.line(14, 40, W - 14, 40);
  return 47;
}

function footer(doc: Doc, note: string) {
  const n = doc.getNumberOfPages(), W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
  for (let i = 1; i <= n; i++) {
    doc.setPage(i);
    doc.setDrawColor(...RULE); doc.setLineWidth(0.15); doc.line(14, H - 14, W - 14, H - 14);
    doc.setFont("helvetica", "normal"); doc.setFontSize(6.8); doc.setTextColor(...MUTE);
    doc.text(note, 14, H - 10);
    doc.text(`STANDA COMMERCIAL · Document interne · Page ${i} / ${n}`, W - 14, H - 10, { align: "right" });
  }
}

/** Titre de section. `rows` = lignes du tableau qui suit : une section courte n'est jamais coupée entre deux pages. */
function h2(doc: Doc, y: number, t: string, rows = 3) {
  const need = 14 + (rows + 2) * 6.4, limit = doc.internal.pageSize.getHeight() - 20;
  if (y > 250 || (need < limit - 20 && y + need > limit)) { doc.addPage(); y = 20; }
  doc.setFont("times", "bold"); doc.setFontSize(10.5); doc.setTextColor(...NAVY); doc.text(t.toUpperCase(), 14, y);
  doc.setDrawColor(...RULE); doc.setLineWidth(0.15); doc.line(14, y + 1.6, doc.internal.pageSize.getWidth() - 14, y + 1.6);
  doc.setFont("helvetica", "normal");
  return y + 5;
}

/** Tableau sobre : aucune bande de couleur, en-tête souligné, total en gras entre deux filets. */
function table(doc: Doc, y: number, head: string[], body: string[][], foot: string[] | null, align: Record<number, { halign: "right" }>, fontSize = 7.8) {
  autoTable(doc, {
    startY: y, head: [head], body, foot: foot ? [foot] : undefined, theme: "plain", margin: { left: 14, right: 14 },
    showFoot: "lastPage",
    rowPageBreak: "avoid",
    styles: { font: "helvetica", fontSize, textColor: INK, cellPadding: { top: 1.3, bottom: 1.3, left: 1.5, right: 1.5 } },
    headStyles: { fontStyle: "bold", textColor: MUTE, fontSize: Math.min(7, fontSize), lineWidth: { bottom: 0.3 }, lineColor: INK },
    footStyles: { fontStyle: "bold", textColor: INK, lineWidth: { top: 0.3, bottom: 0.3 }, lineColor: INK },
    columnStyles: Object.fromEntries(Object.entries(align).map(([k, v]) => [k, { ...v, cellWidth: "wrap" as const }])),
    didParseCell: (d) => {
      if (d.section !== "body" && align[d.column.index]) d.cell.styles.halign = "right";
      if (d.section === "body") { d.cell.styles.lineWidth = { bottom: 0.08 }; d.cell.styles.lineColor = HAIR; }
    },
  });
  return (doc.lastAutoTable?.finalY ?? y) + 7;
}

function synthesis(doc: Doc, y: number, rep: ConduceReport, label: string) {
  const T = rep.total;
  const rows = (["ergens", "standa", "nouveau"] as ReportPart[]).map((k) => {
    const p = rep.parts[k];
    return [PART_LABEL[k], String(p.colis), pct(p.colis, T.colis), f2(p.billed), pct(p.billed, T.billed), p.colis ? f2(p.billed / p.colis) : "—", money(p.billed * rep.rate)];
  });
  return table(doc, y, ["Part", "Colis", "% colis", "Poids (lb)", "% poids", "Moy. lb/colis", `Montant (${f2(rep.rate)} $/lb)`], rows,
    [label, String(T.colis), T.colis ? "100,00 %" : "—", f2(T.billed), T.billed ? "100,00 %" : "—", T.colis ? f2(T.billed / T.colis) : "—", money(T.billed * rep.rate)],
    { 1: RIGHT, 2: RIGHT, 3: RIGHT, 4: RIGHT, 5: RIGHT, 6: RIGHT });
}

function clientSection(doc: Doc, y: number, rep: ConduceReport, part: ReportPart, title: string, subLabel: string) {
  const list = rep.clients[part];
  y = h2(doc, y, title, list.length + 1);
  if (!list.length) {
    doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.setTextColor(...MUTE);
    doc.text(part === "nouveau" ? "Aucun client non enregistré." : "Aucun colis dans cette part.", 14, y + 2);
    return y + 10;
  }
  const tot = rep.total.billed, p = rep.parts[part];
  y = table(doc, y, ["Code client", "Client", "Colis", "Poids conduce (lb)", "Poids facturé (lb)", "% du total", "Montant"],
    list.map((c) => [c.code, c.name, String(c.colis), f2(c.lb), f2(c.billed), pct(c.billed, tot), money(c.billed * rep.rate)]),
    ["", `${subLabel} · ${list.length} client${list.length > 1 ? "s" : ""}`, String(p.colis), f2(p.lb), f2(p.billed), pct(p.billed, tot), money(p.billed * rep.rate)],
    { 2: RIGHT, 3: RIGHT, 4: RIGHT, 5: RIGHT, 6: RIGHT });
  if (part === "nouveau") {
    doc.setFont("helvetica", "italic"); doc.setFontSize(7); doc.setTextColor(...MUTE);
    doc.text("Ces clients ne sont comptés ni dans la part Ergens ni dans la part STANDA tant qu'ils ne sont pas enregistrés.", 14, y - 3);
    doc.setFont("helvetica", "normal"); y += 3;
  }
  return y;
}

function controls(doc: Doc, y: number, rep: ConduceReport, extra: Array<[string, string]>) {
  y = h2(doc, y, "Contrôles et informations", extra.length + 6);
  const T = rep.total;
  return table(doc, y, ["Élément", "Valeur"], [
    ...extra,
    ["Tarif MCPACK appliqué", `${money(rep.rate)} par livre (Paramètres)`],
    ["Poids de la conduce / poids facturé par MCPACK", `${f2(T.lb)} lb / ${f2(T.billed)} lb (écart ${f2(T.billed - T.lb)} lb)`],
    ["Colis spéciaux (prix sur facture)", String(rep.specialCount)],
    ["Colis le plus lourd", rep.heaviest ? [rep.heaviest.tracking, rep.heaviest.code, f2(rep.heaviest.lb) + " lb"].filter(Boolean).join(" · ") : "—"],
    ["État des colis", rep.statuses.map(([s, n]) => `${s} ${n}`).join(" · ") || "—"],
    ["Colis déjà facturés aux clients", `${rep.facturedCount} / ${T.colis} (${pct(rep.facturedCount, T.colis)})`],
  ], null, { 1: RIGHT });
}

const NOTE = "Montant = poids facturé par MCPACK × tarif MCPACK. Sans poids facturé, le poids de la conduce est utilisé.";
const editedAt = () => new Date().toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
const uniq = (l: string[]) => Array.from(new Set(l.filter(Boolean)));

/** PDF d'UNE conduce (modèle B : chiffres clés en tête). */
export function conducePdf(rep: ConduceReport, logo: string | null): jsPDF {
  const doc = new jsPDF({ unit: "mm", format: "a4" }) as Doc;
  const W = doc.internal.pageSize.getWidth();
  const c = rep.conduces[0]?.conduce;
  const T = rep.total;
  let y = header(doc, logo, `Relevé de conduce ${c?.number ?? ""}`, `Répartition Ergens / STANDA${c?.office ? " · " + c.office : ""}`, [
    ["Date de la conduce", c ? dayFr(c.day) : "—"],
    ["Facture MCPACK", uniq(c?.mcpackInvoices ?? []).join(", ") || "Aucune"],
    ["Paiement MCPACK", c?.paymentStatus || "—"],
    ["Édité le", editedAt()],
  ]);

  // Chiffres clés
  const kpi: Array<[string, string]> = [["Colis", String(T.colis)], ["Poids facturé", f2(T.billed) + " lb"], ["À payer à MCPACK", money(T.billed * rep.rate)], ["Part Ergens à recevoir", money(rep.parts.ergens.billed * rep.rate)]];
  const bw = (W - 28) / 4;
  kpi.forEach(([k, v], i) => {
    const x = 14 + i * bw, dx = i ? 4 : 0;
    if (i) { doc.setDrawColor(...RULE); doc.setLineWidth(0.15); doc.line(x, y, x, y + 14); }
    doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.setTextColor(...MUTE); doc.text(k.toUpperCase(), x + dx, y + 4);
    doc.setFont("times", "bold"); doc.setFontSize(13); doc.setTextColor(...INK); doc.text(v, x + dx, y + 11);
  });
  doc.setFont("helvetica", "normal");
  y += 20;

  // Barre de répartition (niveaux de gris)
  if (T.billed > 0) {
    const bars: Array<[string, number, Rgb]> = [["Ergens", rep.parts.ergens.billed, [60, 66, 80]], ["STANDA", rep.parts.standa.billed, [140, 146, 158]], ["Non enregistrés", rep.parts.nouveau.billed, [210, 213, 220]]];
    const shown = bars.filter((b) => b[1] > 0);
    let x = 14;
    shown.forEach(([lab, v, col], i) => {
      const w = ((W - 28) * v) / T.billed;
      doc.setFillColor(...col); doc.rect(x, y, w, 3.2, "F");
      doc.setFontSize(7); doc.setTextColor(...INK);
      const last = i === shown.length - 1 && i > 0;
      doc.text(`${lab} ${pct(v, T.billed)}`, last ? W - 14 : x, y + 7.5, last ? { align: "right" } : undefined);
      x += w;
    });
    y += 15;
  }

  y = h2(doc, y, "1. Synthèse");
  y = synthesis(doc, y, rep, "TOTAL CONDUCE");
  y = clientSection(doc, y, rep, "ergens", "2. Détail — Part Ergens (Dokasav, Blic Express)", "Sous-total Ergens");
  y = clientSection(doc, y, rep, "standa", "3. Détail — Part STANDA (Fadonal)", "Sous-total STANDA");
  y = clientSection(doc, y, rep, "nouveau", "4. Clients non enregistrés dans le système (calcul séparé)", "Sous-total non enregistrés");
  controls(doc, y, rep, [["Bureau", c?.office || "—"]]);
  footer(doc, NOTE);
  return doc;
}

/** PDF d'un DOSSIER (classeur : plusieurs conduces). */
export function dossierPdf(rep: ConduceReport, logo: string | null, label: string): jsPDF {
  const doc = new jsPDF({ unit: "mm", format: "a4" }) as Doc;
  const T = rep.total;
  const days = rep.conduces.map((l) => l.conduce.day).filter(Boolean).sort();
  const invoices = uniq(rep.conduces.flatMap((l) => l.conduce.mcpackInvoices));
  let y = header(doc, logo, `Rapport de dossier — ${label}`, `${rep.conduces.length} conduce${rep.conduces.length > 1 ? "s" : ""} · ${T.colis} colis · ${f2(T.billed)} lb`, [
    ["Conduces", rep.conduces.map((l) => l.conduce.number).join(", ")],
    ["Période", days.length ? (days[0] === days[days.length - 1] ? dayFr(days[0]) : `${dayFr(days[0])} au ${dayFr(days[days.length - 1])}`) : "—"],
    ["Facture MCPACK", invoices.join(", ") || "Aucune"],
    ["Édité le", editedAt()],
  ]);
  y = h2(doc, y, "1. Synthèse du dossier");
  y = synthesis(doc, y, rep, "TOTAL DOSSIER");

  y = h2(doc, y, "2. Par conduce", rep.conduces.length + 1);
  const cell = (p: PartTotals) => `${p.colis} · ${f2(p.billed)}`;
  // Une seule date dans le dossier : elle est déjà dans l'en-tête, la colonne est retirée.
  const withDate = new Set(rep.conduces.map((l) => l.conduce.day)).size > 1;
  const pay = (s: string) => s === "Facturée · à payer" ? "À payer" : s || "—";
  const cols = (l: string[]) => withDate ? l : [l[0], ...l.slice(2)];
  const al: Record<number, { halign: "right" }> = withDate ? { 2: RIGHT, 3: RIGHT, 4: RIGHT, 5: RIGHT, 6: RIGHT, 7: RIGHT, 8: RIGHT } : { 1: RIGHT, 2: RIGHT, 3: RIGHT, 4: RIGHT, 5: RIGHT, 6: RIGHT, 7: RIGHT };
  y = table(doc, y, cols(["Conduce", "Date", "Ergens (colis · lb)", "STANDA (colis · lb)", "Non enreg. (colis · lb)", "Total lb", "Mt Ergens", "Mt STANDA", "Total", "MCPACK"]),
    rep.conduces.map((l) => cols([l.conduce.number, dayFr(l.conduce.day), cell(l.parts.ergens), cell(l.parts.standa), cell(l.parts.nouveau), f2(l.total.billed),
      money(l.parts.ergens.billed * rep.rate), money(l.parts.standa.billed * rep.rate), money(l.total.billed * rep.rate), pay(l.conduce.paymentStatus)])),
    cols(["TOTAL", "", cell(rep.parts.ergens), cell(rep.parts.standa), cell(rep.parts.nouveau), f2(T.billed), money(rep.parts.ergens.billed * rep.rate), money(rep.parts.standa.billed * rep.rate), money(T.billed * rep.rate), ""]),
    al, 7.2);

  y = clientSection(doc, y, rep, "ergens", "3. Clients Ergens — cumul du dossier", "Sous-total Ergens");
  y = clientSection(doc, y, rep, "standa", "4. Clients STANDA — cumul du dossier", "Sous-total STANDA");
  y = clientSection(doc, y, rep, "nouveau", "5. Clients non enregistrés (calcul séparé)", "Sous-total non enregistrés");

  y = h2(doc, y, "6. Règlement", 4);
  y = table(doc, y, ["Élément", "Montant"], [
    ["Total à payer à MCPACK", money(T.billed * rep.rate)],
    ["Part Ergens à recevoir (Dokasav, Blic Express)", money(rep.parts.ergens.billed * rep.rate)],
    ["Part STANDA (Fadonal)", money(rep.parts.standa.billed * rep.rate)],
    ["Part clients non enregistrés (à rattacher)", money(rep.parts.nouveau.billed * rep.rate)],
  ], null, { 1: RIGHT });
  controls(doc, y, rep, []);
  footer(doc, NOTE);
  return doc;
}
