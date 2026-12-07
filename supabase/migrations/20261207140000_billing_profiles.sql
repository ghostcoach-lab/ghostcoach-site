begin;

-- Who the customer is for tax purposes: individual or business, the legal name and address
-- they entered at checkout, and the result of the EU VAT number check (VIES) with its date.
-- One row per account. user_id is set to null if the account is erased; the row is kept
-- as tax evidence (confirm the retention period with the accountant).
create table public.billing_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references public.users(id) on delete set null,
  stripe_customer_id text,
  customer_type text not null check (customer_type in ('individual', 'business')),
  legal_name text,
  address_line1 text,
  city text,
  postal_code text,
  country text not null,
  vat_number text,
  vies_status text check (vies_status in ('valid', 'invalid', 'unavailable')),
  vies_checked_at timestamptz,
  vies_name text,
  vies_address text,
  updated_at timestamptz not null default now()
);

create index billing_profiles_customer_idx on public.billing_profiles (stripe_customer_id);

comment on table public.billing_profiles is
  'Billing identity at checkout: individual or business, legal name, address, VAT number and the VIES check result with date. Reverse charge (0% VAT) is applied only when vies_status is valid.';

alter table public.billing_profiles enable row level security;
revoke all on table public.billing_profiles from public, anon, authenticated;
grant all on table public.billing_profiles to service_role;

-- Evidence on each consent row: what type of customer and what the VAT check said at that moment.
alter table public.checkout_consents
  add column customer_type text check (customer_type in ('individual', 'business')),
  add column vat_status text check (vat_status in ('valid', 'invalid', 'unavailable'));

commit;
