"use client";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { LogOut, X } from "@/components/icons";
import { supabase } from "@/lib/supabase";
import ThemeToggle from "@/components/ThemeToggle";
import Logo from "@/components/Logo";
import { getPendingRetraitsCount } from "@/lib/db";
import { Staff } from "@/lib/types";
import { isAdminOnlyPath } from "@/lib/access";
import StaffNotifications from "./StaffNotifications";
import { useSectionBadges } from "@/lib/section-badges";

type NavItem = { href: string; label: string };

/** Barre principale : les opérations de tous les jours. */
const MAIN: NavItem[] = [
  { href: "/dashboard", label: "Tableau de bord" },
  { href: "/packages", label: "Expéditions" },
  { href: "/arrivages", label: "Arrivées" },
  { href: "/conduces", label: "Manifestes" },
  { href: "/clients", label: "Clients" },
  { href: "/invoices", label: "Facturation" },
  { href: "/retraits", label: "Livraisons" },
  { href: "/rapports-financiers", label: "Encaissements" },
  { href: "/points-retrait", label: "Agences" }
];

/** Menu « Plus ». */
const MORE: NavItem[] = [
  { href: "/comptabilite", label: "Comptabilité" },
  { href: "/bon-remise", label: "Bordereaux de livraison" },
  { href: "/historique", label: "Colis livrés" },
  { href: "/sync", label: "Synchronisation MCPACK" },
  { href: "/journal", label: "Journal" },
  { href: "/affiliates", label: "Affiliation" },
  { href: "/annonces", label: "Annonces" },
  { href: "/reviews", label: "Avis clients" },
  { href: "/challenge", label: "Challenge de Noël" },
  { href: "/settings", label: "Paramètres" }
];

const isActive = (path: string, href: string) => path === href || path.startsWith(href + "/");

function Count({ n, tone = "red" }: { n: number; tone?: "red" | "amber" }) {
  if (n <= 0) return null;
  return (
    <span className={`ml-1.5 inline-grid h-[18px] min-w-[18px] place-items-center rounded-md px-1 text-[11px] font-semibold ${
      tone === "amber" ? "bg-amber-100 text-amber-800" : "bg-red-600 text-white"}`}>
      {n > 99 ? "99+" : n}
    </span>
  );
}

/**
 * Navigation du personnel : barre horizontale en haut (grand écran),
 * panneau latéral ouvert par le bouton menu (tablette, téléphone).
 */
