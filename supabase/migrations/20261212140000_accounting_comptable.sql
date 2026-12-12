-- STANDA COMMERCIAL — Comptabilité (compte « comptable »)
--
-- 1. Nouveau rôle `comptable` : il n'entre PAS dans is_staff() — il ne lit
--    rien directement depuis le navigateur. Tout passe par /api/accounting
--    (clé service, rôle vérifié côté serveur).
-- 2. `accounting_expenses` : dépenses saisies sur un dossier de Conduce
--    (réception, administration) ou frais généraux (sans Conduce). Une
--    dépense de Conduce est répartie sur les colis de ce Conduce au poids,
--    et entre Standa et Dokasav selon les livres de chaque entité.
-- 3. Chaque paiement client enregistré prévient les comptables.

begin;

alter table public.staff drop constraint if exists staff_role_check;
alter table public.staff add constraint staff_role_check
  check (role = any (array['admin','employe','agent_retrait','agent_reception','comptable']));

create table if not exists public.accounting_expenses (
  id uuid primary key default gen_random_uuid(),
  conduce_id uuid references public.conduces(id) on delete set null,
  -- 'auto' = répartie Standa/Dokasav selon les livres; sinon entité imposée.
  entity text not null default 'auto' check (entity in ('auto','standa','dokasav')),
  category text not null default 'Autre',
  label text not null default '',
  amount numeric(14,2) not null check (amount > 0),
  currency text not null check (currency in ('USD','HTG')),
  exchange_rate_used numeric(12,4) not null default 0,
  amount_usd numeric(14,2) not null check (amount_usd >= 0),
  spent_on date not null default current_date,
  created_by_staff_id uuid references public.staff(id) on delete set null,
  created_by_name text not null default '',
  created_by_role text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists accounting_expenses_spent_idx on public.accounting_expenses (spent_on desc);
create index if not exists accounting_expenses_conduce_idx on public.accounting_expenses (conduce_id);

alter table public.accounting_expenses enable row level security;
-- Aucune politique navigateur : lecture/écriture seulement via /api/accounting.

-- ── Notifications « paiement client » pour les comptables ──
alter table public.staff_notifications drop constraint if exists staff_notifications_kind_check;
alter table public.staff_notifications add constraint staff_notifications_kind_check
  check (kind = any (array['agency_payment','bon_remise_created','affiliate_update','client_payment']));
alter table public.staff_notifications drop constraint if exists staff_notifications_check;
alter table public.staff_notifications add constraint staff_notifications_check check (
  (kind in ('agency_payment','client_payment') and source_invoice_payment_id is not null and source_bon_remise_id is null and source_affiliate_id is null)
  or (kind = 'bon_remise_created' and source_bon_remise_id is not null and source_invoice_payment_id is null and source_affiliate_id is null)
  or (kind = 'affiliate_update' and source_affiliate_id is not null and source_invoice_payment_id is null and source_bon_remise_id is null)
);

create or replace function public.queue_client_payment_notification()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  invoice_number_value text := '';
  customer_code_value text := '';
  customer_name_value text := '';
begin
  select coalesce(i.invoice_number, ''), coalesce(i.customer_code, ''), coalesce(i.customer_name, '')
    into invoice_number_value, customer_code_value, customer_name_value
  from public.invoices i
  where i.id = new.invoice_id;

  insert into public.staff_notifications (
    recipient_staff_id, source_invoice_payment_id, kind, title, message, href, event_key
  )
  select
    s.id,
    new.id,
    'client_payment',
    'Paiement client reçu',
    concat_ws(' · ',
      nullif(trim(concat_ws(' ', customer_code_value, nullif(customer_name_value, ''))), ''),
      nullif(invoice_number_value, ''),
      concat(coalesce(new.amount, 0), ' ', coalesce(new.currency, '')),
      nullif(coalesce(new.payment_method, ''), ''),
      nullif(trim(coalesce(new.received_by_name, '')), '')
    ),
    '/comptabilite',
    concat('client-payment:', new.id::text, ':staff:', s.id::text)
  from public.staff s
  where s.role = 'comptable'
  on conflict (event_key) do nothing;
  return new;
end;
$$;

revoke all on function public.queue_client_payment_notification() from public;

drop trigger if exists staff_notify_client_payment on public.invoice_payments;
create trigger staff_notify_client_payment
after insert on public.invoice_payments
for each row execute function public.queue_client_payment_notification();

commit;

notify pgrst, 'reload schema';
