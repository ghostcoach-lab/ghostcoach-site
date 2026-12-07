# Monthly sales report

Use it once a month, in the Supabase SQL Editor. Until your first sale it returns no rows.

1. Open Supabase → SQL Editor → New query.
2. Paste this, change the two dates to the first day of the month you want and the first day of the next month, and click Run:

```sql
select * from public.sales_report('2026-12-01', '2027-01-01');
```

3. To keep it, click the download button above the results and choose CSV.

Each row is one group: month, country, US state, individual or business, VAT-number check result, plan, currency, number of checkouts, number with a confirmed card, amount before tax, tax, and total (amounts are in cents).

Important:
- This counts checkout records, not payments. A 14-day trial is recorded when it starts, and the first charge comes later.
- For filing VAT, use the Stripe Tax reports (Stripe → Tax → Reports). Use this report to cross-check them and to see where your customers are.
- The EU one-stop-shop (OSS) limit is €10,000 of sales to EU consumers per year. Add up the rows with `customer_type = 'individual'` and an EU country, and compare in euros.
