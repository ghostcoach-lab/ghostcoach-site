-- Contract tests for the checkout consent + Lifetime spots migration.
do $$
begin
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
exception
  when duplicate_object then null;
end;
$$;

alter default privileges in schema public
  grant execute on functions to anon, authenticated, service_role;

create schema auth;
create table auth.users (id uuid primary key);

create table public.users (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  plan text not null default 'builder',
  status text not null default 'pending'
);

grant usage on schema public to anon, authenticated, service_role;

-- Existing data: 2 paid lifetime users, 1 pending lifetime user (must not be seeded).
insert into auth.users select ('00000000-0000-0000-0000-0000000000' || lpad(i::text, 2, '0'))::uuid from generate_series(1, 80) i;
insert into public.users (id, email, plan, status)
select ('00000000-0000-0000-0000-0000000000' || lpad(i::text, 2, '0'))::uuid, 'u' || i || '@example.com',
       case when i <= 3 then 'lifetime' else 'builder' end,
       case when i = 3 then 'pending' else 'active' end
from generate_series(1, 80) i;

\ir ../../supabase/migrations/20261202100000_checkout_consent_and_lifetime_spots.sql

do $$
declare
  u uuid;
  ok boolean;
  n integer;
begin
  -- Seeding: paid lifetime users only.
  select count(*) into n from public.lifetime_spots;
  assert n = 2, 'seed should hold 2 paid users, got ' || n;
  assert public.lifetime_spots_remaining() = 48, 'remaining should be 48';

  -- Claiming up to the limit works, the 51st is refused.
  for i in 10..57 loop
    u := ('00000000-0000-0000-0000-0000000000' || lpad(i::text, 2, '0'))::uuid;
    assert public.claim_lifetime_spot(u), 'claim ' || i || ' should succeed';
  end loop;
  assert public.lifetime_spots_remaining() = 0, 'should be sold out';
  u := '00000000-0000-0000-0000-000000000070';
  assert not public.claim_lifetime_spot(u), 'claim beyond 50 must fail';

  -- Re-claim by a holder is idempotent and does not use a second spot.
  assert public.claim_lifetime_spot('00000000-0000-0000-0000-000000000010'), 'holder re-claim';
  select count(*) into n from public.lifetime_spots;
  assert n = 50, 'still 50 rows';

  -- Releasing a reservation frees the spot; paid spots cannot be released.
  perform public.release_lifetime_spot('00000000-0000-0000-0000-000000000010');
  assert public.claim_lifetime_spot(u), 'freed spot is claimable';
  perform public.confirm_lifetime_spot(u, 'pi_test');
  perform public.release_lifetime_spot(u);
  select count(*) into n from public.lifetime_spots where user_id = u and status = 'paid';
  assert n = 1, 'paid spot must survive release';

  -- Expired reservations are reclaimed.
  update public.lifetime_spots set reserved_at = now() - interval '31 minutes' where status = 'reserved';
  assert public.lifetime_spots_remaining() > 0, 'expired holds do not count';
  assert public.claim_lifetime_spot('00000000-0000-0000-0000-000000000071'), 'expired hold is reusable';
end;
$$;

-- Consent rows survive account erasure with user_id nulled.
insert into public.checkout_consents (user_id, flow, plan, terms_version, disclosure_text, immediate_performance, price_cents, currency, trial_end, copy_hash, tax_cents, total_cents, billing_country, vat_id_given, setup_intent_id, invoice_id)
values ('00000000-0000-0000-0000-000000000004', 'trial', 'builder', '2026-11-18', 'text', true, 7900, 'usd', now(), 'abc', 1659, 9559, 'NL', false, 'seti_1', 'in_1');
delete from auth.users where id = '00000000-0000-0000-0000-000000000004';
do $$
declare n integer;
begin
  select count(*) into n from public.checkout_consents where user_id is null;
  assert n = 1, 'consent row must be kept with null user_id';
end;
$$;

-- Browser roles can touch nothing.
set role authenticated;
do $$
begin
  begin perform 1 from public.checkout_consents; assert false, 'authenticated read consents';
  exception when insufficient_privilege then null; end;
  begin perform 1 from public.lifetime_spots; assert false, 'authenticated read spots';
  exception when insufficient_privilege then null; end;
  begin perform public.claim_lifetime_spot(gen_random_uuid()); assert false, 'authenticated claim';
  exception when insufficient_privilege then null; end;
end;
$$;
reset role;
set role anon;
do $$
begin
  begin perform public.lifetime_spots_remaining(); assert false, 'anon remaining';
  exception when insufficient_privilege then null; end;
end;
$$;
reset role;
set role service_role;
select public.lifetime_spots_remaining() as remaining;
reset role;
select 'checkout migration contract: ok' as result;
