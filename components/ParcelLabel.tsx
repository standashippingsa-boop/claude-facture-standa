"use client";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { QRCodeSVG } from "qrcode.react";
import { code128Path, type LabelData } from "@/lib/parcel-label";

const INK = "#000";
const cell = { borderTop: `2px solid ${INK}` } as const;
const row = { display: "flex", alignItems: "center", padding: "6px 10px", boxSizing: "border-box" } as const;

function Barcode({ value, height }: { value: string; height: number }) {
  const { d, width } = code128Path(value);
  return (
    <svg viewBox={`0 0 ${width} 1`} preserveAspectRatio="none" style={{ display: "block", width: "100%", height }} aria-hidden="true">
      <path d={d} fill={INK} />
    </svg>
  );
}

/** Étiquette 4 × 6 po : même disposition que l'étiquette d'entrepôt. */
export function ParcelLabel({ d }: { d: LabelData }) {
  return (
    <div className="parcel-label" style={{
      width: "4in", height: "6in", boxSizing: "border-box", padding: "0.14in", background: "#fff", color: INK,
      fontFamily: "Arial, Helvetica, sans-serif", display: "flex", flexDirection: "column",
    }}>
      <div style={{ border: `2px solid ${INK}`, display: "flex", flexDirection: "column", flex: 1 }}>
        <div style={{ ...row, flex: 1, justifyContent: "space-between", gap: 8 }}>
          <span style={{ fontSize: 28, fontWeight: 700, lineHeight: 1.05 }}>{d.city}</span>
          <span style={{ fontSize: 11, fontWeight: 700, whiteSpace: "nowrap" }}>{d.tracking}</span>
        </div>
        <div style={{ ...cell, ...row, flex: 2.2, flexDirection: "column", alignItems: "stretch", justifyContent: "center", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
            <span style={{ fontSize: 20, fontWeight: 700, whiteSpace: "nowrap" }}>CODE : {d.customerCode}</span>
            <span style={{ fontSize: 15, fontWeight: 700, textAlign: "right" }}>{d.city}</span>
          </div>
          <Barcode value={d.tracking} height={92} />
        </div>
        <div style={{ ...cell, ...row, flex: 1.1, justifyContent: "center", fontSize: 31, fontWeight: 700, lineHeight: 1.1, wordBreak: "break-all", textAlign: "center" }}>
          {d.tracking}
        </div>
        <div style={{ ...cell, display: "flex", flex: 2.6 }}>
          <div style={{ flex: 1, display: "flex", flexDirection: "column" }}>
            <p style={{ ...row, margin: 0, flex: 1.4, fontSize: 23, fontWeight: 700, whiteSpace: "nowrap" }}>POIDS : {d.weight.toFixed(2)} lbs</p>
            <p style={{ ...cell, ...row, margin: 0, flex: 1, fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" }}>Imprimé le : {d.printedAt}</p>
            <p style={{ ...cell, ...row, margin: 0, flex: 1, fontSize: 13, fontWeight: 700 }}>Transporteur : {d.carrier}</p>
          </div>
          <div style={{ borderLeft: `2px solid ${INK}`, padding: 10, display: "grid", placeItems: "center" }}>
            <QRCodeSVG value={d.tracking || d.id} size={104} level="M" bgColor="#ffffff" fgColor={INK} />
          </div>
        </div>
        <p style={{ ...cell, ...row, margin: 0, flex: 0.8, fontSize: 13, fontWeight: 700, wordBreak: "break-all" }}>
          N° de suivi : {d.trackingManual || "·"}
        </p>
      </div>
    </div>
  );
}

/**
 * Imprime les étiquettes : une par page 4 × 6 po. Le reste de l'écran est masqué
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
