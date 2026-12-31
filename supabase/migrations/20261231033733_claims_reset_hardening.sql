-- Réclamations et remises à zéro : renforcement (suite de 20261231025906).
-- 1) claims_fill : date de création fixée par le serveur, numéro de suivi sans
--    espaces, au plus 20 réclamations ouvertes par client.
-- 2) report_resets : une seule remise à zéro par période (deux clics simultanés
--    ne peuvent pas enregistrer deux fois la même période).

create or replace function public.claims_fill()
returns trigger
language plpgsql
security definer
set search_path = public
as $fn$
begin
  if tg_op = 'INSERT' then
    if (select count(*) from public.claims k
         where k.customer_code = new.customer_code and k.status in ('En attente', 'Créée')) >= 20 then
      raise exception 'Trop de réclamations ouvertes pour ce client.' using errcode = 'P0001';
    end if;
    select btrim(coalesce(c.fullname, '') || ' ' || coalesce(c.surname, '')),
           coalesce(nullif(v.name, ''), c.city, '')
      into new.customer_name, new.ville
      from public.clients c
      left join public.villes v on v.id = c.ville_id
     where c.customer_code = new.customer_code
     limit 1;
    new.customer_name := coalesce(new.customer_name, '');
    new.ville := coalesce(new.ville, '');
    new.tracking_number := upper(regexp_replace(new.tracking_number, '\s+', '', 'g'));
    new.product_description := btrim(new.product_description);
    new.created_at := now();
  end if;
  new.updated_at := now();
  return new;
end
$fn$;
revoke all on function public.claims_fill() from public;

create unique index if not exists report_resets_one_per_period
  on public.report_resets (scope, coalesce(period_start, '-infinity'::timestamptz));
