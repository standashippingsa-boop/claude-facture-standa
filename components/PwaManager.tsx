"use client";
import { useEffect, useLayoutEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { RefreshCw, X } from "@/components/icons";

const CLIENT_PWA_SCOPE = "/espace-client";
const AGENT_PWA_SCOPE = "/espace-remise";
const RECEPTION_PWA_SCOPE = "/reception";
const AFFILIATE_PWA_SCOPE = "/espace-affilie";

/**
 * PWA Manager — Standa Commercial (v3)
 * ════════════════════════════════════
 * Anrejistre service worker la epi asire kliyan an TOUJOU wè dènye vèsyon an.
 *
 * ⚠️ TWA TWOU KI TE FÈ KLIYAN YO RETE SOU ANSYEN VÈSYON
 * ─────────────────────────────────────────────────────
 *  1) NOU PA T JANM MANDE NAVIGATÈ A TCHEKE.
 *     `reg.update()` pa t janm rele. Yon navigatè tcheke pou kont li sèlman
 *     lè yon moun navige — men nan yon app enstale, moun rete sou menm paj
 *     la pandan jou. Yo pa t janm konnen yon nouvo vèsyon egziste.
 *     -> Kounye a nou tcheke: nan chajman, lè app la retounen an premye
 *        plan, epi chak 5 minit.
 *
 *  2) SCRIPT SW LA MENM TE KA SOTI NAN CACHE.
 *     San `updateViaCache: "none"`, navigatè a ka sèvi ak yon ansyen kopi
 *     /sw.js — donk li pa t menm wè gen yon nouvo vèsyon.
 *
 *  3) YON NOUVO VÈSYON TE KA RETE AP TANN SAN LIMIT.
 *     Li te bezwen yon tap sou yon bouton. Kounye a: si yon nouvo vèsyon
 *     DEJA ap tann lè paj la fèk chaje, nou aplike l TOU SWIT — yon moun
 *     ki fèk rafrechi pa gen travay an kou, donk pa gen risk.
 *
 * MIZAJOU OTOMATIK — SAN KLIYAN AN PEZE ANYEN (v3)
 * ────────────────────────────────────────────────
 * Lè yon nouvo vèsyon rive pandan app la louvri, nou PA tann yon tap ankò.
 * Nou aplike l poukont nou depi moman an SAN DANJE — sa vle di:
 *   • okenn fenèt modal ouvè (fakti, detay koli)
 *   • pèsonn pa ap tape nan yon chan
 *   • paj la vizib
 * Nou eseye chak 10 segond epi chak fwa moun nan retounen sou app la.
 *
 * Si apre 2 minit li poko janm san danje (yon fakti rete ouvè), nou montre
 * yon bando: se li ki chwazi lè. Nou pa janm efase travay yon moun.
 *
 * NÒT: ENSTALASYON app la jere pa <InstallGateway />.
 */
export default function PwaManager() {
  const pathname = usePathname();
  const [waitingSW, setWaitingSW] = useState<ServiceWorker | null>(null);
  // Espace client et espace de remise ont chacun leur propre scope : aucun
  // lien ni retour ne peut faire basculer une session dans l'autre espace.
  const isClientPwaPath = pathname === "/login"
    || pathname === "/inscription"
    || pathname === "/reset-password"
    || pathname === "/nouveau-mot-de-passe"
    || pathname === "/espace-client"
    || pathname.startsWith("/espace-client/");
  const isAgentPwaPath = pathname === "/point-retrait" || pathname === "/espace-remise" || pathname.startsWith("/espace-remise/");
  const isReceptionPwaPath = pathname === "/reception-login" || pathname === "/reception" || pathname.startsWith("/reception/");
  const isAffiliatePwaPath = pathname === "/espace-affilie" || pathname.startsWith("/espace-affilie/");
  const pwaScope = isClientPwaPath ? CLIENT_PWA_SCOPE
    : isAgentPwaPath ? AGENT_PWA_SCOPE
    : isReceptionPwaPath ? RECEPTION_PWA_SCOPE
    : isAffiliatePwaPath ? AFFILIATE_PWA_SCOPE
    : null;

  /**
   * Èske li san danje pou nou aplike mizajou a kounye a?
   * Aplike yon mizajou = rechaje paj la. Si yon moun ap ranpli yon fakti,
   * sa ta efase travay li.
   */
  const safeToApply = () => {
    if (document.visibilityState !== "visible") return false;
    if (document.querySelector(".fixed.inset-0")) return false;   // fenèt ouvè
    const el = document.activeElement as HTMLElement | null;
    const tag = el?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return false;
    return true;
  };

  /**
   * App la demare (React monte layout rasin lan). lib/asset-recovery.ts li siyal sa a:
   * apre l, yon fichye JS ki echwe (prechajman yon lyen, modil a la demann) pa janm
   * fè paj la rechaje; anvan l (20 s apre chajman), paj la konsidere kase.
   */
  useEffect(() => { (window as Window & { __standaBooted?: boolean }).__standaBooted = true; }, []);

  /** Changement de page sans rechargement : la taille d'écran est revérifiée (lib/screen-fit.ts). */
  useLayoutEffect(() => { (window as Window & { __standaFit?: () => void }).__standaFit?.(); }, [pathname]);

  /**
   * Ansyen SW sou tout sit la (scope « / ») : li te retire sèlman sou paj PWA yo
   * (espace client, remise, réception, affilié). Yon tablèt admin ki pa janm louvri
   * paj sa yo te ka kenbe l, epi li t ap entèsepte CSS/JS paj admin yo. Kounye a
   * nou retire l sou TOUT paj yo. Pa gen okenn SW aktyèl ki itilize scope « / ».
   */
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.getRegistrations()
      .then((regs) => Promise.all(regs.filter((r) => new URL(r.scope).pathname === "/").map((r) => r.unregister())))
      .catch(() => { /* SW pa disponib — anyen pou netwaye */ });
  }, []);

  /** Eseye aplike yon vèsyon k ap tann — an silans, depi li san danje. */
  useEffect(() => {
    if (!waitingSW) return;
    const apply = () => {
      if (!safeToApply()) return false;
      waitingSW.postMessage("SKIP_WAITING");
      return true;
    };
    if (apply()) return;

    const timer = setInterval(() => { if (apply()) clearInterval(timer); }, 10000);
    const onVisible = () => { if (apply()) clearInterval(timer); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);

    // Apre 2 minit san okazyon, nou sispann eseye epi bando a rete vizib.
    const stop = setTimeout(() => clearInterval(timer), 120000);
    return () => {
      clearInterval(timer); clearTimeout(stop);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [waitingSW]);

  useEffect(() => {
    if (!pwaScope) return;
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;

    /**
     * ⚠️ DÈV: OKENN SERVICE WORKER.
     * ────────────────────────────
     * An pwodiksyon, fichye /_next/static/ yo gen yon anprent nan non yo
     * (chak build = yon nouvo non) donk SW la ka kache yo "cache-first" san
     * risk. An DÈV, menm fichye sa yo GEN MENM NON apre chak edisyon —
     * `/_next/static/chunks/app/accueil/page.js` pa janm chanje non. Si SW
     * la kenbe yo "cache-first", navigatè a kontinye egzekite ANSYEN JS
     * pandan `next dev` voye NOUVO HTML → hydration mismatch ki PA ka repare
     * ni lè w efase .next ni lè w rekòmanse sèvè a (pwazon an nan Cache
     * Storage navigatè a).
     *
     * Donk an dèv nou pa anrejistre SW la ditou, EPI nou dezenskri tout SW
     * ki deja la + efase cache yo, pou yon navigatè ki deja anpwazonnen
     * repare pou kont li. Yon sèl rechajman apre sa = pwòp.
     */
    if (process.env.NODE_ENV !== "production") {
      navigator.serviceWorker.getRegistrations().then(async (regs) => {
        if (regs.length === 0) return;
        await Promise.all(regs.map((r) => r.unregister()));
        if (typeof caches !== "undefined") {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
        if (!sessionStorage.getItem("standa-sw-cleared")) {
          sessionStorage.setItem("standa-sw-cleared", "1");
          window.location.reload();
        }
      }).catch(() => { /* pa grav — dèv sèlman */ });
      return;
    }

    let reg: ServiceWorkerRegistration | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    const register = async () => {
      try {
        // updateViaCache "none": script SW la pa janm soti nan cache HTTP
        // Ansyen vèsyon yo te gen yon SW sou tout sit la (/). Nou retire l
        // yon sèl fwa, epi nou kenbe nouvo a anba /espace-client sèlman.
        const registrations = await navigator.serviceWorker.getRegistrations();
        await Promise.all(registrations
          .filter((item) => new URL(item.scope).pathname === "/")
          .map((item) => item.unregister()));
        reg = await navigator.serviceWorker.register("/sw.js", {
          scope: pwaScope,
          updateViaCache: "none"
        });

        // Yon vèsyon DEJA ap tann lè paj la fèk chaje -> aplike l tou swit.
        // Moun nan fèk rafrechi: pa gen travay an kou pou pèdi.
        if (reg.waiting) { reg.waiting.postMessage("SKIP_WAITING"); return; }

        // Yon vèsyon ki rive PANDAN li ap travay -> mande l anvan.
        reg.addEventListener("updatefound", () => {
          const nw = reg?.installing;
          if (!nw) return;
          nw.addEventListener("statechange", () => {
            if (nw.state === "installed" && navigator.serviceWorker.controller) setWaitingSW(nw);
          });
        });

        check();
      } catch { /* SW pa disponib — app la travay kanmenm */ }
    };

    /** Mande navigatè a: èske gen yon nouvo vèsyon? */
    const check = () => { reg?.update().catch(() => { /* san rezo */ }); };

    // Au plus une vérification de version par minute, même si « focus » arrive en rafale.
    let lastCheck = 0;
    const onVisible = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastCheck < 60_000) return;
      lastCheck = Date.now();
      check();
    };

    if (document.readyState === "complete") register();
    else window.addEventListener("load", register);

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    timer = setInterval(check, 5 * 60 * 1000);   // chak 5 minit

    // Lè nouvo SW la pran kontwòl -> rechaje yon SÈL fwa
    let refreshing = false;
    const onCtrl = () => { if (!refreshing) { refreshing = true; window.location.reload(); } };
    navigator.serviceWorker.addEventListener("controllerchange", onCtrl);

    return () => {
      window.removeEventListener("load", register);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      if (timer) clearInterval(timer);
      navigator.serviceWorker.removeEventListener("controllerchange", onCtrl);
    };
  }, [pwaScope]);

  const doUpdate = () => {
    if (waitingSW) waitingSW.postMessage("SKIP_WAITING");
    setWaitingSW(null);
  };

  return (
    <>
      {waitingSW && (
        <div className="fixed bottom-4 inset-x-4 z-[60] mx-auto max-w-sm">
          <div className="bg-navy text-white rounded-2xl shadow-lift p-4 flex items-center gap-3">
            <RefreshCw size={18} className="shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold">Nouvelle version disponible</p>
              <p className="text-[11px] text-white/70">Mettez à jour pour obtenir les dernières améliorations.</p>
            </div>
            <button onClick={doUpdate}
              className="bg-white text-navy rounded-lg px-3 py-1.5 text-xs font-bold shrink-0">
              Mettre à jour
            </button>
            <button onClick={() => setWaitingSW(null)} className="text-white/60 shrink-0"><X size={16} /></button>
          </div>
        </div>
      )}
    </>
  );
}
