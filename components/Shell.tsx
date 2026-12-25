"use client";
import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import Sidebar from "./Sidebar";
import Loader from "./Loader";
import ScrollToTopButton from "./ScrollToTopButton";
import PortalHistoryBoundary from "./PortalHistoryBoundary";
import PublicPortalRedirect from "./PublicPortalRedirect";
import { whoAmI } from "@/lib/authx";
import { getAuthRealm, hasStoredSession } from "@/lib/supabase";
import { useUiStore } from "@/lib/ui-store";
import { Staff } from "@/lib/types";
import { isOffline, rememberedAgent } from "@/lib/reception-offline";
import { AppRole, isAccountingPath, isClientPath, isDokasavPath, isPublicPath, isPickupAgentPath, isReceptionAgentPath, resolveAccess } from "@/lib/access";

/**
 * SÉPARATION ADMINISTRATION / APP CLIENT : un membre du personnel déconnecté
 * (session expirée, onglet vidé…) sur une page de l'administration retourne à
 * SA porte de connexion, jamais sur la connexion client « Bon retour parmi
 * nous ». Un simple visiteur, lui, continue d'aller sur /login : l'adresse
 * de l'administration reste cachée au public.
 */
function staffGateFor(path: string, role: AppRole | null): string | null {
  if (role || isPublicPath(path) || isClientPath(path) || isPickupAgentPath(path) || isReceptionAgentPath(path)) return null;
  const realm = getAuthRealm();
  if (isAccountingPath(path) && (realm === "comptable" || (!realm && hasStoredSession("comptable")))) return "/comptable-login";
  if (isDokasavPath(path)) return "/dokasav-login";
  if (realm === "admin" || (!realm && hasStoredSession("admin"))) return "/admin-login";
  if (realm === "employe" || (!realm && hasStoredSession("employe"))) return "/employe";
  return null;
}

/**
 * Shell — CONTRÔLE D'ACCÈS CENTRALISÉ (RBAC)
 * ══════════════════════════════════════════════
 * Yon sèl kote ki deside aksè, ak lib/access.ts kòm sous verite:
 *   - Detekte wòl la: staff (admin/employe) oswa client.
 *   - resolveAccess() di si paj la otorize; sinon li redirije pwòpteman
 *     (kliyan -> /espace-client, employé sou paj admin -> /, elatriye).
 * Nou pa retire okenn gad ki egziste nan paj yo (defans an pwofondè).
 */
