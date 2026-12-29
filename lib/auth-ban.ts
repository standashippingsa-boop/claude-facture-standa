/**
 * Compte bloqué (Supabase Auth `banned_until` dans le futur) : la connexion et le
 * renouvellement de session sont déjà refusés par Supabase, mais un jeton déjà
 * délivré reste valable jusqu'à son expiration. Les routes serveur le refusent
 * donc elles-mêmes, tout de suite.
 */
export function isBannedUser(user: { banned_until?: string | null } | null | undefined): boolean {
  const until = Date.parse(String(user?.banned_until ?? ""));
  return Number.isFinite(until) && until > Date.now();
}
