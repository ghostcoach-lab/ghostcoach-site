begin;

-- Monthly sales report from the checkout records, grouped by month, country, US state and customer type.
-- Run it by hand in the Supabase SQL Editor:  select * from public.sales_report('2026-12-01', '2027-01-01');
-- It counts checkout records, not payments. "confirmed" counts the checkouts where the card was confirmed
-- (the card country was read back from Stripe). For filing VAT, Stripe Tax reports are the source;
-- use this report to cross-check them and to see where customers are.
create or replace function public.sales_report(p_from date, p_to date)
returns table (
  month date,
  billing_country text,
  billing_state text,
  customer_type text,
  vat_status text,
  plan text,
  currency text,
  checkouts bigint,
  confirmed bigint,
  net_cents bigint,
  tax_cents bigint,
  total_cents bigint
)
language sql
stable
set search_path = public
as $$
  select
    date_trunc('month', c.accepted_at)::date,
    c.billing_country,
    c.billing_state,
    coalesce(c.customer_type, 'individual'),
    c.vat_status,
    c.plan,
    c.currency,
    count(*),
    count(*) filter (where c.card_country is not null),
    coalesce(sum(c.total_cents - coalesce(c.tax_cents, 0)), 0)::bigint,
    coalesce(sum(c.tax_cents), 0)::bigint,
    coalesce(sum(c.total_cents), 0)::bigint
  from public.checkout_consents c
  where c.accepted_at >= p_from
    and c.accepted_at < p_to
  group by 1, 2, 3, 4, 5, 6, 7
  order by 1, 2, 3, 4, 6;
$$;

revoke all on function public.sales_report(date, date) from public, anon, authenticated;
grant execute on function public.sales_report(date, date) to service_role;

commit;
