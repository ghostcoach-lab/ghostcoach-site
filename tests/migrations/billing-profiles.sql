-- Contract tests for the billing_profiles migration (and the two new checkout_consents columns).
do $$
begin
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
exception
  when duplicate_object then null;
end;
$$;

create schema auth;
create table auth.users (id uuid primary key);
create table public.users (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  plan text not null default 'builder',
  status text not null default 'pending'
);
grant usage on schema public to anon, authenticated, service_role;

insert into auth.users values ('00000000-0000-0000-0000-000000000001');
insert into public.users (id, email) values ('00000000-0000-0000-0000-000000000001', 'a@example.com');

-- checkout_consents must already exist (earlier migration).
\ir ../../supabase/migrations/20261202100000_checkout_consent_and_lifetime_spots.sql
\ir ../../supabase/migrations/20261207140000_billing_profiles.sql
\ir ../../supabase/migrations/20261207160000_sale_evidence.sql

set role service_role;
insert into public.billing_profiles (user_id, customer_type, legal_name, address_line1, city, postal_code, country, vat_number, vies_status, vies_checked_at)
values ('00000000-0000-0000-0000-000000000001', 'business', 'Muster GmbH', 'Hauptstrasse 1', 'Berlin', '10115', 'DE', 'DE123456789', 'valid', now());

do $$
begin
  -- one row per account
  begin
    insert into public.billing_profiles (user_id, customer_type, country) values ('00000000-0000-0000-0000-000000000001', 'individual', 'DE');
    assert false, 'second profile for the same user must fail';
  exception when unique_violation then null; end;
  -- values are checked
  begin
    insert into public.billing_profiles (customer_type, country) values ('company', 'DE');
    assert false, 'bad customer_type must fail';
  exception when check_violation then null; end;
  begin
    insert into public.billing_profiles (customer_type, country, vies_status) values ('business', 'DE', 'maybe');
    assert false, 'bad vies_status must fail';
  exception when check_violation then null; end;
end;
$$;

-- consent rows can carry the new evidence, including state, ZIP and the card country
insert into public.checkout_consents (user_id, flow, plan, terms_version, disclosure_text, immediate_performance, customer_type, vat_status, billing_state, billing_postal_code, card_country, card_brand)
values ('00000000-0000-0000-0000-000000000001', 'trial', 'builder', '2026-11-18', 'text', true, 'business', 'valid', 'NY', '10001', 'US', 'visa');
update public.billing_profiles set state = 'NY', card_country = 'US', card_brand = 'visa' where user_id = '00000000-0000-0000-0000-000000000001';
reset role;

-- erasing the account keeps the tax evidence but drops the link to the person
delete from public.users where id = '00000000-0000-0000-0000-000000000001';
do $$
begin
  assert (select count(*) from public.billing_profiles where user_id is null) = 1, 'billing profile kept with null user_id';
  assert (select count(*) from public.checkout_consents where user_id is null and vat_status = 'valid') = 1, 'consent kept';
end;
$$;

-- no access for browser roles
set role anon;
do $$
begin
  begin perform 1 from public.billing_profiles; assert false, 'anon read';
  exception when insufficient_privilege then null; end;
end;
$$;
reset role;
set role authenticated;
do $$
begin
  begin perform 1 from public.billing_profiles; assert false, 'authenticated read';
  exception when insufficient_privilege then null; end;
end;
$$;
reset role;
select 'billing profiles contract: ok' as result;
