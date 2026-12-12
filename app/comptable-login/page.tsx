"use client";

import StaffLogin from "@/components/StaffLogin";

/** Porte d'entrée du comptable (rapports Standa / Dokasav, dépenses). */
export default function ComptableLoginPage() {
  return (
    <StaffLogin
      title="Comptabilité"
      subtitle="Accès réservé au service comptable Standa Commercial"
      destination="/comptabilite"
      requiredRole="comptable"
    />
  );
}
