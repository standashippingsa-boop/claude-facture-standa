-- Passage « client par client » de l'extension (v1.9) : un colis retrouvé sur la page Paquetes
-- d'un client MCPACK mais absent de STANDA est créé « Reçu à Miami » SANS notification client
-- (décision du 2026-12-11 : ce sont souvent d'anciens colis, ex. WR102600137259 du 7 juillet).
-- L'API marque ces colis avec mcpack_data.__standa_sweep = 'true'. Les étapes suivantes
-- (Disponible…) notifient normalement.

create or replace function public.packages_enqueue_notification()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_event text;
  v_code text := trim(coalesce(new.customer_code, ''));
  v_central text;
begin
  if new.status = 'Reçu à Miami' then v_event := 'recu_miami';
  elsif new.status = 'Disponible' then v_event := 'disponible';
  else return new;
  end if;
  if v_code = '' then return new; end if;
  -- Colis créé par le passage client par client : pas d'avis « Reçu à Miami ».
  if tg_op = 'INSERT' and v_event = 'recu_miami'
     and coalesce(new.mcpack_data->>'__standa_sweep', '') = 'true' then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and new.status is not distinct from old.status
     and trim(coalesce(old.customer_code, '')) <> '' then
    return new;
  end if;
  select upper(trim(coalesce(value, ''))) into v_central from public.app_settings where key = 'central_account_code';
  if upper(v_code) = coalesce(v_central, '') then return new; end if;

  insert into public.notification_outbox (package_id, customer_code, event)
  values (new.id, v_code, v_event)
  on conflict (package_id, event) do nothing;
  return new;
end;
$$;
