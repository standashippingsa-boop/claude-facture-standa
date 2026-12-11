"use client";
/*
 * Standa Commercial — Importer les colis d'une Conduce
 * ══════════════════════════════════════════════════════════
 * DEUX chemins (pa gen bot ki navige — itilizatè a rete an kontwòl):
 *   A) Fichier Excel — bouton "Exportar XLS" sou paj Conduce MCPACK la.
 *      Kolòn egzat: Guia, Nombre, Oficina, Peso, Contenido, Cantidad,
 *      Tracking Number. Done fyab/estriktire → si yon koli PA egziste
 *      deja, li KREYE (menm règ ak Extension /api/ingest-conduce).
 *   B) Coller le texte — altènativ rapid, READ-ONLY (JANM kreye nouvo
 *      Package), pou yon verifikasyon rapid san Excel.
 * Single Source of Truth: yon Package pa janm dwaplike (match pa Guía).
 */
import { useRef, useState } from "react";
import { Upload, ClipboardList, CheckCircle2, FileSpreadsheet } from "@/components/icons";
import { BusyButton } from "@/components/Loader";
import { matchConduceCodes, linkPackagesToConduce, importConduceExcelRows, ConduceMatch } from "@/lib/db";
import { validateUpload } from "@/lib/upload";
import { extractAnyCodesFromText } from "@/lib/factureimport";
import { parseConduceWorkbook, ConduceExcelRow } from "@/lib/conduceexcel";
import { useRole } from "@/lib/authx";

import { useNoticeToast } from "@/lib/notify";
type Mode = "excel" | "texte";

