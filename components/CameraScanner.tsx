"use client";
import { useEffect, useRef, useState } from "react";

/**
 * SCANNER CAMÉRA (téléphone, tablette, ordinateur)
 * ═══════════════════════════════════════════════
 *  • Lecteur natif du navigateur (BarcodeDetector, Chrome Android) quand il
 *    existe : très rapide. Sinon ZXing sur une image réduite.
 *  • Dès qu'un code est lu : cadre VERT autour du code, bip et vibration.
 *    Pas de bip = pas encore lu.
 *  • Un code qui reste devant la caméra n'est envoyé qu'une fois ; il peut être
 *    relu après avoir quitté l'image pendant 1,5 s.
 */

type Point = { x: number; y: number };
type Detection = { text: string; points: Point[] };
type Detector = (video: HTMLVideoElement) => Promise<Detection | null>;

const FORMATS_NATIVE = ["code_128", "qr_code", "ean_13", "upc_a", "code_39", "data_matrix"];
const MAX_DECODE_WIDTH = 1280;
const HOLD_MS = 1500;
const HIT_MS = 700;

let audio: AudioContext | null = null;
/** Bip de lecture réussie (aigu, court) + vibration. */
export function scanBeep() {
  try {
    audio ??= new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    if (audio.state === "suspended") void audio.resume();
    const t = audio.currentTime;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = "square";
    osc.frequency.value = 2400;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.25, t + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
    osc.connect(gain).connect(audio.destination);
    osc.start(t);
    osc.stop(t + 0.1);
  } catch { /* son indisponible */ }
  try { navigator.vibrate?.(60); } catch { /* vibration indisponible */ }
}

/** Lecteur natif, si le navigateur le propose pour au moins le Code 128 ou le QR. */
async function nativeDetector(): Promise<Detector | null> {
  type NativeResult = { rawValue: string; cornerPoints: Point[] };
  const BD = (window as unknown as { BarcodeDetector?: { new (o: { formats: string[] }): { detect: (s: HTMLVideoElement) => Promise<NativeResult[]> }; getSupportedFormats: () => Promise<string[]> } }).BarcodeDetector;
  if (!BD) return null;
  try {
    const supported = await BD.getSupportedFormats();
    const formats = FORMATS_NATIVE.filter((f) => supported.includes(f));
    if (!formats.includes("code_128") && !formats.includes("qr_code")) return null;
    const detector = new BD({ formats });
    return async (video) => {
      const [hit] = await detector.detect(video);
      return hit?.rawValue ? { text: hit.rawValue, points: hit.cornerPoints ?? [] } : null;
    };
  } catch {
    return null;
  }
}

/** ZXing : image réduite à 1280 px de large, formats des colis seulement. */
async function zxingDetector(): Promise<Detector> {
  const z = await import("@zxing/library");
  const hints = new Map();
  hints.set(z.DecodeHintType.POSSIBLE_FORMATS, [
    z.BarcodeFormat.CODE_128, z.BarcodeFormat.QR_CODE, z.BarcodeFormat.EAN_13,
    z.BarcodeFormat.UPC_A, z.BarcodeFormat.CODE_39, z.BarcodeFormat.DATA_MATRIX,
  ]);
  const reader = new z.MultiFormatReader();
  reader.setHints(hints);
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  return async (video) => {
    if (!ctx || !video.videoWidth) return null;
    const scale = Math.min(1, MAX_DECODE_WIDTH / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    try {
      const bitmap = new z.BinaryBitmap(new z.HybridBinarizer(new z.HTMLCanvasElementLuminanceSource(canvas)));
      const result = reader.decodeWithState(bitmap);
      let pts = (result.getResultPoints() ?? []).map((p) => ({ x: p.getX(), y: p.getY() }));
      if (pts.length === 2) pts = barsExtent(ctx, canvas.width, canvas.height, pts[0], pts[1]);
      else if (pts.length >= 3) pts = finderCorners(pts);
      return { text: result.getText(), points: pts.map((p) => ({ x: p.x / scale, y: p.y / scale })) };
    } catch {
      return null; // rien dans cette image
    }
  };
}

/**
 * Code-barres 1D : ZXing ne rend que la ligne lue (2 points). On remonte et on
 * descend tant que la ligne contient encore des barres, pour encadrer tout le code.
 */
function barsExtent(ctx: CanvasRenderingContext2D, w: number, h: number, a: Point, b: Point): Point[] {
  const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x)));
  const x1 = Math.min(w - 1, Math.ceil(Math.max(a.x, b.x)));
  const row = Math.round((a.y + b.y) / 2);
  if (x1 - x0 < 10) return [a, b];
  const reach = Math.round((x1 - x0) * 0.8);
  const top = Math.max(0, row - reach), bottom = Math.min(h - 1, row + reach);
  const data = ctx.getImageData(x0, top, x1 - x0 + 1, bottom - top + 1).data;
  const width = x1 - x0 + 1;
  const reference = transitions(data, width, row - top);
  const isBars = (r: number) => transitions(data, width, r) >= Math.max(6, reference * 0.5);
  let up = row - top, down = row - top;
  while (up > 0 && isBars(up - 1)) up--;
  while (down < bottom - top && isBars(down + 1)) down++;
  return [{ x: x0, y: top + up }, { x: x1, y: top + up }, { x: x1, y: top + down }, { x: x0, y: top + down }];
}

