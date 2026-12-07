# Switching checkout between test mode and live mode

Test mode (sandbox) and live mode are two separate worlds in Stripe. Three places must always match:

| Place | Test mode | Live mode |
|---|---|---|
| `js/config.js` → `STRIPE_KEY` (website, by pull request) | `pk_test_…` | `pk_live_…` |
| Supabase secret `STRIPE_SECRET_KEY` | `sk_test_…` | `sk_live_…` |
| Supabase secrets `STRIPE_PRICE_BUILDER`, `STRIPE_PRICE_OPERATOR` | sandbox price IDs | live price IDs (`price_1URY0KB9jjODOg4lYde3nM8M`, `price_1URY0KB9jjODOg4lxCy2x3GL`) |

If they do not match you get errors such as "No such setupintent".

## Going live, in this order
1. Supabase → Edge Functions → Secrets: set `STRIPE_SECRET_KEY` and the two price IDs to the live values.
2. Stripe (live): Netherlands registration present, tax settings done, prices tax-exclusive, invoice settings checked, live webhook points to n8n.
3. Ask me for the "switch to live key" pull request (it puts `pk_live_…` back in `js/config.js`).
4. Merge it last.
5. Make one real purchase with your own card and refund it.
