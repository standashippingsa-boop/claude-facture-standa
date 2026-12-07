"use client";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { QRCodeSVG } from "qrcode.react";
import { code128Path, type LabelData } from "@/lib/parcel-label";

const INK = "#000";
const cell = { borderTop: `2px solid ${INK}` } as const;
const row = { display: "flex", alignItems: "center", padding: "2px 8px", boxSizing: "border-box", minHeight: 0 } as const;

function Barcode({ value, height }: { value: string; height: number }) {
  const { d, width } = code128Path(value);
  return (
    <svg viewBox={`0 0 ${width} 1`} preserveAspectRatio="none" style={{ display: "block", width: "100%", height }} aria-hidden="true">
      <path d={d} fill={INK} />
    </svg>
  );
}

/** Taille du rouleau d'étiquettes (paysage, comme l'étiquette d'entrepôt). */
export const LABEL_WIDTH = "4in";
export const LABEL_HEIGHT = "3in";

/** Étiquette 4 × 3 po (paysage) : même disposition que l'étiquette d'entrepôt. */
export function ParcelLabel({ d }: { d: LabelData }) {
  return (
    <div className="parcel-label" style={{
      width: LABEL_WIDTH, height: LABEL_HEIGHT, boxSizing: "border-box", padding: "0.07in", background: "#fff", color: INK,
      fontFamily: "Arial, Helvetica, sans-serif", display: "flex", flexDirection: "column", overflow: "hidden",
    }}>
      <div style={{ border: `2px solid ${INK}`, display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
        <div style={{ ...row, flex: 1, justifyContent: "space-between", gap: 8 }}>
          <span style={{ fontSize: 19, fontWeight: 700, lineHeight: 1, whiteSpace: "nowrap", overflow: "hidden" }}>{d.city}</span>
          <span style={{ fontSize: 10, fontWeight: 700, whiteSpace: "nowrap" }}>{d.tracking}</span>
        </div>
        <div style={{ ...cell, display: "flex", flex: 2.3, minHeight: 0 }}>
          <div style={{ ...row, flexDirection: "column", alignItems: "flex-start", justifyContent: "center", gap: 6, flex: "0 0 44%" }}>
            <span style={{ fontSize: 14, fontWeight: 700, whiteSpace: "nowrap" }}>CODE : {d.customerCode}</span>
            <span style={{ fontSize: 13, fontWeight: 700, whiteSpace: "nowrap" }}>{d.city}</span>
          </div>
          <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", padding: "5px 8px 5px 0" }}>
            <Barcode value={d.tracking} height={58} />
          </div>
        </div>
        <div style={{ ...cell, ...row, flex: 1.2, justifyContent: "center", fontSize: 24, fontWeight: 700, lineHeight: 1, whiteSpace: "nowrap" }}>
          {d.tracking}
        </div>
        <div style={{ ...cell, display: "flex", flex: 3, minHeight: 0 }}>
          <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
            <p style={{ ...row, margin: 0, flex: 1.3, fontSize: 17, fontWeight: 700, whiteSpace: "nowrap" }}>POIDS : {d.weight.toFixed(2)} lbs</p>
            <p style={{ ...cell, ...row, margin: 0, flex: 1, fontSize: 10.5, fontWeight: 700, whiteSpace: "nowrap" }}>Imprimé le : {d.printedAt}</p>
            <p style={{ ...cell, ...row, margin: 0, flex: 1, fontSize: 10.5, fontWeight: 700, whiteSpace: "nowrap" }}>Transporteur : {d.carrier}</p>
          </div>
          <div style={{ borderLeft: `2px solid ${INK}`, padding: "4px 10px", display: "grid", placeItems: "center" }}>
            <QRCodeSVG value={d.tracking || d.id} size={74} level="M" bgColor="#ffffff" fgColor={INK} />
          </div>
        </div>
        <p style={{ ...cell, ...row, margin: 0, flex: 0.9, fontSize: 10.5, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden" }}>
          N° de suivi : {d.trackingManual || "·"}
        </p>
      </div>
    </div>
  );
}

/**
 * Imprime les étiquettes : une par page 4 × 3 po. Le reste de l'écran est masqué
 * pendant l'impression ; `onDone` est appelé quand la fenêtre d'impression se ferme.
 */
export function LabelPrintJob({ labels, onDone }: { labels: LabelData[]; onDone: () => void }) {
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add("printing-labels");
    const finish = () => { root.classList.remove("printing-labels"); doneRef.current(); };
    window.addEventListener("afterprint", finish, { once: true });
    const timer = window.setTimeout(() => window.print(), 150);
    return () => { window.clearTimeout(timer); window.removeEventListener("afterprint", finish); root.classList.remove("printing-labels"); };
  }, [labels]);
  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="label-print-root">
      {labels.map((d) => <div key={d.id} className="label-sheet"><ParcelLabel d={d} /></div>)}
    </div>,
    document.body
  );
}