/** QR : ZXing rend le centre des 3 carrés de repérage, à ~3,5 modules du bord. */
function finderCorners(points: Point[]): Point[] {
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const px = (x1 - x0) * 0.22, py = (y1 - y0) * 0.22;
  return [{ x: x0 - px, y: y0 - py }, { x: x1 + px, y: y0 - py }, { x: x1 + px, y: y1 + py }, { x: x0 - px, y: y1 + py }];
}

/** Nombre de passages clair ↔ foncé sur une ligne de pixels. */
function transitions(data: Uint8ClampedArray, width: number, r: number): number {
  let count = 0, dark: boolean | null = null;
  for (let x = 0; x < width; x++) {
    const i = (r * width + x) * 4;
    const lum = data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11;
    const d: boolean = dark === null ? lum < 110 : dark ? lum < 150 : lum < 90;
    if (dark !== null && d !== dark) count++;
    dark = d;
  }
  return count;
}

/** Rectangle autour des points lus ; un code-barres 1D (2 points) reçoit une hauteur visible. */
function boxAround(points: Point[], vw: number) {
  if (!points.length) return null;
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const w = Math.max(x1 - x0, vw * 0.08);
  const minH = w * 0.35;
  if (y1 - y0 < minH) { const cy = (y0 + y1) / 2; y0 = cy - minH / 2; y1 = cy + minH / 2; }
  const pad = w * 0.08;
  return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 };
}

