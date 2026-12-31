/**
 * Remise à zéro des rapports STANDA (côté navigateur).
 * Le calcul et l'écriture se font sur le serveur (/api/admin-report-reset) ;
 * la lecture de l'historique est réservée à l'administration (RLS is_admin).
 */
import { supabase } from "@/lib/supabase";

export type ResetTotals = {
  payments?: number; cash_usd?: number; cash_htg?: number; received_usd?: number;
  invoices?: number; invoiced_usd?: number; delivered?: number; balance_usd?: number;
};
export type ReportReset = { id: string; scope: "standa" | "ergens" | "dokasav"; period_start: string | null; reset_at: string; reset_by: string; totals: ResetTotals };

/** Ferme la période en cours du rapport STANDA ou Ergens. */
export async function resetStandaReport(scope: "standa" | "ergens", expectedStart: string | null): Promise<ReportReset> {
  const session = await supabase.auth.getSession();
  const token = session.data.session?.access_token ?? "";
  const response = await fetch("/api/admin-report-reset", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ scope, expected_start: expectedStart })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) throw new Error(result.reason || "Remise à zéro impossible.");
  return result.reset as ReportReset;
}

/** Dernières remises à zéro (vide pour un compte non administrateur). */
export async function getReportResets(scope: "standa" | "ergens", limit = 24): Promise<ReportReset[]> {
  const { data, error } = await supabase.from("report_resets").select("id, scope, period_start, reset_at, reset_by, totals")
    .eq("scope", scope).order("reset_at", { ascending: false }).limit(limit);
  if (error) return [];
  return (data ?? []) as ReportReset[];
}

const stamp = (value: string) => new Date(value).toLocaleString("fr-CA", { timeZone: "America/Port-au-Prince", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
export const resetDate = (value: string | null | undefined) => value ? stamp(value) : "";
export const periodLabel = (start: string | null | undefined) => start ? `depuis le ${stamp(start)}` : "depuis le début";
