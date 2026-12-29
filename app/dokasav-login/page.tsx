"use client";

import StaffLogin from "@/components/StaffLogin";
import { DOKASAV_LOGO_LIGHT } from "@/lib/invoice-brand";

/** Porte d'entrée du partenaire Dokasav (gestion de ses propres clients). */
export default function DokasavLoginPage() {
  return (
    <StaffLogin
      title="Espace Dokasav"
      subtitle="Accès réservé à Dokasav Sèvis ak Boutik"
      destination="/espace-dokasav"
      requiredRole="dokasav"
      logo={{ src: DOKASAV_LOGO_LIGHT, alt: "Dokasav Sèvis ak Boutik" }}
    />
  );
}
