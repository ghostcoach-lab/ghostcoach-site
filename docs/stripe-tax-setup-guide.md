# Stripe Tax and VAT setup guide (draft for the accountant)

Status today: the code does **not** collect VAT or sales tax. Customers pay the flat price ($79, $99, $499) wherever they live, although Terms section 7.2 says prices are excluding VAT and "VAT is applied at checkout". Before an ad runs in the US, Canada, UK, EU, Australia and New Zealand, either the money side must match the Terms or the Terms must change. Do the dashboard steps below, then ask for the code PR (Stripe Tax on subscriptions, a VAT-number field, and an invoice path for Lifetime).

## Decisions to make with the accountant (these change the code)
1. **Price inclusive or exclusive of tax?** Exclusive: a Dutch customer pays $79 + 21% VAT. Inclusive: the customer pays $79 and you keep less. The Terms currently say exclusive.
2. **Where must you register?** Stripe Tax calculates tax, it does not register you. Ask the accountant to confirm for your turnover:
   - **EU:** register once for the Union One-Stop Shop (OSS) through the Dutch tax authority (you already have VAT number NL005494142B97). Digital services sold to consumers in other EU countries have no threshold beyond EUR 10,000 per year across the EU.
   - **UK:** UK VAT registration is required for UK consumer sales of digital services from the first sale if you are not UK established (confirm with the accountant).
   - **Canada:** GST/HST registration is required once Canadian sales pass CAD 30,000 in 12 months; Quebec (QST) and BC/Saskatchewan/Manitoba have their own rules.
   - **Australia:** GST registration once Australian sales pass AUD 75,000 in 12 months.
   - **New Zealand:** GST registration once NZ sales pass NZD 60,000 in 12 months.
   - **United States:** no federal VAT. State sales tax on SaaS depends on each state's rules and your sales in the state (economic nexus, often USD 100,000). Stripe Tax's **Monitor** feature shows when you approach a threshold.
   Thresholds change: treat these as questions for the accountant, not facts.
3. **Business customers:** EU businesses with a valid VAT number can be invoiced without Dutch VAT (reverse charge). This needs a VAT number field on the payment page.

## Dashboard steps (about 30 minutes, test mode first)
1. Stripe → **Settings → Tax** (or Tax → Settings). Set **Head office address** (Netherlands) and your **Business address**.
2. **Default tax behavior:** choose *Exclusive* or *Inclusive* (decision 1). Set **Default product tax code** to *Software as a service (SaaS) – personal use* (`txcd_10103001`) or business use for B2B (ask the accountant which applies to your mix).
3. **Registrations:** Tax → **Registrations** → Add registration, one by one: European Union (choose *Union OSS* and enter the OSS number), United Kingdom (VAT number), Canada (GST/HST number, plus Quebec if registered), Australia (ABN), New Zealand (GST number), and each US state where you are registered. Add only the places you are actually registered. Stripe will not charge tax in a place without a registration.
4. **Products:** Products catalog → open Builder and Operator → set **Tax code** (SaaS) and on each **Price** set **Tax behavior** (same as step 2). Prices already created cannot be edited for tax behavior: create a new price, then ask for the code PR to update `STRIPE_PRICE_BUILDER` / `STRIPE_PRICE_OPERATOR`. Do the same for the $499 Lifetime price.
5. **Invoices and receipts:** Settings → Billing → Invoice template: add your legal name, address, VAT number; turn on customer **tax ID** collection. Settings → Customer emails: turn on **Successful payments** receipts (customers get a receipt with tax shown).
6. **Test it:** In test mode create a customer with a Dutch address, one with a German address and a VAT ID, and one in the US. Check the Tax → Transactions page after the code PR is live.
7. **Monitor:** Tax → **Overview** shows where you are close to thresholds. Check it monthly.

## What the code PR will do (after the decisions above)
- Subscriptions: turn on automatic tax (`automatic_tax: { enabled: true }`), collect the billing country and postcode on /payment/, and show the exact total including tax before the customer pays.
- Optional VAT number field for EU/UK businesses.
- Lifetime: Stripe's automatic tax does not work on a plain one-time payment, so Lifetime moves to a one-time Invoice (same card flow, 3D Secure still works).
- Copy: prices shown as "excl. VAT" only if decision 1 is exclusive.
