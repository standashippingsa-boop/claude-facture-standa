-- STANDA COMMERCIAL — Réclamations des clients et remises à zéro des rapports
-- ════════════════════════════════════════════════════════════════════════════
-- 1) claims : le client signale un colis (numéro de suivi, description du produit,
--    transporteur facultatif). STANDA (et Dokasav pour ses clients, via
--    /api/dokasav-portal) suit la réclamation : En attente → Créée → Résolue / Refusée.
-- 2) report_resets : chaque « remise à zéro » d'un rapport ferme la période en
--    cours. Rien n'est supprimé : les paiements, factures, soldes et la caisse des
--    agences restent intacts ; le rapport repart simplement de cette date.

create table if not exists public.claims (
  id uuid primary key default gen_random_uuid(),
  customer_code text not null,
  customer_name text not null default '',
  ville text not null default '',
  tracking_number text not null check (char_length(btrim(tracking_number)) between 4 and 80),
  product_description text not null check (char_length(btrim(product_description)) between 3 and 600),
  carrier text not null default '' check (char_length(carrier) <= 40),
  status text not null default 'En attente' check (status in ('En attente', 'Créée', 'Résolue', 'Refusée')),
  staff_note text not null default '' check (char_length(staff_note) <= 600),
  handled_by text not null default '' check (char_length(handled_by) <= 120),
  handled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists claims_status_idx on public.claims (status, created_at desc);
create index if not exists claims_customer_idx on public.claims (customer_code, created_at desc);
-- Une seule réclamation ouverte par colis et par client.
create unique index if not exists claims_one_open_per_tracking
  on public.claims (customer_code, upper(btrim(tracking_number)))
  where status in ('En attente', 'Créée');

-- Nom et ville recopiés depuis la fiche client (jamais depuis le navigateur),
-- date de mise à jour tenue par la base.
create or replace function public.claims_fill()
returns trigger
language plpgsql
security definer
set search_path = public
as $fn$
begin
  if tg_op = 'INSERT' then
    select btrim(coalesce(c.fullname, '') || ' ' || coalesce(c.surname, '')),
           coalesce(nullif(v.name, ''), c.city, '')
      into new.customer_name, new.ville
      from public.clients c
      left join public.villes v on v.id = c.ville_id
     where c.customer_code = new.customer_code
     limit 1;
    new.customer_name := coalesce(new.customer_name, '');
    new.ville := coalesce(new.ville, '');
    new.tracking_number := upper(btrim(new.tracking_number));
    new.product_description := btrim(new.product_description);
  end if;
  new.updated_at := now();
  return new;
end
$fn$;
revoke all on function public.claims_fill() from public;
drop trigger if exists claims_fill on public.claims;
create trigger claims_fill before insert or update on public.claims
  for each row execute function public.claims_fill();

alter table public.claims enable row level security;

drop policy if exists "claims_select_staff" on public.claims;
create policy "claims_select_staff" on public.claims for select to authenticated
  using (public.is_staff());

drop policy if exists "claims_select_own" on public.claims;
create policy "claims_select_own" on public.claims for select to authenticated
  using (exists (select 1 from public.clients c where c.auth_user_id = auth.uid() and c.customer_code = claims.customer_code));

-- Le client crée SA réclamation, toujours « En attente », sans réponse ni traitement.
drop policy if exists "claims_insert_own" on public.claims;
create policy "claims_insert_own" on public.claims for insert to authenticated
  with check (
    exists (select 1 from public.clients c where c.auth_user_id = auth.uid() and c.customer_code = claims.customer_code)
    and status = 'En attente' and staff_note = '' and handled_by = '' and handled_at is null
  );

drop policy if exists "claims_update_staff" on public.claims;
create policy "claims_update_staff" on public.claims for update to authenticated
  using (public.is_staff()) with check (public.is_staff());

drop policy if exists "claims_delete_admin" on public.claims;
create policy "claims_delete_admin" on public.claims for delete to authenticated
  using (public.is_admin());

create table if not exists public.report_resets (
  id uuid primary key default gen_random_uuid(),
  scope text not null check (scope in ('standa', 'ergens', 'dokasav')),
  period_start timestamptz,
  reset_at timestamptz not null default now(),
  reset_by text not null default '',
  totals jsonb not null default '{}'::jsonb
);
create index if not exists report_resets_scope_idx on public.report_resets (scope, reset_at desc);
alter table public.report_resets enable row level security;
-- Lecture : administration seulement. Écriture : serveur (clé service) seulement.
drop policy if exists "report_resets_select_admin" on public.report_resets;
create policy "report_resets_select_admin" on public.report_resets for select to authenticated
  using (public.is_admin());
