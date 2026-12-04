"use client";
import { useState } from "react";
import { FileText } from "@/components/icons";
import { useRole } from "@/lib/authx";
import { notify } from "@/lib/notify";

/**
 * Bouton « Rapport PDF » d'une conduce ou d'un dossier (classeur d'une journée).
 * Réservé à l'admin : le rapport montre la part Ergens et les montants MCPACK.
 * Le module PDF (jsPDF) n'est chargé qu'au clic.
 */
export default function ConduceReportButton({ conduceIds, folder, label = "Rapport PDF", className = "" }: {
  conduceIds: string[];
  /** Présent = rapport de dossier (plusieurs conduces). */
  folder?: { label: string; key: string };
  label?: string;
  className?: string;
}) {
  const { role } = useRole();
  const [busy, setBusy] = useState(false);
  if (role !== "admin") return null;
  const run = async () => {
    setBusy(true);
    try {
      const m = await import("@/lib/conduce-report-data");
      if (folder) await m.downloadDossierReport(conduceIds, folder.label, folder.key);
      else await m.downloadConduceReport(conduceIds[0]);
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Rapport impossible.", { title: "Rapport PDF" });
    } finally { setBusy(false); }
  };
  return (
    <button type="button" onClick={run} disabled={busy || !conduceIds.length}
      title={folder ? "Rapport PDF du dossier : Ergens, STANDA, clients non enregistrés" : "Rapport PDF de la conduce : Ergens, STANDA, clients non enregistrés"}
      className={`btn btn-ghost border border-line !px-2.5 !py-1.5 text-xs disabled:opacity-50 ${className}`}>
      <FileText size={14} /> {busy ? "Préparation…" : label}
    </button>
  );
}
