import type { ReactNode } from "react";

/** En-tête d'une page de l'administration : titre, nombre éventuel, actions. */
export default function PageHeader({ title, count, before, children }: {
  title: ReactNode;
  count?: ReactNode;
  /** Ligne au-dessus du titre (lien retour, date…). */
  before?: ReactNode;
  /** Boutons à droite. */
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        {before && <div className="mb-1.5 text-sm text-[#667085]">{before}</div>}
        <h1 className="h-page">
          {title}
          {count !== undefined && count !== null && <span className="ml-2 font-medium text-[#667085]">{count}</span>}
        </h1>
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}
