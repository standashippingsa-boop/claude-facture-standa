import { supabase } from "./supabase";

/**
 * RÉCLAMATIONS DES CLIENTS
 * ════════════════════════
 * Le client signale un colis (numéro de suivi, description du produit,
 * transporteur facultatif). Il reste « En attente » jusqu'à ce que l'équipe
 * ouvre la réclamation auprès du transporteur (« Créée ») ; elle finit
 * « Résolue » ou « Refusée ». Chaque changement fait apparaître une
 * notification dans l'espace client (clé = id + statut).
 *
 * Table `claims` (migration 20261231025906) : le client crée SA réclamation
 * (RLS), le personnel la traite. Les clients Dokasav sont aussi traités depuis
 * l'espace Dokasav (/api/dokasav-portal, clé service).
 */
export type ClaimStatus = "En attente" | "Créée" | "Résolue" | "Refusée";
export const CLAIM_STATUSES: ClaimStatus[] = ["En attente", "Créée", "Résolue", "Refusée"];
/** Réclamation encore suivie (une seule par colis et par client). */
export const claimIsOpen = (status: string) => status === "En attente" || status === "Créée";

export interface Claim {
  id: string;
  customer_code: string;
  customer_name: string;
  ville: string;
  tracking_number: string;
  product_description: string;
  carrier: string;
  status: ClaimStatus;
  staff_note: string;
  handled_by: string;
  handled_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Transporteurs les plus courants (logos dans public/carriers). */
export const CARRIERS: Array<{ key: string; name: string; logo?: string }> = [
  { key: "amazon", name: "Amazon", logo: "/carriers/amazon.svg" },
  { key: "usps", name: "USPS", logo: "/carriers/usps.svg" },
  { key: "ups", name: "UPS", logo: "/carriers/ups.svg" },
  { key: "fedex", name: "FedEx", logo: "/carriers/fedex.svg" },
  { key: "dhl", name: "DHL", logo: "/carriers/dhl.svg" },
  { key: "ontrac", name: "OnTrac", logo: "/carriers/ontrac.svg" },
  { key: "veho", name: "Veho", logo: "/carriers/veho.svg" },
  { key: "uniuni", name: "UniUni", logo: "/carriers/uniuni.svg" },
  { key: "autre", name: "Autre" }
];
export const carrierName = (key: string) => CARRIERS.find((carrier) => carrier.key === key)?.name ?? (key || "");

/** Texte que le client voit pour chaque statut. */
export function claimStatusText(claim: Pick<Claim, "status">): string {
  switch (claim.status) {
    case "Créée": return "Votre réclamation a été ouverte auprès du transporteur.";
    case "Résolue": return "Votre réclamation est résolue.";
    case "Refusée": return "Votre réclamation n'a pas pu aboutir.";
    default: return "Notre équipe examine votre réclamation.";
  }
}

const cleanRow = (row: Record<string, unknown>) => row as unknown as Claim;

/** Client : envoie une réclamation (nom et ville sont recopiés par la base). */
export async function createClaim(input: { customer_code: string; tracking_number: string; product_description: string; carrier: string }): Promise<void> {
  const { error } = await supabase.from("claims").insert({
    customer_code: input.customer_code,
    tracking_number: input.tracking_number.replace(/\s+/g, "").toUpperCase().slice(0, 80),
    product_description: input.product_description.trim().slice(0, 600),
    carrier: input.carrier.slice(0, 40),
    status: "En attente"
  });
  if (error) {
    if (error.code === "23505") throw new Error("Une réclamation est déjà ouverte pour ce numéro de suivi.");
    if (error.code === "23514") throw new Error("Vérifiez le numéro de suivi et la description du produit.");
    if (error.code === "P0001") throw new Error("Vous avez déjà beaucoup de réclamations ouvertes. Attendez la réponse de l’équipe.");
    throw error;
  }
}

/** Client : ses réclamations, la plus récente d'abord. */
export async function getClientClaims(code: string): Promise<Claim[]> {
  if (!code) return [];
  const { data, error } = await supabase.from("claims").select("*").eq("customer_code", code).order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map(cleanRow);
}

/** Personnel : toutes les réclamations (page par page : Supabase rend 1 000 lignes au plus). */
export async function getClaims(): Promise<Claim[]> {
  const out: Claim[] = [];
  for (let from = 0; from < 20_000; from += 1000) {
    const { data, error } = await supabase.from("claims").select("*").order("created_at", { ascending: false }).order("id").range(from, from + 999);
    if (error) throw error;
    out.push(...(data ?? []).map(cleanRow));
    if (!data || data.length < 1000) break;
  }
  return out;
}

/** Personnel : réclamations « En attente » seulement (tableau de bord). */
export async function getPendingClaims(): Promise<Claim[]> {
  const { data, error } = await supabase.from("claims").select("*").eq("status", "En attente").order("created_at", { ascending: false }).limit(200);
  if (error) throw error;
  return (data ?? []).map(cleanRow);
}

/** Personnel : nombre de réclamations « En attente » (pastille du menu). */
export async function getPendingClaimsCount(): Promise<number> {
  const { count, error } = await supabase.from("claims").select("id", { count: "exact", head: true }).eq("status", "En attente");
  if (error) throw error;
  return count ?? 0;
}

/** Personnel : change le statut (et le message laissé au client). */
export const CLAIM_CHANGED = "Cette réclamation vient d’être modifiée par quelqu’un d’autre. Actualisez la liste.";
/**
 * `expectedUpdatedAt` : version vue à l'écran. Si STANDA ou Dokasav a changé la
 * réclamation entre-temps, rien n'est écrasé (le message de l'autre reste).
 */
export async function setClaimStatus(id: string, status: ClaimStatus, note: string, handledBy: string, expectedUpdatedAt: string): Promise<Claim> {
  const { data, error } = await supabase.from("claims")
    .update({ status, staff_note: note.trim().slice(0, 600), handled_by: handledBy.slice(0, 120), handled_at: new Date().toISOString() })
    .eq("id", id).eq("updated_at", expectedUpdatedAt).select("*").maybeSingle();
  if (error) {
    if (error.code === "23505") throw new Error("Une autre réclamation est déjà ouverte pour ce colis.");
    throw error;
  }
  if (!data) throw new Error(CLAIM_CHANGED);
  return cleanRow(data);
}
