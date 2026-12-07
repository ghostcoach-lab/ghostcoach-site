begin;

-- 1. Consent record: one row per click on the payment button, written BEFORE any money
--    or card step, so there is always evidence of exactly what the customer was shown.
create table public.checkout_consents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.users(id) on delete set null,
  stripe_customer_id text,
  flow text not null check (flow in ('trial', 'restart', 'lifetime')),
  plan text not null check (plan in ('builder', 'operator', 'lifetime')),
  terms_version text not null,
  disclosure_text text not null,
  immediate_performance boolean not null,
  price_display text,
  first_charge_date text,
  accepted_at timestamptz not null default now(),
  ip_address text,
  user_agent text,
  price_cents integer,
  currency text,
  trial_end timestamptz,
  copy_hash text,
  tax_cents integer,
  total_cents integer,
  billing_country text,
  vat_id_given boolean,
  setup_intent_id text,
  invoice_id text
);

create index checkout_consents_user_idx on public.checkout_consents (user_id, accepted_at);

comment on table public.checkout_consents is
  'Evidence of what a customer accepted at checkout: exact disclosure text and its SHA-256 hash, terms version, plan, price, trial end, time. user_id is set to null if the account is erased; the row is kept for legal evidence (confirm retention period with the accountant or lawyer).';

alter table public.checkout_consents enable row level security;
revoke all on table public.checkout_consents from public, anon, authenticated;
grant all on table public.checkout_consents to service_role;

-- 2. Lifetime founding-member spots. A spot is reserved for 30 minutes while the customer
--    pays, then marked paid. All changes take one advisory lock, so two people can never
--    take spot number 50 at the same time.
create table public.lifetime_spots (
  user_id uuid primary key references public.users(id) on delete cascade,
  status text not null check (status in ('reserved', 'paid')),
  payment_intent_id text,
  reserved_at timestamptz not null default now(),
  paid_at timestamptz
);

comment on table public.lifetime_spots is
  'Lifetime founding-member spots (limit 50). Seeded from existing paid lifetime users. A refunded customer keeps the spot until release_lifetime_spot is called for them.';

alter table public.lifetime_spots enable row level security;
revoke all on table public.lifetime_spots from public, anon, authenticated;
grant all on table public.lifetime_spots to service_role;

insert into public.lifetime_spots (user_id, status, paid_at)
select u.id, 'paid', now()
from public.users u
where u.plan::text = 'lifetime'
  and u.status::text not in ('pending', 'deleted')
on conflict (user_id) do nothing;

create function public.claim_lifetime_spot(
  p_user_id uuid,
  p_limit integer default 50
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  taken integer;
begin
  if p_user_id is null or p_limit is null or p_limit < 1 then
    raise exception 'invalid lifetime spot arguments' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('lifetime_spots', 0));

  if exists (
    select 1 from public.lifetime_spots where user_id = p_user_id and status = 'paid'
  ) then
    return true;
  end if;

  delete from public.lifetime_spots
  where status = 'reserved' and reserved_at < now() - interval '30 minutes';

  select count(*) into taken
  from public.lifetime_spots
  where user_id <> p_user_id;

  if taken >= p_limit then
    return false;
  end if;

  insert into public.lifetime_spots (user_id, status, reserved_at)
  values (p_user_id, 'reserved', now())
  on conflict (user_id) do update
    set status = 'reserved', reserved_at = now()
    where public.lifetime_spots.status = 'reserved';
  return true;
end;
$$;

create function public.confirm_lifetime_spot(
  p_user_id uuid,
  p_payment_intent_id text
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('lifetime_spots', 0));
  insert into public.lifetime_spots (user_id, status, payment_intent_id, paid_at)
  values (p_user_id, 'paid', p_payment_intent_id, now())
  on conflict (user_id) do update
    set status = 'paid', payment_intent_id = excluded.payment_intent_id, paid_at = now();
end;
$$;

create function public.release_lifetime_spot(p_user_id uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('lifetime_spots', 0));
  delete from public.lifetime_spots where user_id = p_user_id and status = 'reserved';
end;
$$;

create function public.lifetime_spots_remaining(p_limit integer default 50)
returns integer
language sql
stable
security invoker
set search_path = ''
as $$
  select greatest(
    p_limit - (
      select count(*)::integer from public.lifetime_spots
      where status = 'paid' or reserved_at >= now() - interval '30 minutes'
    ),
    0
  );
$$;

revoke all on function public.claim_lifetime_spot(uuid, integer) from public, anon, authenticated;
revoke all on function public.confirm_lifetime_spot(uuid, text) from public, anon, authenticated;
revoke all on function public.release_lifetime_spot(uuid) from public, anon, authenticated;
revoke all on function public.lifetime_spots_remaining(integer) from public, anon, authenticated;
grant execute on function public.claim_lifetime_spot(uuid, integer) to service_role;
grant execute on function public.confirm_lifetime_spot(uuid, text) to service_role;
grant execute on function public.release_lifetime_spot(uuid) to service_role;
grant execute on function public.lifetime_spots_remaining(integer) to service_role;

commit;
