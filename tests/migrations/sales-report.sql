-- Contract test for public.sales_report(): grouping, tax sums, month window, access.
do $$
begin
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
exception when duplicate_object then null;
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

\ir ../../supabase/migrations/20261202100000_checkout_consent_and_lifetime_spots.sql
\ir ../../supabase/migrations/20261207140000_billing_profiles.sql
\ir ../../supabase/migrations/20261207160000_sale_evidence.sql
\ir ../../supabase/migrations/20261207180000_sales_report.sql

insert into public.checkout_consents (flow, plan, terms_version, disclosure_text, immediate_performance, accepted_at, currency, total_cents, tax_cents, billing_country, customer_type, vat_status, card_country)
values
  ('trial', 'builder', 'v', 't', true, '2026-12-05', 'usd', 9559, 1659, 'DE', 'individual', null, 'DE'),
  ('trial', 'builder', 'v', 't', true, '2026-12-06', 'usd', 9559, 1659, 'DE', 'individual', null, null),
  ('trial', 'operator', 'v', 't', true, '2026-12-07', 'usd', 9900, 0, 'FR', 'business', 'valid', 'FR');
insert into public.checkout_consents (flow, plan, terms_version, disclosure_text, immediate_performance, accepted_at, currency, total_cents, tax_cents, billing_country, billing_state, customer_type)
values ('lifetime', 'lifetime', 'v', 't', true, '2026-12-08', 'usd', 53190, 3190, 'US', 'TX', 'individual'),
       ('trial', 'builder', 'v', 't', true, '2027-01-02', 'usd', 7900, 0, 'US', 'CA', 'individual');

set role service_role;
do $$
declare r record; n int;
begin
  select count(*) into n from public.sales_report('2026-12-01', '2027-01-01');
  assert n = 3, 'three groups in December, got ' || n;

  select * into r from public.sales_report('2026-12-01', '2027-01-01') where billing_country = 'DE';
  assert r.checkouts = 2, 'DE has two checkouts';
  assert r.confirmed = 1, 'only one DE checkout has a confirmed card';
  assert r.tax_cents = 3318 and r.total_cents = 19118 and r.net_cents = 15800, 'DE sums wrong';
  assert r.customer_type = 'individual', 'DE is individual';

  select * into r from public.sales_report('2026-12-01', '2027-01-01') where billing_country = 'FR';
  assert r.customer_type = 'business' and r.vat_status = 'valid' and r.tax_cents = 0, 'FR reverse-charge row wrong';

  select * into r from public.sales_report('2026-12-01', '2027-01-01') where billing_country = 'US';
  assert r.billing_state = 'TX' and r.plan = 'lifetime', 'US row keeps the state';

  select count(*) into n from public.sales_report('2027-01-01', '2027-02-01');
  assert n = 1, 'January window has only the January sale';

  select count(*) into n from public.sales_report('2030-01-01', '2030-02-01');
  assert n = 0, 'empty month returns no rows';
end;
$$;

reset role;
set role authenticated;
do $$
begin
  begin
    perform * from public.sales_report('2026-12-01', '2027-01-01');
    assert false, 'logged-in users must not run the report';
  exception when insufficient_privilege then null; end;
end;
$$;
reset role;
select 'sales_report ok' as result;
