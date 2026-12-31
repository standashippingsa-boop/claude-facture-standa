"use client";
import { AlertTriangle, BookOpen, Calculator, Clock, MapPin, Package, Receipt, Store, Warehouse, type IconComponent } from "@/components/icons";
import { WhatsAppIcon } from "@/components/site/BrandIcons";
import { cn } from "@/lib/cn";

export type ClientMenuTarget = "home" | "receptions" | "disponibles" | "colisFactures" | "retraits" | "historique" | "adresse" | "calc" | "infos" | "reclamations";

const PARCELS: Array<[ClientMenuTarget, string, IconComponent]> = [
  ["receptions", "Miami", Warehouse],
  ["disponibles", "Disponible", Package],
  ["colisFactures", "Facturé", Receipt],
  ["retraits", "Retrait", Store],
  ["historique", "Historique", Clock]
];
const TOOLS: Array<[ClientMenuTarget, string, IconComponent]> = [
  ["adresse", "Adresse", MapPin],
  ["calc", "Calcul", Calculator],
  ["infos", "Gid ak èd", BookOpen],
  ["reclamations", "Réclamations", AlertTriangle]
];

/**
 * Menu de gauche de l'espace client, sur tablette et ordinateur. Mêmes entrées, mêmes icônes et
 * mêmes nombres que l'accueil et la barre du bas, que le téléphone garde (app/espace-client/page.tsx).
 */
export default function ClientSideMenu({ active, counts, onGo, whatsappHref }: {
  active: string; counts: Partial<Record<ClientMenuTarget, number>>; onGo: (target: ClientMenuTarget) => void; whatsappHref: string;
}) {
  const row = "flex h-11 w-full items-center gap-3 rounded-xl px-3 text-left text-[14px] transition";
  const item = (to: ClientMenuTarget, label: string, icon: React.ReactNode) => {
    const on = active === to;
    const count = counts[to] ?? 0;
    return <button key={to} type="button" onClick={() => onGo(to)} aria-current={on ? "page" : undefined}
      className={cn(row, on ? "bg-navy font-bold text-white" : "font-medium text-slate-600 hover:bg-mist hover:text-navy")}>
      <span className={cn("grid w-5 shrink-0 place-items-center", on ? "text-white" : "text-slate-400")}>{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count > 0 && <span className={cn("shrink-0 text-[12px] font-bold tabular-nums", on ? "text-white/80" : "text-navy")}>{count}</span>}
    </button>;
  };
  return (
    <nav aria-label="Menu" className="client-side-menu hidden tab:block">
      <div className="rounded-2xl border border-line bg-white p-1.5">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {item("home", "Accueil", <img src="/logo.png" alt="" className="h-5 w-5 rounded bg-white object-contain" />)}
        <div className="my-1.5 border-t border-line" />
        {PARCELS.map(([to, label, Icon]) => item(to, label, <Icon size={18} />))}
        <div className="my-1.5 border-t border-line" />
        {TOOLS.map(([to, label, Icon]) => item(to, label, <Icon size={18} />))}
        <a href={whatsappHref} target="_blank" rel="noreferrer" className={cn(row, "font-medium text-slate-600 hover:bg-mist hover:text-navy")}>
          <span className="grid w-5 shrink-0 place-items-center text-slate-400"><WhatsAppIcon size={18} /></span>
          <span className="min-w-0 flex-1 truncate">WhatsApp</span>
        </a>
      </div>
    </nav>
  );
}
