"use client";
import { useEffect, useRef, useState } from "react";
import { Camera, CameraOff, ScanLine } from "@/components/icons";

/**
 * Champ de scan commun (administration et agences).
 *  • Scanner USB / Bluetooth : il « tape » le code puis Entrée.
 *  • Caméra du téléphone ou de l'ordinateur (code-barres et QR).
 * Un même code lu deux fois de suite en moins de 2 s n'est envoyé qu'une fois.
 */
export default function ScanField({ onScan, disabled, placeholder = "Scanner ou saisir le n° de colis", autoFocus = true }: {
  onScan: (code: string) => void;
  disabled?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
}) {
  const [value, setValue] = useState("");
  const [camera, setCamera] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const readerRef = useRef<{ reset: () => void } | null>(null);
  const last = useRef({ code: "", at: 0 });
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  const emit = (raw: string) => {
    const code = raw.trim();
    if (!code) return;
    const now = Date.now();
    if (code === last.current.code && now - last.current.at < 2000) return;
    last.current = { code, at: now };
    onScanRef.current(code);
  };

  useEffect(() => { if (autoFocus) inputRef.current?.focus(); }, [autoFocus]);

  useEffect(() => {
    if (!camera) return;
    let cancelled = false;
    (async () => {
      try {
        const zxing = await import("@zxing/library");
        if (cancelled || !videoRef.current) return;
        const reader = new zxing.BrowserMultiFormatReader();
        readerRef.current = reader;
        await reader.decodeFromConstraints({ video: { facingMode: "environment" } }, videoRef.current, (result) => {
          if (result) emit(result.getText());
        });
      } catch (error) {
        setCameraError(error instanceof Error ? error.message : "Caméra indisponible.");
        setCamera(false);
      }
    })();
    return () => { cancelled = true; try { readerRef.current?.reset(); } catch { /* caméra déjà fermée */ } readerRef.current = null; };
  }, [camera]);

  return (
    <div className="grid gap-3">
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); emit(value); setValue(""); inputRef.current?.focus(); }}>
        <label className="flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-[#d0d5dd] bg-white px-3 focus-within:border-[#122B5C]">
          <ScanLine size={18} className="shrink-0 text-[#667085]" />
          <input ref={inputRef} value={value} onChange={(e) => setValue(e.target.value)} disabled={disabled}
            placeholder={placeholder} autoComplete="off" autoCapitalize="characters" spellCheck={false} inputMode="text"
            className="min-w-0 flex-1 bg-transparent font-mono text-[16px] outline-none" aria-label="Numéro de colis" />
        </label>
        <button type="button" onClick={() => { setCameraError(""); setCamera((v) => !v); }}
          className="grid h-12 w-12 shrink-0 place-items-center rounded-[10px] border border-[#d0d5dd] bg-white text-[#344054]"
          aria-label={camera ? "Fermer la caméra" : "Scanner avec la caméra"} aria-pressed={camera}>
          {camera ? <CameraOff size={20} /> : <Camera size={20} />}
        </button>
      </form>
      {camera && <video ref={videoRef} muted playsInline className="aspect-video w-full rounded-xl bg-black object-cover" />}
      {cameraError && <p className="text-sm text-red-700">Caméra : {cameraError}</p>}
    </div>
  );
}
