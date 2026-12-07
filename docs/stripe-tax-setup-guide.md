# Stripe Tax and VAT setup guide (draft for the accountant)

Status today: the code does **not** collect VAT or sales tax. Customers pay the flat price ($79, $99, $499) wherever they live, although Terms section 7.2 says prices are excluding VAT and "VAT is applied at checkout". Before an ad runs in the US, Canada, UK, EU, Australia and New Zealand, either the money side must match the Terms or the Terms must change. Do the dashboard steps below, then ask for the code PR (Stripe Tax on subscriptions, a VAT-number field, and an invoice path for Lifetime).

## Decisions to make with the accountant (these change the code)
1. **Price inclusive or exclusive of tax?** DECIDED 2 Dec 2026: exclusive (tax is added on top), matching Terms 7.2. The consent lines already say "+ VAT if applicable".
2. **Where must you register?** Stripe Tax calculates and reports tax, it does not register you. Target markets: US, Canada, UK, EU/EEA, Australia, New Zealand, Singapore. Figures below are my recollection and must be confirmed by the accountant (they change):
   | Market | Registration | Usual trigger for a foreign seller | Stripe registration type |
   | --- | --- | --- | --- |
   | Netherlands | Dutch VAT (you have NL005494142B97) | Already registered | Netherlands, standard |
   | EU (27 countries) | One-Stop Shop (OSS), filed in the Netherlands | EU-established sellers have a EUR 10,000 per year EU-wide limit for cross-border consumer sales, above it VAT of the customer's country applies | European Union, Union OSS |
   | Norway, Iceland, Liechtenstein (EEA, not EU) | Own VAT registration each, not covered by OSS | Norway: NOK 50,000 (confirm); Iceland and Liechtenstein: ask | Country by country |
   | UK | UK VAT registration (HMRC) | Non-UK sellers of digital services to consumers generally have no threshold | United Kingdom |
   | Canada | GST/HST (federal), plus QST (Quebec), PST rules in BC, Saskatchewan, Manitoba | CAD 30,000 in 12 months for the federal rules | Canada (+ province registrations) |
   | Australia | GST | AUD 75,000 in 12 months | Australia |
   | New Zealand | GST | NZD 60,000 in 12 months | New Zealand |
   | Singapore | GST (Overseas Vendor Registration) | Global turnover over SGD 1 million and Singapore consumer sales over SGD 100,000 | Singapore |
   | United States | State sales tax, no federal VAT. SaaS is taxable in some states and not in others | Economic nexus per state, often USD 100,000 or 200 sales | One state at a time |
   Practical order: register where there is no threshold or you will pass it first (EU OSS, UK), then watch the others with Stripe Tax **Monitor** (Tax → Overview) and add a registration when Stripe shows you approaching a threshold.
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
- "I am buying as: individual / business" option. A business gives legal name, address, postal code and (optional) EU VAT number. The server checks the number with the EU VIES service and stores the result and date (table `billing_profiles`, also copied to `checkout_consents`). 0% VAT (reverse charge) applies only when VIES says valid. A missing, wrong or unverifiable number (including VIES being down) is treated as a consumer: VAT is charged. Old tax ids on the Stripe customer are removed at every checkout so a number can never carry over.
- Lifetime: Stripe's automatic tax does not work on a plain one-time payment, so Lifetime moves to a one-time Invoice (same card flow, 3D Secure still works).
- Copy: prices shown as "excl. VAT" only if decision 1 is exclusive.

## Decisions recorded (4 Dec 2026)
- Tax is added on top of prices; the customer sees the total including tax before paying (page shows "US$79/month + US$16.59 tax = US$95.59/month").
- EU consumers: charge 21% Dutch VAT now (EU small-business rule, under EUR 10,000 per year of sales to other EU countries), and register for OSS before reaching that limit. In Stripe, look for the question about the EUR 10,000 threshold and answer Yes (Stripe then applies your home-country rate and tracks your total EU sales against EUR 10,000).
- UK: register for UK VAT before selling to UK consumers. Until then keep the UK out of ad targeting. **The checkout now refuses UK buyers** (server and payment page, code `country_blocked`); to open the UK later, remove `GB` from `BLOCKED_COUNTRIES` in `supabase/functions/stripe-setup/handler.ts` and `United Kingdom` from `BLOCKED_COUNTRIES` in `payment/index.html` (a test checks both lists match), and add the UK registration in Stripe.
- Done in Stripe (7 Dec 2026): Netherlands domestic registration added (small seller = Yes); tax settings: default category SaaS (business use), tax not included in prices; Builder and Operator prices checked as tax-exclusive.
- Norway, Iceland, Liechtenstein: none yet. US: check state by state with Stripe's Thresholds monitor.

## Turning tax on in the code (PR stripe-tax-automatic)
The function only talks to Stripe Tax when the secret `STRIPE_TAX_ENABLED` is `true`. Order: (1) registrations added in Stripe, (2) new tax-exclusive prices created and `STRIPE_PRICE_BUILDER` / `STRIPE_PRICE_OPERATOR` replaced, (3) test with the test plan, (4) set `STRIPE_TAX_ENABLED=true`. Until then the page keeps "+ VAT if applicable" and no tax is charged.
