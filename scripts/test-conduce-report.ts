/**
 * Rapport de conduce : répartition Ergens / STANDA / non enregistrés et montants.
 * Lancer : npx tsx scripts/test-conduce-report.ts
 */
import { buildConduceReport, conducePdf, dossierPdf } from "../lib/conduce-report";

let failed = 0;
const check = (name: string, ok: boolean) => { if (!ok) failed++; console.log(`${ok ? "OK  " : "FAIL"} ${name}`); };
const C = (id: string, day: string) => ({ id, number: id, day, office: "Dajabón", paymentStatus: "Non facturée", mcpackInvoices: [] });
const P = (conduce_id: string, code: string, weight: number, billed?: number, name = "", extra = {}) =>
  ({ conduce_id, customer_code: code, customer_name: name, weight, mcpack_billed_lbs: billed ?? null, tracking_number: "WR" + Math.random(), ...extra });

const rep = buildConduceReport({
  rate: 3.25,
  conduces: [C("C-2", "2026-11-29"), C("C-1", "2026-11-28")],
  clients: [
    { code: "MC-100", name: "Client Standa", registered: true },
    { code: "MC-200", name: "DOKASAV SERVICES", registered: true },
    { code: "MC-300", name: "Stub importé", registered: false },
    { code: "MC-400", name: "Client Dokasav", registered: true },
  ],
  ergensCodes: ["mc-400"],
  parcels: [
    P("C-1", "MC-100", 5, 5.5, "", { invoice_id: "f1", status: "Disponible" }),
    P("C-1", "MC-200", 10, undefined, "", { special: true }),
    P("C-1", "MC-300", 2),
    P("C-2", "MC-400", 4),
    P("C-2", "MC-999", 3),                       // aucune fiche -> non enregistré
    P("C-2", "MC-500", 1, undefined, "BLIC EXPRESS"), // Ergens par le nom, même sans fiche
    P("C-9", "MC-100", 50),                      // conduce hors rapport : ignoré
  ],
});

check("parts colis 3/1/2", rep.parts.ergens.colis === 3 && rep.parts.standa.colis === 1 && rep.parts.nouveau.colis === 2);
check("poids facturé prioritaire (STANDA 5,5 lb)", rep.parts.standa.billed === 5.5 && rep.parts.standa.lb === 5);
check("total 25,5 lb", rep.total.billed === 25.5 && rep.total.colis === 6);
check("Ergens 15 lb", rep.parts.ergens.billed === 15);
check("non enregistrés : MC-300 et MC-999", rep.clients.nouveau.map((c) => c.code).sort().join() === "MC-300,MC-999");
check("conduces triées par date", rep.conduces.map((l) => l.conduce.number).join() === "C-1,C-2");
check("spéciaux 1, facturés 1, plus lourd MC-200", rep.specialCount === 1 && rep.facturedCount === 1 && rep.heaviest?.code === "MC-200");
const one = conducePdf(buildConduceReport({ rate: 3, conduces: [C("C-1", "2026-11-28")], clients: [], ergensCodes: [], parcels: [] }), null);
check("PDF conduce vide généré", one.getNumberOfPages() === 1);
check("PDF dossier généré", dossierPdf(rep, null, "samedi 29 novembre 2026").getNumberOfPages() >= 1);
if (failed) process.exit(1);
