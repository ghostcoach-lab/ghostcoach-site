# Stripe checkout test plan (test mode only)

Purpose: produce dated evidence that the trial, the charge on day 15, 3D Secure, cancellation and Lifetime all behave as the payment page says. Never run this against live keys.

## 0. What you need first
1. A **test copy** of the setup: a Supabase test project (or a branch) with this PR's migration applied, the `stripe-setup` function deployed there with your **Stripe test** secrets (`STRIPE_SECRET_KEY` = `sk_test_...`, test `STRIPE_PRICE_BUILDER` / `STRIPE_PRICE_OPERATOR`), and a Netlify deploy preview of this PR whose `js/config.js` points at the test Supabase project and the `pk_test_...` key. Do not point test keys at the live Supabase project: real customers would be affected.
2. In Stripe, switch the dashboard to **Test mode** (toggle top right).
3. In Stripe → Developers → Webhooks, a **test-mode** endpoint pointing to your n8n S5 test webhook, listening for: `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.trial_will_end`, `invoice.payment_succeeded`, `invoice.payment_failed`, `payment_intent.succeeded`.
4. A spreadsheet or folder named `evidence-YYYY-MM-DD` for screenshots. For each test below, take the screenshots listed under **Capture**.

Test cards (Stripe documented): `4242 4242 4242 4242` succeeds, no authentication. `4000 0025 0000 3155` asks for 3D Secure. `4000 0027 6000 3184` asks for 3D Secure on every payment, including later automatic charges. `4000 0000 0000 0002` is declined. Any future expiry, any CVC, any postcode.

## 1. Trial, normal card
1. Sign up with a new email, choose Builder, reach /payment/. Card `4242...`, tick both boxes, click **Start my 14-day trial**.
2. Expect: you land on onboarding. In Stripe → Customers → the new customer: a subscription with status **Trialing** and trial end exactly 14 days ahead. Stripe → Payments: **no** payment.
3. Run in the Supabase SQL editor:
   `select flow, plan, terms_version, immediate_performance, accepted_at, setup_intent_id, left(disclosure_text, 120) from checkout_consents order by accepted_at desc limit 1;`
   Expect one row with the exact text you saw on the page.
**Capture:** Stripe subscription page (status, trial end), Stripe customer Events list, the SQL result, the payment page showing the date.

## 2. Trial, 3D Secure at sign-up
Repeat test 1 with `4000 0025 0000 3155`. Expect a Stripe 3D Secure popup; click **Complete**. Expect the same result as test 1.
**Capture:** the popup, the subscription page.

## 3. Charge happens on the date shown (test clock)
A test clock moves time forward without waiting 14 days. The checkout creates its own customer, so attach the clock like this:
1. Stripe → Developers → **Test clocks** → Create test clock (frozen time = now).
2. Stripe → Customers → Create customer, tick **Attach to test clock**, choose that clock, use the same email as your test user. Copy the customer id (`cus_...`).
3. In Supabase SQL: `update users set stripe_customer_id = 'cus_...' where email = '<test email>';` (the checkout reuses this customer).
4. Do test 1 with this user.
5. On the test clock page click **Advance time**: first to **day 13** (nothing should happen), then to **day 15**.
6. Expect: invoice for $79 created and **paid**, subscription **Active**, and the n8n S5 execution `invoice.payment_succeeded`. The charge date must equal the date shown on the page (day 15 counting the sign-up day as day 1).
**Capture:** test clock timeline, invoice page with date and amount, n8n execution, `select status, trial_end from users where email='...'`.

## 4. Cancel during the trial: nothing is charged
1. Same setup as test 3 (new user, new clock customer). During the trial open /account/ → Plan & billing → Cancel.
2. Expect: Stripe subscription shows **cancel at period end** (Events: `customer.subscription.updated`), n8n S6 execution OK, the account page says access continues until the trial end date.
3. Advance the clock to day 16. Expect: subscription **Canceled**, **no payment**, no invoice above $0.
**Capture:** Events list before and after, subscription page showing Canceled, Payments list empty.

## 5. Cancel after the first charge
1. After test 3 (Active), cancel in /account/. Expect cancel at period end and access until the end of the paid month.
2. Advance the clock one month plus one day. Expect: Canceled, no second charge.
**Capture:** Events list, invoices list (one paid invoice only).