export default function CameraScanner({ onDetect, beep = true, className = "" }: {
  onDetect: (code: string) => void;
  /** false si l'écran joue déjà son propre son après la recherche. */
  beep?: boolean;
  className?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onDetectRef = useRef(onDetect);
  onDetectRef.current = onDetect;
  const beepRef = useRef(beep);
  beepRef.current = beep;
  const [error, setError] = useState("");
  const [hit, setHit] = useState("");
  const [ready, setReady] = useState(false);
  const [denied, setDenied] = useState(false);
  // Chaque essai relance getUserMedia : le téléphone affiche sa demande d'autorisation caméra.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | null = null;
    let clearTimer = 0;
    const last = { code: "", at: 0 };

    const draw = (det: Detection, video: HTMLVideoElement) => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (!canvas || !ctx) return;
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const box = boxAround(det.points, canvas.width);
      if (!box) return;
      const line = Math.max(4, canvas.width / 140);
      ctx.lineWidth = line;
      ctx.strokeStyle = "#22c55e";
      ctx.fillStyle = "rgba(34,197,94,0.22)";
      ctx.shadowColor = "rgba(34,197,94,0.9)";
      ctx.shadowBlur = line * 2;
      ctx.beginPath();
      ctx.roundRect(box.x, box.y, box.w, box.h, line * 2);
      ctx.fill();
      ctx.stroke();
      window.clearTimeout(clearTimer);
      clearTimer = window.setTimeout(() => ctx.clearRect(0, 0, canvas.width, canvas.height), HIT_MS);
    };

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        });
        if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
        // Mise au point continue quand l'appareil la propose (lecture des petits codes).
        const track = stream.getVideoTracks()[0];
        const caps = (track.getCapabilities?.() ?? {}) as { focusMode?: string[] };
        if (caps.focusMode?.includes("continuous")) {
          await track.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] }).catch(() => undefined);
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();
        setReady(true);
        const detect = (await nativeDetector()) ?? (await zxingDetector());

        while (!stopped) {
          const det = video.readyState >= 2 ? await detect(video).catch(() => null) : null;
          if (stopped) break;
          const now = Date.now();
          if (det?.text) {
            const code = det.text.trim();
            draw(det, video);
            const held = code === last.code && now - last.at < HOLD_MS;
            last.code = code; last.at = now;
            if (!held && code) {
              if (beepRef.current) scanBeep();
              setHit(code);
              window.setTimeout(() => setHit((h) => (h === code ? "" : h)), HIT_MS + 300);
              onDetectRef.current(code);
            }
          }
          // Laisse respirer le téléphone entre deux images.
          await new Promise((r) => window.setTimeout(r, det ? 120 : 40));
        }
      } catch (e) {
        if (stopped) return;
        const name = e instanceof Error ? e.name : "";
        setDenied(name === "NotAllowedError" || name === "SecurityError");
        setError(name === "NotAllowedError" || name === "SecurityError"
          ? "l'accès à la caméra a été refusé."
          : name === "NotFoundError" || name === "OverconstrainedError" ? "aucune caméra trouvée sur cet appareil."
          : name === "NotReadableError" ? "la caméra est utilisée par une autre application. Fermez-la puis réessayez."
          : e instanceof Error ? e.message : "caméra indisponible.");
      }
    })();

    return () => {
      stopped = true;
      window.clearTimeout(clearTimer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [attempt]);

  if (error) return (
    <div className={`rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 ${className}`}>
      <p className="font-semibold">Caméra : {error}</p>
      {denied && <p className="mt-1 text-[13px] text-red-700">
        Appuyez sur « Autoriser la caméra » puis acceptez la demande du téléphone. Si aucune demande n&apos;apparaît,
        ouvrez Paramètres du téléphone → Applications → Standa (ou votre navigateur) → Autorisations → Caméra → Autoriser.
      </p>}
      <button type="button" onClick={() => { setError(""); setDenied(false); setReady(false); setAttempt((n) => n + 1); }}
        className="mt-3 h-10 rounded-lg bg-red-700 px-4 text-[13px] font-bold text-white">
        {denied ? "Autoriser la caméra" : "Réessayer"}
      </button>
    </div>
  );

  return (
    <div className={`relative aspect-video w-full overflow-hidden rounded-xl bg-black ${className}`}>
      <video ref={videoRef} muted playsInline className="absolute inset-0 h-full w-full object-cover" />
      <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full object-cover" />
      {/* Viseur : blanc en attente, vert dès qu'un code est lu. */}
      <div aria-hidden="true" className={`pointer-events-none absolute left-1/2 top-1/2 h-[46%] w-[78%] -translate-x-1/2 -translate-y-1/2 rounded-2xl border-[3px] transition-colors duration-100 ${hit ? "border-[#22c55e] shadow-[0_0_0_9999px_rgba(0,0,0,.25),0_0_24px_rgba(34,197,94,.9)]" : "border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,.25)]"}`} />
      {!hit && ready && <span aria-hidden="true" className="scan-laser pointer-events-none absolute left-[13%] right-[13%] top-1/2 h-0.5 bg-red-500/80" />}
      <p role="status" aria-live="polite" className={`absolute inset-x-0 bottom-3 mx-auto w-fit max-w-[90%] truncate rounded-full px-3 py-1 text-[13px] font-semibold ${hit ? "bg-[#16a34a] text-white" : "bg-black/55 text-white/90"}`}>
        {hit ? `✓ ${hit}` : ready ? "Placez le code dans le cadre" : "Ouverture de la caméra…"}
      </p>
    </div>
  );
}
