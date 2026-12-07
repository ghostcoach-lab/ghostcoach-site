# Stripe invoice settings checklist (VAT)

Why: the VAT briefing needs every invoice to show the seller's legal name, address, Chamber of Commerce (KVK) number and VAT number, the tax rate and amount, and, for a reverse-charge sale, the buyer's VAT number and a reverse-charge note. This is set in the Stripe Dashboard, not in code. I could not read your Stripe account, so please check each line yourself in **sandbox** first, then repeat in **live**.

Menu names change from time to time. If a name below is not where I say it is, use the Dashboard search for it.

1. **Business details**: Settings → Business → Public details. Check the legal business name, address and support email are exactly what should be on an invoice.
2. **VAT number on invoices**: Settings → Billing → **Invoice template** → "Account tax IDs" → add the Dutch VAT number (NL...B..). Stripe then prints it on every invoice.
3. **KVK number**: Stripe has no field for it. Put it in the Invoice template **Footer**, for example "KVK 12345678".
4. **Tax lines**: invoices created with automatic tax show the tax rate and amount on their own. Check a sandbox invoice.
5. **Reverse charge**: when a business with a verified EU VAT number buys, the invoice must show the buyer's VAT number and say "Reverse charge" (Stripe adds this when it applies). Check test case 3 in `stripe-checkout-test-plan.md` section 9. If the wording is missing, add "VAT reverse-charged" to the invoice Footer or a custom field and ask the accountant what exact wording they want.
6. **Customer name and address**: the invoice should show the buyer's name and address. For a business this is the legal name and address typed at checkout (the checkout saves them on the Stripe customer).

Send me a screenshot of a sandbox invoice for test cases 1, 3 and 4 and I will check them against this list.
