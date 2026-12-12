-- STANDA COMMERCIAL · BON DE REMISE POU KLIYAN DOKASAV NAN AJANS OKAP AK TROU DU NORD
-- ═══════════════════════════════════════════════════════════════════════════════════
-- Depi 20261107/20261111, kliyan Ergens yo (Dokasav, Blic Express, kliyan Dokasav)
-- pa t janm gen bon de remise. Kounye a, ajans retrè Cap-Haïtien ak Trou du Nord
-- resevwa koli kliyan Dokasav yo menm jan ak koli Standa yo.
--
-- Règ :
--   · kliyan Standa            → bon de remise kòm avan (pa chanje) ;
--   · kliyan Ergens Cap-Haïtien / Trou du Nord → bon de remise, SÈLMAN pou Conduce
--     ki antre apre app_settings.ergens_bon_remise_since (ansyen koli yo pa touche) ;
--   · kliyan Ergens lòt vil    → toujou san bon.

insert into app_settings (key, value)
values ('ergens_bon_remise_since', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
on conflict (key) do nothing;

create or replace function public.ergens_bon_allowed(p_code text, p_name text, p_ville text, p_conduce_created timestamptz)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_since timestamptz;
begin
  if not public.is_ergens_customer(p_code, p_name) then return true; end if;
  if not (coalesce(p_ville, '') ~* '^cap[- ]*ha' or coalesce(p_ville, '') ~* '^trou[- ]*du[- ]*nord') then
    return false;
  end if;
  select value::timestamptz into v_since from app_settings where key = 'ergens_bon_remise_since';
  return v_since is not null and p_conduce_created is not null and p_conduce_created >= v_since;
exception when others then
  return false;
end;
$$;
revoke all on function public.ergens_bon_allowed(text, text, text, timestamptz) from public, anon;
grant execute on function public.ergens_bon_allowed(text, text, text, timestamptz) to authenticated, service_role;

create or replace function public.create_bons_remise_for_conduce_internal(p_conduce_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_central text;
  v_city record;
  v_bon uuid;
  v_number text;
  v_out jsonb := '[]'::jsonb;
begin
  if p_conduce_id is null then return v_out; end if;
  perform pg_advisory_xact_lock(hashtext('auto_create_bons_remise'));

  select upper(trim(coalesce(value, ''))) into v_central from app_settings where key = 'central_account_code';
  v_central := coalesce(v_central, '');

  for v_city in
    select v.name as ville_name, array_agg(p.id) as package_ids, count(*)::int as package_count
    from packages p
    join conduces c on c.id = p.conduce_id
    join clients cl on cl.customer_code = p.customer_code
    join villes v on v.id = cl.ville_id
    where p.conduce_id = p_conduce_id
      and p.bon_remise_id is null
      and coalesce(p.archived, false) = false
      and p.status <> 'Livré'
      and (v_central = '' or upper(trim(coalesce(p.customer_code, ''))) <> v_central)
      and public.ergens_bon_allowed(p.customer_code, p.customer_name, v.name, c.created_at)
    group by v.name
    order by v.name
  loop
    v_number := 'BR-' || right((extract(epoch from clock_timestamp()) * 1000)::bigint::text, 8)
      || '-' || upper(substr(md5(random()::text), 1, 6));
    insert into bons_remise (bon_number, destination, package_count, conduce_count, created_by)
    values (v_number, v_city.ville_name, v_city.package_count, 1, 'Système (import Conduce)')
    returning id into v_bon;

    update packages set bon_remise_id = v_bon
    where id = any(v_city.package_ids) and bon_remise_id is null;

    insert into bon_remise_conduces (bon_remise_id, conduce_id) values (v_bon, p_conduce_id)
    on conflict do nothing;

    v_out := v_out || jsonb_build_object('id', v_bon, 'bon_number', v_number,
      'destination', v_city.ville_name, 'package_count', v_city.package_count);
  end loop;

  if jsonb_array_length(v_out) > 0 then
    insert into journal (user_name, action, details, package_ref, customer_code)
    select 'Système', 'Bon de remise automatique',
      jsonb_array_length(v_out) || ' Bon(s) de remise créé(s) pour la Conduce ' || c.conduce_number || ', un par ville', '', ''
    from conduces c where c.id = p_conduce_id;
  end if;
  return v_out;
end;
$$;

create or replace function public.auto_create_bons_remise()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_since timestamptz;
  v_central text;
  v_city record;
  v_bon uuid;
  v_created integer := 0;
begin
  if not pg_try_advisory_xact_lock(hashtext('auto_create_bons_remise')) then
    return 0;
  end if;

  select value::timestamptz into v_since from app_settings where key = 'auto_bon_remise_since';
  if v_since is null then return 0; end if;

  select upper(trim(coalesce(value, ''))) into v_central from app_settings where key = 'central_account_code';
  v_central := coalesce(v_central, '');

  if exists (select 1 from conduces where created_at > now() - interval '1 hour') then
    return 0;
  end if;

  if exists (
    select 1 from conduces c
    where c.created_at >= v_since
      and c.created_at > now() - interval '48 hours'
      and not exists (select 1 from packages p where p.conduce_id = c.id)
  ) then
    return 0;
  end if;

  create temporary table tmp_auto_bon on commit drop as
  select p.id as package_id, p.conduce_id, v.name as ville_name, p.status_changed_at
  from packages p
  join conduces c on c.id = p.conduce_id
  join clients cl on cl.customer_code = p.customer_code
  join villes v on v.id = cl.ville_id
  where c.created_at >= v_since
    and c.created_at > now() - interval '30 days'
    and p.bon_remise_id is null
    and coalesce(p.archived, false) = false
    and p.status <> 'Livré'
    and (v_central = '' or upper(trim(coalesce(p.customer_code, ''))) <> v_central)
    and public.ergens_bon_allowed(p.customer_code, p.customer_name, v.name, c.created_at);

  if exists (select 1 from tmp_auto_bon where status_changed_at > now() - interval '10 minutes') then
    return 0;
  end if;

  for v_city in
    select ville_name, count(*)::int as package_count, count(distinct conduce_id)::int as conduce_count
    from tmp_auto_bon group by ville_name order by ville_name
  loop
    insert into bons_remise (bon_number, destination, package_count, conduce_count, created_by)
    values (
      'BR-' || right((extract(epoch from clock_timestamp()) * 1000)::bigint::text, 8)
        || '-' || upper(substr(md5(random()::text), 1, 6)),
      v_city.ville_name, v_city.package_count, v_city.conduce_count, 'Système (automatique)'
    )
    returning id into v_bon;

    update packages set bon_remise_id = v_bon
    where id in (select package_id from tmp_auto_bon where ville_name = v_city.ville_name)
      and bon_remise_id is null;

    insert into bon_remise_conduces (bon_remise_id, conduce_id)
    select distinct v_bon, conduce_id from tmp_auto_bon where ville_name = v_city.ville_name;

    v_created := v_created + 1;
  end loop;

  if v_created > 0 then
    insert into journal (user_name, action, details, package_ref, customer_code)
    values ('Système', 'Bon de remise automatique',
      v_created || ' Bon(s) de remise créé(s) automatiquement, un par ville', '', '');
  end if;

  return v_created;
end;
$$;