## 6. Bank asks for authentication when the trial converts
1. Do test 3 but with card `4000 0027 6000 3184` (3D Secure succeeds at sign-up).
2. Advance the clock to day 15. Expect: the $79 invoice **fails** (the bank wants the customer present), subscription **Past due**, `invoice.payment_failed` reaches S5. This is the realistic worst case. Note what the customer receives: in Stripe → Settings → Billing → **Subscriptions and emails**, switch on the emails for failed payments and for payments that need authentication, so Stripe sends the customer a link to complete it. Record what S5 emails the customer for `invoice.payment_failed`.
**Capture:** the failed invoice, the Settings screen, the email received.

## 7. Lifetime
1. New user, choose Lifetime, card `4242...`: expect immediate $499 payment, user `plan = lifetime`, `status = active`, and a `paid` row in `lifetime_spots`.
2. New user, Lifetime, card `4000 0025 0000 3155`: expect a 3D Secure popup, then success.
3. New user, Lifetime, card `4000 0000 0000 0002`: expect a decline message; `select * from lifetime_spots` shows the reservation (it frees itself after 30 minutes or when the confirm step runs).
4. Sold-out check, in the Supabase SQL editor of the **test** project only: fill the remaining spots with `insert into lifetime_spots (user_id, status, paid_at) select id, 'paid', now() from users where id not in (select user_id from lifetime_spots) limit (50 - (select count(*) from lifetime_spots));` then try Lifetime with a new user. Expect "All 50 founding-member spots are taken."
**Capture:** Stripe payment pages, the SQL results, the sold-out message.

## 8. Returning customer
Cancel a test user fully (test 5), then sign in and open /payment/. Expect: no trial, the button says pay now, and the card is charged immediately.

## 9. VAT and location cases (sandbox, Stripe Tax on)
Turn on `STRIPE_TAX_ENABLED=true` in the **test** project only, with the Netherlands registration and the tax-exclusive prices in Stripe **sandbox**. For each case capture a screenshot of the payment page (tiles, tick box, button), the Stripe invoice or subscription, and the SQL result below.

| # | Buyer | What to enter | Expect on the page | Expect in Stripe |
|---|-------|---------------|--------------------|------------------|
| 1 | Dutch consumer, monthly trial | Individual, Netherlands, postal code 3962EA, Builder | Tiles US$95.59 / US$119.79 / US$603.79, tick box "US$79/month + US$16.59 tax = US$95.59/month" | Subscription with trial, automatic tax on, 21% Dutch VAT on the first invoice |
| 2 | German consumer, Lifetime | Individual, Germany, 10115, Lifetime | Button "Pay US$603.79 — get lifetime access" | Paid invoice US$499 + US$104.79 VAT (21%) |
| 3 | German business, valid VAT number | Business, legal name, address, Germany, 10115, a real German VAT number (look in a company's Impressum) | Green "VAT number verified. No VAT is charged (reverse charge)." Tiles show plain prices | Customer has the tax id; invoice shows 0% reverse charge and the buyer's VAT number |
| 4 | German business, invalid VAT number | Same, with DE999999999 | Orange "We could not verify this VAT number, so VAT is added as for a consumer." Tiles show prices with VAT | Customer has no tax id; invoice has 21% VAT |
| 5 | US buyer | Individual, United States, state NY, ZIP 10001 | State and ZIP required; no tax added (not registered in New York) | Invoice with no tax; customer address has state and ZIP |
| 6 | UK buyer | Choose United Kingdom | Message "not available in the United Kingdom yet", button disabled | Nothing created in Stripe |

SQL to run in the Supabase **test** project after cases 1 to 5 (copy the result):
```sql
select customer_type, billing_country, billing_state, billing_postal_code, card_country, card_brand, vat_status, tax_cents, total_cents, accepted_at
from public.checkout_consents order by accepted_at desc limit 10;

select customer_type, legal_name, country, state, postal_code, vat_number, vies_status, vies_checked_at, card_country
from public.billing_profiles order by updated_at desc limit 10;
```
Expect `card_country` to be `US` for the Stripe test cards, `vat_status` `valid`, `invalid` or empty as in the table, and one row per attempt.
