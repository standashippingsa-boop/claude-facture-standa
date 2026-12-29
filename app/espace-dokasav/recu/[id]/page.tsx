"use client";

import { useParams } from "next/navigation";
import PaymentReceiptPage from "@/components/PaymentReceiptPage";

/** Reçu de paiement d'un client Dokasav (le serveur refuse tout autre client). */
export default function DokasavPaymentReceiptPage() {
  const params = useParams<{ id: string }>();
  return <PaymentReceiptPage paymentId={String(params.id ?? "")} backHref="/espace-dokasav" />;
}