export default function ConduceManualPaste({
  conduceId, conduceNumber, onLinked,
}: { conduceId: string; conduceNumber: string; onLinked?: () => void }) {
  const { staff } = useRole();
  const staffName = staff ? `${staff.prenom ?? ""} ${staff.nom ?? ""}`.trim() || (staff.username ?? "") : "";

  const [mode, setMode] = useState<Mode>("excel");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: "ok" | "err"; s: string } | null>(null);
  useNoticeToast(msg, setMsg);

  // ----- Chemen A: Fichier Excel -----
  const fileRef = useRef<HTMLInputElement>(null);
  const [excelRows, setExcelRows] = useState<ConduceExcelRow[] | null>(null);
  const [fileName, setFileName] = useState("");

  const chooseFile = () => fileRef.current?.click();
  const onFile = async (f: File) => {
    setMsg(null);
    const check = validateUpload(f, "spreadsheet");
    if (!check.ok) { setMsg({ t: "err", s: check.reason ?? "Fichier refusé." }); return; }
    setBusy(true);
    try {
      const rows = await parseConduceWorkbook(await f.arrayBuffer());
      if (!rows.length) { setMsg({ t: "err", s: "Aucun colis détecté dans ce fichier." }); setExcelRows(null); }
      else { setExcelRows(rows); setFileName(f.name); }
    } catch (e: any) {
      setMsg({ t: "err", s: "Erreur de lecture Excel : " + (e?.message ?? String(e)) });
    } finally { setBusy(false); }
  };

  const confirmerExcel = async () => {
    if (!excelRows?.length) return;
    setBusy(true);
    try {
      const r = await importConduceExcelRows(conduceId, conduceNumber, excelRows, staffName);
      const ailleurs = Object.entries(r.conflicts).map(([num, n]) => `Conduce ${num} (${n})`).join(", ");
      if (r.skipped && r.skipped >= excelRows.length) {
        // Fichier entièrement déjà manifesté : rien n'a bougé.
        setMsg({ t: "err", s: `Aucun colis importé : les ${r.skipped} colis de ce fichier sont déjà dans ${ailleurs}. `
          + `Vérifiez le fichier ou le numéro de Conduce. Si cette Conduce ${conduceNumber} a été créée par erreur, supprimez-la.` });
        setExcelRows(null); setFileName("");
        onLinked?.();
        return;
      }
      if (r.skipped) {
        setMsg({ t: "err", s: `${r.created} créés, ${r.updated} mis à jour/liés. ⚠ ${r.skipped} colis ignorés car déjà dans ${ailleurs} : `
          + `un colis déjà manifesté ne change jamais de Conduce.` });
        setExcelRows(null); setFileName("");
        onLinked?.();
        return;
      }
      setMsg({ t: "ok", s: `✔ ${r.created} créés, ${r.updated} mis à jour/liés${r.special ? ` · ${r.special} colis spécial${r.special > 1 ? "aux" : ""}` : ""} · ${r.totalWeight.toFixed(2)} lb au total.${r.bons.length ? ` Bon de remise créé : ${r.bons.map((bon) => `${bon.destination} (${bon.package_count})`).join(", ")}.` : ""}` });
      setExcelRows(null); setFileName("");
      onLinked?.();
    } catch (e: any) {
      setMsg({ t: "err", s: "Erreur d'import : " + (e?.message ?? String(e)) });
    } finally { setBusy(false); }
  };

  // ----- Chemen B: Coller le texte (READ-ONLY, altènativ) -----
  const [text, setText] = useState("");
  const [matches, setMatches] = useState<ConduceMatch[] | null>(null);

  const analyser = async () => {
    const codes = extractAnyCodesFromText(text);
    if (!codes.length) { setMsg({ t: "err", s: "Aucun code détecté dans le texte collé." }); return; }
    setBusy(true); setMsg(null);
    try {
      setMatches(await matchConduceCodes(codes));
    } catch (e: any) {
      setMsg({ t: "err", s: "Erreur d'analyse : " + (e?.message ?? String(e)) });
    } finally { setBusy(false); }
  };

  const confirmerTexte = async () => {
    if (!matches) return;
    setBusy(true);
    try {
      const r = await linkPackagesToConduce(conduceId, conduceNumber, matches, staffName);
      setMsg({ t: "ok", s: `✔ ${r.linked} colis liés` +
        (r.alreadyElsewhere ? ` · ${r.alreadyElsewhere} déjà dans une autre conduce, ignorés` : "") });
      setMatches(null); setText("");
      onLinked?.();
    } catch (e: any) {
      setMsg({ t: "err", s: "Erreur de liaison : " + (e?.message ?? String(e)) });
    } finally { setBusy(false); }
  };

  const matched = matches?.filter((m) => m.matched && !m.currentConduceId) ?? [];
  const elsewhere = matches?.filter((m) => m.matched && m.currentConduceId) ?? [];
  const notFound = matches?.filter((m) => !m.matched) ?? [];
  const excelWeight = excelRows?.reduce((s, r) => s + (r.weight || 0), 0) ?? 0;
  const excelSpecial = excelRows?.filter((row) => row.is_special).length ?? 0;

  return (
    <div className="card p-4 space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <span className="flex items-center gap-2 text-sm font-semibold text-navy">
          <ClipboardList size={15} /> Importer les colis · Conduce {conduceNumber}
        </span>
        <div className="flex rounded-lg border border-line overflow-hidden text-xs">
          <button onClick={() => setMode("excel")}
            className={`px-3 py-1.5 font-semibold flex items-center gap-1 ${mode === "excel" ? "bg-navy text-white" : "bg-white text-mute"}`}>
            <FileSpreadsheet size={13} /> Fichier Excel
          </button>
          <button onClick={() => setMode("texte")}
            className={`px-3 py-1.5 font-semibold ${mode === "texte" ? "bg-navy text-white" : "bg-white text-mute"}`}>
            Coller le texte
          </button>
        </div>
      </div>

      {mode === "excel" && (
        <div className="space-y-3">
          <p className="text-xs text-mute">
            Sur MCPACK, ouvrez la Conduce {conduceNumber} → bouton <b>« Exportar XLS »</b> → sélectionnez
            le fichier téléchargé ici. Colonnes lues : Guia, Nombre, Oficina, Peso, Contenido, Cantidad, Tracking Number.
            Les lignes marquées d&apos;un <b>*</b> ou d&apos;une note spéciale sont conservées et visibles comme <b>colis spécial</b>.
            Pour récupérer un ancien export, vous pouvez réimporter le même fichier : les colis déjà présents sont mis à jour, sans doublon.
          </p>
          <input ref={fileRef} type="file" accept=".xlsx,.xls" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); }} />
          <button className="btn btn-ghost" onClick={chooseFile} disabled={busy}>
            <Upload size={15} /> Choisir le fichier Excel
          </button>
          {fileName && <p className="text-xs text-mute">Fichier : <span className="font-mono">{fileName}</span></p>}

          {excelRows && (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="pill pill-green"><span className="pill-dot" />{excelRows.length} colis détectés</span>
                <span className="pill pill-gray"><span className="pill-dot" />{excelWeight.toFixed(2)} lb au total</span>
                {excelSpecial > 0 && <span className="pill pill-amber"><span className="pill-dot" />{excelSpecial} colis spécial{excelSpecial > 1 ? "aux" : ""}</span>}
              </div>
              {excelSpecial > 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                  <p className="font-bold">Colis spéciaux détectés · raison copiée du fichier Excel</p>
                  <ul className="mt-1.5 space-y-1">
                    {excelRows.filter((row) => row.is_special).slice(0, 8).map((row) => (
                      <li key={row.guia}><span className="font-mono font-semibold">{row.guia}</span> · {row.special_reason || "Signal spécial dans la ligne Excel."}</li>
                    ))}
                  </ul>
                  {excelSpecial > 8 && <p className="mt-1 text-amber-800">Et {excelSpecial - 8} autre(s) colis spécial(aux).</p>}
                </div>
              )}
              <BusyButton className="btn btn-brand" onClick={confirmerExcel} busy={busy}>
                <CheckCircle2 size={15} /> Importer dans cette conduce ({excelRows.length})
              </BusyButton>
            </div>
          )}
        </div>
      )}

      {mode === "texte" && (
        <div className="space-y-3">
          <p className="text-xs text-mute">
            Alternative sans fichier : collez le contenu du manifeste copié depuis MCPACK.
            Cette méthode ne fait que <b>lier</b> des colis existants.
          </p>
          <textarea className="input !h-32 font-mono text-[11px]"
            placeholder="Collez le texte de la conduce…"
            value={text} onChange={(e) => setText(e.target.value)} />
          <BusyButton className="btn btn-ghost" onClick={analyser} busy={busy} disabled={!text.trim()}>
            <CheckCircle2 size={15} /> Analyser
          </BusyButton>

          {matches && (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="pill pill-green"><span className="pill-dot" />{matched.length} à lier</span>
                <span className="pill pill-gray"><span className="pill-dot" />{elsewhere.length} dans une autre conduce</span>
                <span className="pill pill-red"><span className="pill-dot" />{notFound.length} introuvables</span>
              </div>
              {matched.length > 0 && (
                <BusyButton className="btn btn-brand" onClick={confirmerTexte} busy={busy}>
                  <CheckCircle2 size={15} /> Confirmer la liaison ({matched.length})
                </BusyButton>
              )}
            </div>
          )}
        </div>
      )}

    </div>
  );
}