export default function Sidebar({ staff, open = false, onOpen, onClose }: { staff?: Staff | null; open?: boolean; onOpen?: () => void; onClose?: () => void }) {
  const path = usePathname();
  const router = useRouter();
  const logout = async () => { await supabase.auth.signOut(); router.replace("/admin-login"); };
  const isAdmin = staff?.role === "admin";
  const badges = useSectionBadges(staff, path);
  const { data: pendingRetraits = 0 } = useQuery({
    queryKey: ["pending-retraits-count"],
    queryFn: getPendingRetraitsCount,
    refetchInterval: 30_000,
  });

  const allowed = (items: NavItem[]) => items.filter((i) => isAdmin || !isAdminOnlyPath(i.href));
  const main = allowed(MAIN);
  const more = allowed(MORE);
  const count = (href: string) => (href === "/retraits" ? pendingRetraits : isActive(path, href) ? 0 : badges[href] ?? 0);
  const moreActive = more.some((i) => isActive(path, i.href));
  const moreCount = more.reduce((s, i) => s + count(i.href), 0);

  const [moreOpen, setMoreOpen] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const userRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setMoreOpen(false); setUserOpen(false); }, [path]);
  useEffect(() => {
    if (!moreOpen && !userOpen) return;
    const close = (e: MouseEvent) => {
      if (moreRef.current?.contains(e.target as Node) || userRef.current?.contains(e.target as Node)) return;
      setMoreOpen(false); setUserOpen(false);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { setMoreOpen(false); setUserOpen(false); } };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); };
  }, [moreOpen, userOpen]);

  return (
    <>
      <header className="staff-topbar sticky top-0 z-40 border-b border-[#e4e7ee] bg-white">
        <div className="flex min-h-16 items-center gap-5 px-4 sm:px-6 lg:px-8">
          <button type="button" onClick={onOpen} aria-label="Ouvrir le menu"
            className="grid h-10 w-10 place-items-center rounded-[10px] border border-[#d0d5dd] text-[#344054] xl:hidden">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="4" y1="7" x2="20" y2="7" /><line x1="4" y1="12" x2="20" y2="12" /><line x1="4" y1="17" x2="20" y2="17" /></svg>
          </button>
          <Link href="/dashboard" className="text-[17px] font-bold tracking-[.04em] text-navy">STANDA</Link>

          <nav aria-label="Menu principal" className="hidden items-center gap-4 text-sm xl:flex 2xl:gap-6">
            {main.map((i) => {
              const active = isActive(path, i.href);
              return (
                <Link key={i.href} href={i.href} aria-current={active ? "page" : undefined}
                  className={`relative whitespace-nowrap py-[21px] transition-colors ${active ? "font-semibold text-ink" : "font-medium text-[#667085] hover:text-ink"}`}>
                  {i.label}
                  <Count n={count(i.href)} tone={i.href === "/retraits" ? "amber" : "red"} />
                  {active && <span className="staff-navline absolute inset-x-0 -bottom-px h-0.5 bg-navy" />}
                </Link>
              );
            })}
            {more.length > 0 && (
              <div ref={moreRef} className="relative">
                <button type="button" onClick={() => setMoreOpen((v) => !v)} aria-expanded={moreOpen}
                  className={`py-[21px] ${moreActive ? "font-semibold text-ink" : "font-medium text-[#667085] hover:text-ink"}`}>
                  Plus <span aria-hidden="true">▾</span><Count n={moreCount} />
                </button>
                {moreOpen && (
                  <div className="staff-drop absolute right-0 top-[60px] z-50 grid w-64 rounded-xl border border-[#e4e7ee] bg-white p-1.5 shadow-[0_16px_32px_-12px_rgba(16,24,40,.22)]">
                    {more.map((i) => (
                      <Link key={i.href} href={i.href}
                        className={`flex items-center justify-between rounded-lg px-3 py-2.5 text-sm hover:bg-[#f4f6fa] ${isActive(path, i.href) ? "font-semibold text-ink" : "text-[#344054]"}`}>
                        {i.label}<Count n={count(i.href)} />
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            )}
          </nav>

          <span className="flex-1" />
          <StaffNotifications variant="bar" />
          <div ref={userRef} className="relative">
            <button type="button" onClick={() => setUserOpen((v) => !v)} aria-expanded={userOpen} aria-label="Compte"
              title={staff?.prenom || staff?.username || "Compte"}
              className="grid h-9 w-9 place-items-center overflow-hidden rounded-full border border-[#d0d5dd] bg-white p-0.5 text-navy"><Logo size={30} rounded="rounded-full" /></button>
            {userOpen && (
              <div className="staff-drop absolute right-0 top-12 z-50 w-60 rounded-xl border border-[#e4e7ee] bg-white p-1.5 shadow-[0_16px_32px_-12px_rgba(16,24,40,.22)]">
                <div className="px-3 py-2.5">
                  <p className="truncate text-sm font-semibold text-ink">{staff?.prenom || staff?.username || "·"}</p>
                  <p className="text-[13px] text-[#667085]">{isAdmin ? "Administrateur" : "Employé"}</p>
                </div>
                <ThemeToggle withLabel className="w-full rounded-lg px-3 py-2.5 text-sm text-[#344054] hover:bg-[#f4f6fa]" />
                <button type="button" onClick={logout} className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-[#344054] hover:bg-[#f4f6fa]">
                  <LogOut size={18} /> Déconnexion
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Tablette et téléphone : panneau latéral. */}
      {open && <div className="fixed inset-0 z-40 bg-black/40 xl:hidden" onClick={onClose} aria-hidden="true" />}
      <aside aria-label="Menu" className={`fixed inset-y-0 left-0 z-50 flex w-72 flex-col overflow-y-auto bg-white shadow-xl transition-transform duration-200 xl:hidden ${open ? "translate-x-0" : "-translate-x-full"}`}>
        <div className="flex h-16 items-center justify-between border-b border-[#e4e7ee] px-5">
          <span className="text-[17px] font-bold tracking-[.04em] text-navy">STANDA</span>
          <button type="button" onClick={onClose} aria-label="Fermer le menu" className="grid h-9 w-9 place-items-center rounded-lg text-[#475467] hover:bg-[#f4f6fa]"><X size={18} /></button>
        </div>
        <nav className="grid gap-0.5 p-3 text-[15px]">
          {[...main, ...more].map((i, n) => {
            const active = isActive(path, i.href);
            return (
              <Link key={i.href} href={i.href}
                className={`flex items-center justify-between rounded-lg px-3 py-2.5 ${n === main.length ? "mt-3 border-t border-[#eef0f4] pt-4" : ""} ${active ? "bg-[#eef2f9] font-semibold text-navy" : "text-[#344054] hover:bg-[#f4f6fa]"}`}>
                {i.label}<Count n={count(i.href)} tone={i.href === "/retraits" ? "amber" : "red"} />
              </Link>
            );
          })}
        </nav>
      </aside>
    </>
  );
}
