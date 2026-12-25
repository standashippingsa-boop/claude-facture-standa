-- STANDA COMMERCIAL — Compte partenaire « dokasav »
--
-- Dokasav Sèvis ak Boutik gère ses propres clients dans le système STANDA.
-- Le rôle `dokasav` n'entre PAS dans is_staff() : il ne lit rien directement
-- depuis le navigateur (aucune politique RLS). Tout passe par
-- /api/dokasav-portal (clé service), qui vérifie à chaque action que le
-- client figure dans app_settings.mcpack_ergens_codes (liste Dokasav / Blic).
-- Un client créé par ce compte est ajouté automatiquement à cette liste.

begin;

alter table public.staff drop constraint if exists staff_role_check;
alter table public.staff add constraint staff_role_check
  check (role = any (array['admin','employe','agent_retrait','agent_reception','comptable','dokasav']));

commit;
