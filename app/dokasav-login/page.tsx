"use client";

import StaffLogin from "@/components/StaffLogin";

/** Porte d'entrée du partenaire Dokasav (gestion de ses propres clients). */
export default function DokasavLoginPage() {
  return (
    <StaffLogin
      title="Espace Dokasav"
      subtitle="Accès réservé à Dokasav Sèvis ak Boutik"
      destination="/espace-dokasav"
      requiredRole="dokasav"
    />
  );
}