export default function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const [staff, setStaff] = useState<Staff | null>(null);
  const [role, setRole] = useState<AppRole | null>(null);
  const [ready, setReady] = useState(false);
  /** Panne passagère (réseau / Supabase) : on réessaie sans quitter la page. */
  const [offline, setOffline] = useState(false);
  const [failures, setFailures] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const menuOpen = useUiStore((s) => s.staffMenuOpen);
  const openMenu = useUiStore((s) => s.openStaffMenu);
  const closeMenu = useUiStore((s) => s.closeStaffMenu);
  // Changer de page ferme le menu (tablette, téléphone).
  useEffect(() => { closeMenu(); }, [path, closeMenu]);

  const publicPath = isPublicPath(path);

  useEffect(() => {
    if (publicPath) { setReady(true); return; }
    let cancelled = false;
    let retryTimer: number | undefined;
    (async () => {
      // Ajan resepsyon san entènèt: nou pa ka verifye wòl la sou sèvè a. Si
      // aparèy sa a te deja konekte kòm ajan resepsyon, ekran an louvri —
      // li montre sèlman kopi lokal la; tout anvwa ap tann rezo a (API a
      // toujou verifye sesyon an).
      if (isReceptionAgentPath(path) && rememberedAgent() !== null && await isOffline()) {
        if (cancelled) return;
        setStaff(null); setRole("agent_reception"); setReady(true);
        return;
      }
      // Staff, kliyan, pa konekte — oswa PANN. Yon pann pa janm voye moun
      // sou paj koneksyon an (se sa ki te fè ekran an flache ant /dashboard
      // ak /login san rete): nou eseye ankò pi ta, san deplase moun nan.
      const who = await whoAmI();
      if (cancelled) return;
      if (who.kind === "error") {
        // 5 s, 10 s, 20 s, 40 s, puis 60 s maximum entre deux essais.
        const delay = Math.min(60_000, 5_000 * 2 ** Math.min(failures, 4));
        setFailures((n) => n + 1);
        setOffline(true);
        retryTimer = window.setTimeout(() => { if (!cancelled) setAttempt((n) => n + 1); }, delay);
        return;
      }
      setOffline(false);
      setFailures(0);
      const st: Staff | null = who.kind === "staff" ? who.staff : null;
      const r: AppRole | null = who.kind === "staff" ? who.staff.role : who.kind === "client" ? "client" : null;
      const { allowed, redirect } = resolveAccess(path, r);
      if (!allowed && redirect) { router.replace(staffGateFor(path, r) ?? redirect); return; }
      setStaff(st); setRole(r); setReady(true);
    })();
    return () => { cancelled = true; window.clearTimeout(retryTimer); };
    // `failures` est lu au moment de l'essai ; seul `attempt` relance un essai.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publicPath, path, router, attempt]);

  if (publicPath) return <PublicPortalRedirect><main className="min-h-screen">{children}<ScrollToTopButton /></main></PublicPortalRedirect>;
  if (!ready && offline) {
    return (
      <main className="grid min-h-screen place-items-center bg-[#eef2f8] p-6 text-center text-navy">
        <div className="max-w-sm space-y-3">
          <Loader inline size={56} />
          <h1 className="text-lg font-bold">Connexion à la base impossible</h1>
          <p className="text-sm text-mute">Le serveur ne répond pas pour le moment. Nouvel essai automatique dans quelques secondes — vous restez connecté.</p>
          <button type="button" className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>Réessayer maintenant</button>
        </div>
      </main>
    );
  }
  if (!ready) return <Loader />;

  // Kliyan ak ajan remiz: chak gen pwòp entèfas mobil li, san sidebar staff.
  if (role === "client" || isClientPath(path)) {
    return <PortalHistoryBoundary realm="client" homePath="/espace-client"><main className="min-h-screen">{children}<ScrollToTopButton /></main></PortalHistoryBoundary>;
  }
  if (role === "agent_retrait" || isPickupAgentPath(path)) {
    return <PortalHistoryBoundary realm="agent_retrait" homePath="/espace-remise"><main className="min-h-screen">{children}<ScrollToTopButton /></main></PortalHistoryBoundary>;
  }
  // Comptable : son propre espace plein écran, sans menu administrateur.
  if (role === "comptable") {
    return <PortalHistoryBoundary realm="comptable" homePath="/comptabilite"><main className="min-h-screen">{children}<ScrollToTopButton /></main></PortalHistoryBoundary>;
  }
  // Partenaire Dokasav : son propre espace plein écran, sans menu de l'administration.
  if (role === "dokasav" || isDokasavPath(path)) {
    return <PortalHistoryBoundary realm="dokasav" homePath="/espace-dokasav"><main className="min-h-screen">{children}<ScrollToTopButton /></main></PortalHistoryBoundary>;
  }
  if (role === "agent_reception" || isReceptionAgentPath(path)) {
    return <PortalHistoryBoundary realm="agent_reception" homePath="/reception"><main className="min-h-screen">{children}<ScrollToTopButton /></main></PortalHistoryBoundary>;
  }

  // Personnel : barre de navigation en haut + contenu.
  return (
    <PortalHistoryBoundary realm={role === "employe" ? "employe" : "admin"} homePath="/dashboard"><div className="staff-app min-h-screen">
      <Sidebar staff={staff} open={menuOpen} onOpen={openMenu} onClose={closeMenu} />
      <main className="staff-main min-w-0 px-4 pb-10 pt-6 sm:px-6 lg:px-8 lg:pt-8">{children}<ScrollToTopButton /></main>
    </div></PortalHistoryBoundary>
  );
}
