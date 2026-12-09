import assert from "node:assert/strict";
import test from "node:test";

import { readStripeSetupConfig } from "../../supabase/functions/stripe-setup/config.ts";
import { BLOCKED_COUNTRIES, COUNTRY_BLOCKED_MESSAGE, createStripeSetupHandler, isCountryBlocked, lookupVies, parseBilling, parseViesResponse, validateConsent } from "../../supabase/functions/stripe-setup/handler.ts";
import { COUNTRY_CODES, countryCode, vatIdType } from "../../supabase/functions/stripe-setup/countries.ts";
import { readFileSync } from "node:fs";

const USER = "11111111-1111-4111-8111-111111111111";
const consent = {
  accepted: true,
  immediate_performance: true,
  terms_version: "2026-11-18",
  disclosure_text: "After the trial: US$79/month, renewing monthly until you cancel.",
  price_display: "US$79/month",
  first_charge_date: "16 Dec 2026",
};

const lifetimeConsent = { ...consent, disclosure_text: "Pay US$499 once, today. No trial, no monthly fee. I agree to the Terms." };
const billing = { country: "Netherlands", postal_code: "" };
const inFourteenDays = () => Math.floor(Date.now() / 1000) + 14 * 86400;

function setup(over: { user?: Record<string, unknown> | null; claim?: boolean; si?: Record<string, unknown>; inv?: Record<string, unknown>; finalInv?: Record<string, unknown>; sub?: Record<string, unknown>; tax?: boolean; calcError?: boolean; calc?: { amount_total: number; tax_amount_exclusive: number }; vies?: "valid" | "invalid" | "unavailable" | "throws"; card?: { country: string | null; brand: string | null } | null | "throws" } = {}) {
  const calls: Record<string, unknown[][]> = {};
  const rec = (name: string, ...args: unknown[]) => { (calls[name] ??= []).push(args); };
  const user = over.user === null ? null : { email: "a@b.co", plan: "builder", stripe_customer_id: null, status: "pending", ...over.user };
  const config = readStripeSetupConfig((n) => ({ STRIPE_PRICE_BUILDER: "price_b", STRIPE_PRICE_OPERATOR: "price_o", ...(over.tax ? { STRIPE_TAX_ENABLED: "true" } : {}) } as Record<string, string>)[n]);
  const handler = createStripeSetupHandler({
    config,
    authenticate: async (t) => (t === "good" ? { userId: USER } : null),
    loadUser: async () => user as never,
    updateUser: async (id, f) => rec("updateUser", id, f),
    recordConsent: async (row) => { rec("recordConsent", row); return "consent-1"; },
    attachConsentIntent: async (...a) => rec("attachConsentIntent", ...a),
    claimLifetimeSpot: async (...a) => { rec("claim", ...a); return over.claim ?? true; },
    confirmLifetimeSpot: async (...a) => rec("confirmSpot", ...a),
    releaseLifetimeSpot: async (...a) => rec("release", ...a),
    checkVies: async (...a) => {
      rec("vies", ...a);
      if (over.vies === "throws") throw new Error("network");
      return { status: over.vies ?? "valid", name: "ACME GMBH", address: "HAUPTSTR 1, BERLIN" };
    },
    saveBillingProfile: async (row) => rec("saveBillingProfile", row),
    lookupCard: async (src) => {
      rec("lookupCard", src);
      if (over.card === "throws") throw new Error("stripe down");
      return over.card === undefined ? { country: "NL", brand: "visa" } : over.card;
    },
    saveCardEvidence: async (...a) => rec("saveCardEvidence", ...a),
    stripe: {
      clearTaxIds: async (id) => rec("clearTaxIds", id),
      createCustomer: async (p, k) => { rec("createCustomer", p, k); return { id: "cus_1" }; },
      createSetupIntent: async (p, k) => { rec("createSetupIntent", p, k); return { id: "seti_1", client_secret: "seti_1_secret" }; },
      retrieveSetupIntent: async () => ({ id: "seti_1", status: "succeeded", customer: "cus_1", payment_method: "pm_1", metadata: { supabase_user_id: USER, plan: "builder" }, ...over.si }) as never,
      updateCustomer: async (id, p) => rec("updateCustomer", id, p),
      createTaxId: async (...a) => rec("createTaxId", ...a),
      createTaxCalculation: async (p) => { rec("createTaxCalculation", p); if (over.calcError) throw Object.assign(new Error("bad address"), { code: "customer_tax_location_invalid" }); const c = over.calc ?? { amount_total: 7900, tax_amount_exclusive: 0 };
        // Like Stripe: one tax amount per line. The rate is worked out from the builder example the test gives (1659 on 7900 = 21%).
        const rate = c.tax_amount_exclusive / (c.amount_total - c.tax_amount_exclusive);
        const items = (p as { line_items: { amount: number; reference: string }[] }).line_items;
        return { id: "taxcalc_1", ...c, line_items: items.map((l) => ({ reference: l.reference, amount: l.amount, amount_tax: Math.round(l.amount * rate) })) }; },
      createInvoice: async (p, k) => { rec("createInvoice", p, k); return { id: "in_1" }; },
      createInvoiceItem: async (p, k) => rec("createInvoiceItem", p, k),
      finalizeInvoice: async (id) => { rec("finalizeInvoice", id); return { id: "in_1", status: "open", customer: "cus_1", metadata: null, total: 49900, tax: 0, automatic_tax_status: "complete", payment_intent_id: "pi_1", payment_intent_client_secret: "pi_1_secret", ...over.finalInv } as never; },
      retrieveInvoice: async () => ({ id: "in_1", status: "paid", customer: "cus_1", metadata: { supabase_user_id: USER, plan: "lifetime" }, total: 49900, tax: 0, automatic_tax_status: "complete", payment_intent_id: "pi_1", payment_intent_client_secret: null, ...over.inv }) as never,
      voidInvoice: async (id) => rec("voidInvoice", id),
      setDefaultPaymentMethod: async (...a) => rec("setDefault", ...a),
      createSubscription: async (p, k) => { rec("createSubscription", p, k); return { id: "sub_1", status: "trialing", trial_end: 1798000000, ...over.sub } as never; },
      cancelSubscription: async (id) => rec("cancelSub", id),
      retrievePrice: async (id) => ({ unit_amount: id === "price_o" ? 9900 : 7900, currency: "usd", interval: "month" }),
    },
  });
  const call = (body: unknown, token = "good") =>
    handler(new Request("https://x.test/", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "content-type": "application/json", "x-forwarded-for": "203.0.113.9, 10.0.0.1", "user-agent": "TestBrowser" },
      body: JSON.stringify(body),
    }));
  return { call, calls };
}

test("rejects missing or bad token", async () => {
  const { call } = setup();
  assert.equal((await call({ action: "prepare" }, "bad")).status, 401);
});

test("prepare requires consent and records nothing without it", async () => {
  const { call, calls } = setup();
  const res = await call({ action: "prepare", billing, plan: "builder" });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "consent_required");
  assert.equal(calls.createSetupIntent, undefined);
  assert.equal(calls.recordConsent, undefined);
});

test("trial prepare: records consent with ip, creates SetupIntent for off-session use, no charge", async () => {
  const { call, calls } = setup();
  const res = await call({ action: "prepare", billing, plan: "builder", consent, trial_end: inFourteenDays() });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.client_secret, "seti_1_secret");
  assert.equal(body.flow, "trial");
  const row = calls.recordConsent[0][0] as Record<string, unknown>;
  assert.equal(row.flow, "trial");
  assert.equal(row.terms_version, "2026-11-18");
  assert.equal(row.ip_address, "203.0.113.9");
  assert.equal(row.disclosure_text, consent.disclosure_text);
  assert.equal(row.price_cents, 7900);
  assert.equal(row.currency, "usd");
  assert.match(row.copy_hash as string, /^[0-9a-f]{64}$/);
  assert.ok(row.trial_end);
  const si = calls.createSetupIntent[0][0] as Record<string, unknown>;
  assert.equal(si.usage, "off_session");
  assert.equal(si.customer, "cus_1");
  assert.deepEqual(calls.attachConsentIntent[0], ["consent-1", "setup_intent_id", "seti_1"]);
  assert.equal(calls.createSubscription, undefined);
});

test("existing customer id is reused", async () => {
  const { call, calls } = setup({ user: { stripe_customer_id: "cus_old" } });
  await call({ action: "prepare", billing, plan: "operator", consent: { ...consent, disclosure_text: "US$99 per month after the trial. I agree." }, trial_end: inFourteenDays() });
  assert.equal(calls.createCustomer, undefined);
  assert.equal((calls.createSetupIntent[0][0] as Record<string, unknown>).customer, "cus_old");
});

test("lifetime prepare: claims a spot, creates a finalised invoice the browser can pay (3-D Secure capable)", async () => {
  const { call, calls } = setup();
  const res = await call({ action: "prepare", billing, plan: "lifetime", consent: lifetimeConsent });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.client_secret, "pi_1_secret");
  assert.equal(body.intent_id, "in_1");
  assert.deepEqual(calls.claim[0], [USER, 50]);
  const inv = calls.createInvoice[0][0] as Record<string, unknown>;
  assert.equal(inv.collection_method, "charge_automatically");
  assert.deepEqual(inv.automatic_tax, { enabled: false });
  const item = calls.createInvoiceItem[0][0] as Record<string, unknown>;
  assert.equal(item.amount, 49900);
  assert.equal(item.tax_behavior, "exclusive");
  assert.deepEqual(calls.attachConsentIntent[0], ["consent-1", "invoice_id", "in_1"]);
});

test("lifetime sold out returns 409 and creates nothing", async () => {
  const { call, calls } = setup({ claim: false });
  const res = await call({ action: "prepare", billing, plan: "lifetime", consent: lifetimeConsent });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "lifetime_sold_out");
  assert.equal(calls.createInvoice, undefined);
  assert.equal(calls.recordConsent, undefined);
});

test("lifetime spot is released if Stripe fails during prepare", async () => {
  const { call, calls } = setup();
  // Force a failure by making the consent insert throw through a bad user record path:
  const failing = createStripeSetupHandler({
    config: readStripeSetupConfig((n) => ({ STRIPE_PRICE_BUILDER: "price_b", STRIPE_PRICE_OPERATOR: "price_o" } as Record<string, string>)[n]),
    authenticate: async () => ({ userId: USER }),
    loadUser: async () => ({ email: "a@b.co", plan: "builder", stripe_customer_id: "cus_1", status: "pending" }),
    updateUser: async () => {},
    recordConsent: async () => { throw new Error("db down"); },
    attachConsentIntent: async () => {},
    claimLifetimeSpot: async () => true,
    confirmLifetimeSpot: async () => {},
    releaseLifetimeSpot: async (...a) => { (calls.release ??= []).push(a); },
    stripe: { retrievePrice: async () => ({ unit_amount: 7900, currency: "usd", interval: "month" }), updateCustomer: async () => {} } as never,
  });
  const res = await failing(new Request("https://x.test/", { method: "POST", headers: { Authorization: "Bearer t" }, body: JSON.stringify({ action: "prepare", billing, plan: "lifetime", consent: lifetimeConsent }) }));
  assert.equal(res.status, 500);
  assert.equal(calls.release.length, 1);
});

test("trial confirm: reads the SetupIntent from Stripe, starts a 14-day trial, saves card as default", async () => {
  const { call, calls } = setup({ si: { metadata: { supabase_user_id: USER, plan: "builder", trial_end: "1798000000" } } });
  const res = await call({ action: "confirm", plan: "builder", intent_id: "seti_1" });
  assert.equal(res.status, 200);
  const sub = calls.createSubscription[0][0] as Record<string, unknown>;
  assert.equal(sub.trial_period_days, undefined);
  assert.equal(sub.trial_end, 1798000000);
  assert.equal(sub.default_payment_method, "pm_1");
  assert.deepEqual(sub.items, [{ price: "price_b" }]);
  assert.deepEqual(calls.setDefault[0], ["cus_1", "pm_1"]);
  assert.equal(calls.createSubscription[0][1], "sub-trial-seti_1");
  const upd = calls.updateUser[0][1] as Record<string, unknown>;
  assert.equal(upd.status, "trialing");
  assert.equal(upd.plan, "builder");
  assert.equal(upd.stripe_subscription_id, "sub_1");
  assert.equal(upd.trial_end, new Date(1798000000 * 1000).toISOString());
});

test("confirm refuses another user's setup, a failed setup, and a changed plan", async () => {
  let r = await setup({ si: { metadata: { supabase_user_id: "someone-else", plan: "builder" } } }).call({ action: "confirm", plan: "builder", intent_id: "seti_1" });
  assert.equal(r.status, 403);
  const failed = setup({ si: { status: "requires_payment_method" } });
  r = await failed.call({ action: "confirm", plan: "builder", intent_id: "seti_1" });
  assert.equal(r.status, 402);
  assert.equal(failed.calls.createSubscription, undefined);
  const swap = setup();
  r = await swap.call({ action: "confirm", plan: "operator", intent_id: "seti_1" });
  assert.equal(r.status, 409);
  assert.equal(swap.calls.createSubscription, undefined);
});

test("confirm rejects a payment-intent id on the trial path", async () => {
  const { call } = setup();
  assert.equal((await call({ action: "confirm", plan: "builder", intent_id: "pi_1" })).status, 400);
});

test("lifetime confirm: paid invoice marks spot paid and user active", async () => {
  const { call, calls } = setup();
  const res = await call({ action: "confirm", plan: "lifetime", intent_id: "in_1" });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.confirmSpot[0], [USER, "pi_1"]);
  assert.deepEqual(calls.updateUser[0][1], { plan: "lifetime", status: "active" });
});

test("lifetime confirm: unpaid invoice is voided, spot released, nothing granted; foreign invoice refused", async () => {
  const unpaid = setup({ inv: { status: "open" } });
  let r = await unpaid.call({ action: "confirm", plan: "lifetime", intent_id: "in_1" });
  assert.equal(r.status, 402);
  assert.equal(unpaid.calls.release.length, 1);
  assert.deepEqual(unpaid.calls.voidInvoice[0], ["in_1"]);
  assert.equal(unpaid.calls.updateUser, undefined);
  r = await setup({ inv: { metadata: { supabase_user_id: "x", plan: "lifetime" } } }).call({ action: "confirm", plan: "lifetime", intent_id: "in_1" });
  assert.equal(r.status, 403);
  r = await setup().call({ action: "confirm", plan: "lifetime", intent_id: "pi_1" });
  assert.equal(r.status, 400);
});

test("returning customer pays now, no trial; active answer", async () => {
  const { call, calls } = setup({ user: { status: "canceled" }, sub: { status: "active" } });
  const res = await call({ action: "confirm", plan: "builder", intent_id: "seti_1" });
  assert.equal(res.status, 200);
  const sub = calls.createSubscription[0][0] as Record<string, unknown>;
  assert.equal(sub.trial_period_days, undefined);
  assert.deepEqual(calls.updateUser[0][1], { plan: "builder", status: "active", stripe_subscription_id: "sub_1" });
});

test("returning customer needing 3-D Secure gets a client_secret; declined sub is cancelled", async () => {
  const sca = setup({ user: { status: "canceled" }, sub: { status: "incomplete", latest_payment_intent_status: "requires_action", latest_payment_intent_client_secret: "pi_s" } });
  let body = await (await sca.call({ action: "confirm", plan: "builder", intent_id: "seti_1" })).json();
  assert.equal(body.requires_action, true);
  assert.equal(body.client_secret, "pi_s");
  const declined = setup({ user: { status: "canceled" }, sub: { status: "incomplete", latest_payment_intent_status: "requires_payment_method" } });
  const res = await declined.call({ action: "confirm", plan: "builder", intent_id: "seti_1" });
  assert.equal(res.status, 402);
  assert.deepEqual(declined.calls.cancelSub[0], ["sub_1"]);
});

test("active customers get 409 and unknown actions get 400", async () => {
  assert.equal((await setup({ user: { status: "trialing" } }).call({ action: "prepare", billing, plan: "builder", consent, trial_end: inFourteenDays() })).status, 409);
  assert.equal((await setup().call({ action: "charge" })).status, 400);
});

test("quote returns live Stripe prices and a trial end 14 days out", async () => {
  const { call } = setup();
  const body = await (await call({ action: "quote" })).json();
  assert.equal(body.prices.builder.amount_cents, 7900);
  assert.equal(body.prices.operator.amount_cents, 9900);
  assert.equal(body.prices.lifetime.amount_cents, 49900);
  assert.ok(Math.abs(body.trial_end - inFourteenDays()) < 5);
});

test("prepare refuses a stale trial end, a missing one, and text with the wrong price", async () => {
  const { call, calls } = setup();
  let res = await call({ action: "prepare", billing, plan: "builder", consent, trial_end: inFourteenDays() - 7200 });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "quote_expired");
  res = await call({ action: "prepare", billing, plan: "builder", consent });
  assert.equal(res.status, 409);
  res = await call({ action: "prepare", billing, plan: "builder", consent: { ...consent, disclosure_text: "After the trial: US$59 per month. I agree." }, trial_end: inFourteenDays() });
  assert.equal(res.status, 409);
  assert.equal(calls.recordConsent, undefined);
  assert.equal(calls.createSetupIntent, undefined);
});

test("lifetime: stale price text is refused before a spot is claimed", async () => {
  const { call, calls } = setup();
  const res = await call({ action: "prepare", billing, plan: "lifetime", consent });
  assert.equal(res.status, 409);
  assert.equal(calls.claim, undefined);
});

const taxed = { amount_total: 9559, tax_amount_exclusive: 1659 };

test("tax_preview: disabled returns the plain price; enabled returns Stripe's tax and total", async () => {
  let body = await (await setup().call({ action: "tax_preview", plan: "builder", billing })).json();
  assert.deepEqual(body, {
    enabled: false, tax_cents: 0, total_cents: 7900, currency: "usd", vat_check: { status: "none", message: null },
    plans: { builder: { tax_cents: 0, total_cents: 7900 }, operator: { tax_cents: 0, total_cents: 9900 }, lifetime: { tax_cents: 0, total_cents: 49900 } },
  });
  const t = setup({ tax: true, calc: taxed });
  body = await (await t.call({ action: "tax_preview", plan: "builder", billing: { country: "Netherlands", postal_code: "3962EA" } })).json();
  assert.deepEqual(body, {
    enabled: true, tax_cents: 1659, total_cents: 9559, currency: "usd", vat_check: { status: "none", message: null },
    // The same single Stripe calculation gives the total including 21% for all three plans.
    plans: { builder: { tax_cents: 1659, total_cents: 9559 }, operator: { tax_cents: 2079, total_cents: 11979 }, lifetime: { tax_cents: 10479, total_cents: 60379 } },
  });
  assert.equal(t.calls.createTaxCalculation.length, 1, "Stripe is asked once, not once per plan");
  assert.deepEqual((t.calls.createTaxCalculation[0][0] as Record<string, any>).line_items.map((l: any) => [l.reference, l.amount]), [["builder", 7900], ["operator", 9900], ["lifetime", 49900]]);
  const sent = t.calls.createTaxCalculation[0][0] as Record<string, any>;
  assert.equal(sent.line_items[0].amount, 7900);
  assert.equal(sent.line_items[0].tax_behavior, "exclusive");
  assert.equal(sent.customer_details.address.country, "NL");
  assert.equal(sent.customer_details.address.postal_code, "3962EA");
  assert.equal(sent.customer_details.tax_ids, undefined, "an individual never sends a VAT number");
});

test("tax_preview: invalid billing and an address Stripe cannot place are refused", async () => {
  assert.equal((await setup().call({ action: "tax_preview", plan: "builder", billing: { country: "Narnia" } })).status, 400);
  assert.equal((await setup().call({ action: "tax_preview", plan: "builder", billing: { country: "United States" } })).status, 400);
  const bad = setup({ tax: true, calcError: true });
  const res = await bad.call({ action: "tax_preview", plan: "builder", billing: { country: "Netherlands", postal_code: "0000" } });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).code, "tax_location_invalid");
});

test("prepare with tax: text must contain the total; customer gets address, tax-validated; consent stores tax", async () => {
  const t = setup({ tax: true, calc: taxed });
  let res = await t.call({ action: "prepare", billing, plan: "builder", consent, trial_end: inFourteenDays() });
  assert.equal(res.status, 409, "text without the total is refused");
  assert.equal((await res.json()).code, "quote_expired");
  const withTotal = { ...consent, disclosure_text: "US$79/month + US$16.59 tax = US$95.59/month, charged automatically." };
  res = await t.call({ action: "prepare", billing: { customer_type: "business", legal_name: "Acme BV", address_line1: "Dorpsstraat 1", city: "Houten", country: "Netherlands", postal_code: "3962EA", vat_id: "NL123456789B01" }, plan: "builder", consent: withTotal, trial_end: inFourteenDays() });
  assert.equal(res.status, 200);
  const upd = t.calls.updateCustomer[0][1] as Record<string, any>;
  assert.equal(upd.address.country, "NL");
  assert.equal(upd.address.line1, "Dorpsstraat 1");
  assert.equal(upd.address.city, "Houten");
  assert.equal(upd.name, "Acme BV");
  assert.deepEqual(upd.tax, { validate_location: "immediately" });
  assert.deepEqual(t.calls.createTaxId[0].slice(0, 3), ["cus_1", "eu_vat", "NL123456789B01"]);
  const row = t.calls.recordConsent[0][0] as Record<string, unknown>;
  assert.equal(row.tax_cents, 1659);
  assert.equal(row.total_cents, 9559);
  assert.equal(row.billing_country, "NL");
  assert.equal(row.vat_id_given, true);
});

test("prepare refuses missing billing details", async () => {
  const { call, calls } = setup();
  const res = await call({ action: "prepare", plan: "builder", consent, trial_end: inFourteenDays() });
  assert.equal(res.status, 400);
  assert.equal(calls.recordConsent, undefined);
});

test("subscriptions switch on automatic tax only when STRIPE_TAX_ENABLED", async () => {
  const off = setup({ si: { metadata: { supabase_user_id: USER, plan: "builder", trial_end: "1798000000" } } });
  await off.call({ action: "confirm", plan: "builder", intent_id: "seti_1" });
  assert.deepEqual((off.calls.createSubscription[0][0] as Record<string, unknown>).automatic_tax, { enabled: false });
  const on = setup({ tax: true, si: { metadata: { supabase_user_id: USER, plan: "builder", trial_end: "1798000000" } } });
  await on.call({ action: "confirm", plan: "builder", intent_id: "seti_1" });
  assert.deepEqual((on.calls.createSubscription[0][0] as Record<string, unknown>).automatic_tax, { enabled: true });
});

test("lifetime with tax: a changed invoice total voids the invoice and frees the spot", async () => {
  const t = setup({ tax: true, calc: { amount_total: 60400, tax_amount_exclusive: 10500 }, finalInv: { total: 59900 } });
  const c = { ...lifetimeConsent, disclosure_text: "Pay US$499 once + US$105 tax = US$604 total." };
  const res = await t.call({ action: "prepare", billing, plan: "lifetime", consent: c });
  assert.equal(res.status, 409);
  assert.deepEqual(t.calls.voidInvoice[0], ["in_1"]);
  assert.equal(t.calls.release.length, 1);
});

test("lifetime with unresolvable tax location voids the invoice and frees the spot", async () => {
  const t = setup({ finalInv: { automatic_tax_status: "requires_location_inputs" } });
  const res = await t.call({ action: "prepare", billing, plan: "lifetime", consent: lifetimeConsent });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).code, "tax_location_invalid");
  assert.equal(t.calls.release.length, 1);
});

test("countries: every option on /payment/ has a code; helpers", () => {
  const html = readFileSync(new URL("../../payment/index.html", import.meta.url), "utf8");
  const sel = html.match(/<select id="p-country"[^>]*>([\s\S]*?)<\/select>/)![1];
  const names = [...sel.matchAll(/<option>([^<]+)<\/option>/g)].map((m) => m[1]);
  assert.ok(names.length > 90);
  for (const n of names) assert.ok(COUNTRY_CODES[n], "missing country code for " + n);
  assert.equal(countryCode("Netherlands"), "NL");
  assert.equal(countryCode("toString"), null);
  assert.equal(vatIdType("DE"), "eu_vat");
  assert.equal(vatIdType("GB"), "gb_vat");
  assert.equal(vatIdType("US"), null);
});

test("parseBilling", () => {
  assert.deepEqual(parseBilling({ country: "Netherlands" }), { customer_type: "individual", country_name: "Netherlands", country: "NL", postal_code: null, state: null, vat_id: null, legal_name: null, address_line1: null, city: null });
  assert.equal(parseBilling({ country: "United States" }), null);
  assert.equal(parseBilling({ country: "United States", postal_code: "10001" }), null, "the US needs a state as well as a ZIP");
  assert.equal(parseBilling({ country: "United States", postal_code: "10001", state: "ZZ" }), null);
  assert.equal(parseBilling({ country: "United States", postal_code: "10001", state: "ny" })!.state, "NY");
  assert.equal(parseBilling({ country: "Germany", postal_code: "10115", state: "NY" })!.state, null, "state only counts for the US");
  assert.equal(parseBilling({ country: "Canada", postal_code: "<b>" }), null);
  assert.equal(parseBilling({ customer_type: "business", legal_name: "A GmbH", address_line1: "Str 1", city: "Berlin", postal_code: "10115", country: "Germany", vat_id: "x" }), null);
  assert.equal(parseBilling(null), null);
});

test("validateConsent", () => {
  assert.ok(validateConsent(consent));
  assert.equal(validateConsent({ ...consent, accepted: false }), null);
  assert.equal(validateConsent({ ...consent, disclosure_text: "short" }), null);
  assert.equal(validateConsent({ ...consent, terms_version: "<script>" }), null);
  assert.equal(validateConsent({ ...consent, immediate_performance: undefined }), null);
  assert.equal(validateConsent(null), null);
});

test("UK is blocked: tax_preview, trial prepare and Lifetime prepare are refused before anything is created", async () => {
  const uk = { country: "United Kingdom", postal_code: "SW1A 1AA" };
  const t = setup({ tax: true });
  let res = await t.call({ action: "tax_preview", plan: "builder", billing: uk });
  assert.equal(res.status, 403);
  let body = await res.json();
  assert.equal(body.code, "country_blocked");
  assert.equal(body.error, COUNTRY_BLOCKED_MESSAGE);
  assert.equal(t.calls.createTaxCalculation, undefined);

  res = await t.call({ action: "prepare", billing: uk, plan: "builder", trial_end: inFourteenDays(), consent });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, "country_blocked");

  res = await t.call({ action: "prepare", billing: uk, plan: "lifetime", consent: lifetimeConsent });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, "country_blocked");

  // Refused even without consent text, and for a returning customer.
  const r = setup({ user: { status: "canceled" } });
  assert.equal((await r.call({ action: "prepare", billing: uk, plan: "builder" })).status, 403);

  for (const name of ["recordConsent", "createCustomer", "createSetupIntent", "createSubscription", "claim", "createInvoice", "updateCustomer"]) {
    assert.equal(t.calls[name], undefined, name + " must not run for a blocked country");
    assert.equal(r.calls[name], undefined, name + " must not run for a blocked country");
  }
});

test("other countries are not blocked, and the UK maps to the ISO code GB", () => {
  assert.equal(countryCode("United Kingdom"), "GB");
  assert.deepEqual(BLOCKED_COUNTRIES, ["GB"]);
  assert.equal(isCountryBlocked("GB"), true);
  for (const c of ["NL", "DE", "US", "IE", "AU", "NZ", "SG", "CA"]) assert.equal(isCountryBlocked(c), false);
  assert.equal(isCountryBlocked(null), false);
  for (const code of Object.values(COUNTRY_CODES)) assert.match(code, /^[A-Z]{2}$/);
  assert.ok(!Object.values(COUNTRY_CODES).includes("UK"), "UK is not an ISO country code; Stripe needs GB");
});

test("the payment page blocks exactly the countries the server blocks", async () => {
  const html = readFileSync(new URL("../../payment/index.html", import.meta.url), "utf8");
  const list = html.match(/var BLOCKED_COUNTRIES = \[([^\]]*)\];/);
  assert.ok(list, "payment page has no BLOCKED_COUNTRIES");
  const names = [...list![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(names.map((n) => countryCode(n)).sort(), [...BLOCKED_COUNTRIES].sort());
  assert.ok(html.includes("function countryBlocked()"));
  assert.match(html, /btn\.disabled = !\(QUOTE && !countryBlocked\(\)/);
});

const deBusiness = { customer_type: "business", legal_name: "Muster GmbH", address_line1: "Hauptstrasse 1", city: "Berlin", postal_code: "10115", country: "Germany", vat_id: "de 123 456 789" };
const zeroTax = { amount_total: 7900, tax_amount_exclusive: 0 };

test("parseBilling: a business needs legal name, address and postal code; an individual's VAT number is ignored", () => {
  const ok = parseBilling(deBusiness)!;
  assert.equal(ok.customer_type, "business");
  assert.equal(ok.vat_id, "DE123456789");
  assert.equal(ok.legal_name, "Muster GmbH");
  for (const missing of ["legal_name", "address_line1", "city", "postal_code"]) {
    assert.equal(parseBilling({ ...deBusiness, [missing]: "" }), null, missing + " is required for a business");
  }
  const person = parseBilling({ ...deBusiness, customer_type: "individual" })!;
  assert.equal(person.vat_id, null);
  assert.equal(person.legal_name, null);
  assert.equal(parseBilling({ ...deBusiness, customer_type: undefined })!.customer_type, "individual");
});

test("German business with a valid VAT number: VIES checked, number sent to Stripe Tax, 0% VAT, result stored with date", async () => {
  const t = setup({ tax: true, calc: zeroTax, vies: "valid" });
  const prev = await (await t.call({ action: "tax_preview", plan: "builder", billing: deBusiness })).json();
  assert.deepEqual(t.calls.vies[0], ["DE", "123456789"]);
  assert.equal(prev.vat_check.status, "valid");
  assert.equal(prev.tax_cents, 0);
  const sent = t.calls.createTaxCalculation[0][0] as Record<string, any>;
  assert.deepEqual(sent.customer_details.tax_ids, [{ type: "eu_vat", value: "DE123456789" }]);

  const withText = { ...consent, disclosure_text: "After the trial: US$79/month, renewing monthly until you cancel." };
  const res = await t.call({ action: "prepare", billing: deBusiness, plan: "builder", consent: withText, trial_end: inFourteenDays() });
  assert.equal(res.status, 200);
  assert.deepEqual(t.calls.clearTaxIds[0], ["cus_1"]);
  assert.deepEqual(t.calls.createTaxId[0].slice(0, 3), ["cus_1", "eu_vat", "DE123456789"]);
  const profile = t.calls.saveBillingProfile[0][0] as Record<string, any>;
  assert.equal(profile.customer_type, "business");
  assert.equal(profile.legal_name, "Muster GmbH");
  assert.equal(profile.vat_number, "DE123456789");
  assert.equal(profile.vies_status, "valid");
  assert.equal(profile.vies_name, "ACME GMBH");
  assert.ok(!Number.isNaN(Date.parse(profile.vies_checked_at)));
  const row = t.calls.recordConsent[0][0] as Record<string, any>;
  assert.equal(row.customer_type, "business");
  assert.equal(row.vat_status, "valid");
  const upd = t.calls.updateCustomer[0][1] as Record<string, any>;
  assert.equal(upd.name, "Muster GmbH");
  assert.equal(upd.address.line1, "Hauptstrasse 1");
});

test("German business with an invalid VAT number is treated as a consumer: no number sent, VAT charged", async () => {
  const t = setup({ tax: true, calc: taxed, vies: "invalid" });
  const prev = await (await t.call({ action: "tax_preview", plan: "builder", billing: deBusiness })).json();
  assert.equal(prev.vat_check.status, "invalid");
  assert.match(prev.vat_check.message, /consumer/);
  assert.equal(prev.tax_cents, 1659);
  assert.equal((t.calls.createTaxCalculation[0][0] as Record<string, any>).customer_details.tax_ids, undefined);
  const withTotal = { ...consent, disclosure_text: "US$79/month + US$16.59 tax = US$95.59/month, charged automatically." };
  const res = await t.call({ action: "prepare", billing: deBusiness, plan: "builder", consent: withTotal, trial_end: inFourteenDays() });
  assert.equal(res.status, 200);
  assert.equal(t.calls.createTaxId, undefined);
  assert.deepEqual(t.calls.clearTaxIds[0], ["cus_1"], "old tax ids are always removed");
  assert.equal((t.calls.saveBillingProfile[0][0] as Record<string, any>).vies_status, "invalid");
});

test("VIES down or failing: treated as a consumer, never 0% VAT", async () => {
  for (const vies of ["unavailable", "throws"] as const) {
    const t = setup({ tax: true, calc: taxed, vies });
    const prev = await (await t.call({ action: "tax_preview", plan: "builder", billing: deBusiness })).json();
    assert.equal(prev.vat_check.status, "unavailable", vies);
    assert.match(prev.vat_check.message, /not available/);
    assert.equal(prev.tax_cents, 1659);
    assert.equal((t.calls.createTaxCalculation[0][0] as Record<string, any>).customer_details.tax_ids, undefined);
  }
});

test("VAT number rules: individuals and non-EU countries skip VIES; prefix must match the country; Greece uses EL", async () => {
  let t = setup({ tax: true, calc: taxed });
  await t.call({ action: "tax_preview", plan: "builder", billing: { ...deBusiness, customer_type: "individual" } });
  assert.equal(t.calls.vies, undefined, "an individual is never checked");

  t = setup({ tax: true, calc: taxed });
  const ch = await (await t.call({ action: "tax_preview", plan: "builder", billing: { ...deBusiness, country: "Switzerland", vat_id: "CHE123456789" } })).json();
  assert.equal(ch.vat_check.status, "none");
  assert.equal(t.calls.vies, undefined);

  t = setup({ tax: true, calc: taxed });
  const wrong = await (await t.call({ action: "tax_preview", plan: "builder", billing: { ...deBusiness, vat_id: "FR12345678901" } })).json();
  assert.equal(wrong.vat_check.status, "invalid");
  assert.match(wrong.vat_check.message, /start with DE/);
  assert.equal(t.calls.vies, undefined, "a wrong prefix is refused without calling VIES");

  t = setup({ tax: true, calc: zeroTax });
  await t.call({ action: "tax_preview", plan: "builder", billing: { ...deBusiness, country: "Greece", vat_id: "EL123456789" } });
  assert.deepEqual(t.calls.vies[0], ["EL", "123456789"]);
});

test("a business without a VAT number is a normal consumer-style sale and is still stored as a business", async () => {
  const t = setup({ tax: true, calc: taxed });
  const withTotal = { ...consent, disclosure_text: "US$79/month + US$16.59 tax = US$95.59/month, charged automatically." };
  const res = await t.call({ action: "prepare", billing: { ...deBusiness, vat_id: "" }, plan: "builder", consent: withTotal, trial_end: inFourteenDays() });
  assert.equal(res.status, 200);
  assert.equal(t.calls.vies, undefined);
  const profile = t.calls.saveBillingProfile[0][0] as Record<string, any>;
  assert.equal(profile.customer_type, "business");
  assert.equal(profile.vies_status, null);
  assert.equal(profile.vat_number, null);
});

test("a UK business is still blocked before any VAT check", async () => {
  const t = setup({ tax: true });
  const res = await t.call({ action: "tax_preview", plan: "builder", billing: { ...deBusiness, country: "United Kingdom", vat_id: "GB123456789" } });
  assert.equal(res.status, 403);
  assert.equal(t.calls.vies, undefined);
});

test("the payment page asks for individual or business and sends the business fields to the server", () => {
  const html = readFileSync(new URL("../../payment/index.html", import.meta.url), "utf8");
  for (const id of ["p-type-individual", "p-type-business", "p-legal-name", "p-address", "p-city", "p-vat"]) {
    assert.ok(html.includes(`id="${id}"`), "missing field " + id);
  }
  assert.match(html, /customer_type: biz \? 'business' : 'individual'/);
  assert.match(html, /legal_name: biz \?/);
  assert.match(html, /function businessFieldsOk\(\)/);
  assert.match(html, /taxNeedsPostal\(country\)\{ return .*isBusiness\(\)/);
  // The VAT number is only offered to businesses.
  assert.match(html, /const showVat = biz && VAT_COUNTRIES/);
  assert.ok(!html.includes("VAT number (optional, for businesses)"));
});

test("tax_preview: the requested plan's tax and total match what the page will show for it; zero tax for a verified business", async () => {
  const t = setup({ tax: true, calc: taxed });
  const op = await (await t.call({ action: "tax_preview", plan: "operator", billing })).json();
  assert.equal(op.tax_cents, 2079);
  assert.equal(op.total_cents, 11979);
  assert.deepEqual(op.plans.operator, { tax_cents: 2079, total_cents: 11979 });
  const life = await (await t.call({ action: "tax_preview", plan: "lifetime", billing })).json();
  assert.equal(life.total_cents, 60379);

  const z = setup({ tax: true, calc: zeroTax, vies: "valid" });
  const body = await (await z.call({ action: "tax_preview", plan: "builder", billing: deBusiness })).json();
  assert.deepEqual(body.plans, { builder: { tax_cents: 0, total_cents: 7900 }, operator: { tax_cents: 0, total_cents: 9900 }, lifetime: { tax_cents: 0, total_cents: 49900 } });
});

test("prepare accepts the Operator and Lifetime totals from the same calculation", async () => {
  const t = setup({ tax: true, calc: taxed });
  const text = { ...consent, disclosure_text: "US$99/month + US$20.79 tax = US$119.79/month, charged automatically." };
  const res = await t.call({ action: "prepare", billing, plan: "operator", consent: text, trial_end: inFourteenDays() });
  assert.equal(res.status, 200);
  assert.equal((t.calls.recordConsent[0][0] as Record<string, any>).total_cents, 11979);
});

test("the payment page shows the total including tax from one calculation, for all plans, in the payment section only (plan tiles stay plain)", () => {
  const html = readFileSync(new URL("../../payment/index.html", import.meta.url), "utf8");
  assert.match(html, /function taxForPlan\(plan\)/);
  assert.match(html, /TAX\.plans\[plan\]/);
  // Switching plan must not ask Stripe again: the plan is not part of the cache key.
  assert.match(html, /function billingKey\(\)\{ const b = billingInput\(\); return b\.customer_type/);
  assert.ok(!/function billingKey\(\)\{[^}]*currentPlan/.test(html), "billingKey must not depend on the plan");
  // The plan tiles show the plain price only; tax and the total live in the payment section.
  assert.ok(!/'incl\. ' \+ moneyFromCents/.test(html), "plan tiles must not show tax");
  assert.match(html, /el\.textContent = m \+ per;/);
  assert.match(html, /const ctaMoney = /);
});

const usBilling = { country: "United States", state: "ny", postal_code: "10001" };

test("US buyer: state and ZIP go to Stripe Tax, the Stripe customer, the consent record and the billing profile", async () => {
  const t = setup({ tax: true, calc: taxed });
  assert.equal((await t.call({ action: "tax_preview", plan: "builder", billing: { country: "United States", postal_code: "10001" } })).status, 400, "state is required");
  await t.call({ action: "tax_preview", plan: "builder", billing: usBilling });
  const sent = t.calls.createTaxCalculation[0][0] as Record<string, any>;
  assert.deepEqual(sent.customer_details.address, { country: "US", postal_code: "10001", state: "NY" });

  const withTotal = { ...consent, disclosure_text: "US$79/month + US$16.59 tax = US$95.59/month, charged automatically." };
  const res = await t.call({ action: "prepare", billing: usBilling, plan: "builder", consent: withTotal, trial_end: inFourteenDays() });
  assert.equal(res.status, 200);
  const upd = t.calls.updateCustomer[0][1] as Record<string, any>;
  assert.equal(upd.address.state, "NY");
  assert.equal(upd.address.postal_code, "10001");
  const row = t.calls.recordConsent[0][0] as Record<string, any>;
  assert.equal(row.billing_country, "US");
  assert.equal(row.billing_state, "NY");
  assert.equal(row.billing_postal_code, "10001");
  const profile = t.calls.saveBillingProfile[0][0] as Record<string, any>;
  assert.equal(profile.state, "NY");
  assert.equal(profile.postal_code, "10001");
});

test("card country is saved after a trial or restart is confirmed", async () => {
  const si = { metadata: { supabase_user_id: USER, plan: "builder", consent_id: "consent-1", trial_end: "1798000000" } };
  const t = setup({ si, card: { country: "DE", brand: "mastercard" } });
  assert.equal((await t.call({ action: "confirm", plan: "builder", intent_id: "seti_1" })).status, 200);
  assert.deepEqual(t.calls.lookupCard[0], [{ payment_method: "pm_1" }]);
  assert.deepEqual(t.calls.saveCardEvidence[0], [USER, "consent-1", { country: "DE", brand: "mastercard" }]);

  const r = setup({ user: { status: "canceled" }, si: { metadata: { supabase_user_id: USER, plan: "builder", consent_id: "consent-2" } }, sub: { status: "active" }, card: { country: "NL", brand: "visa" } });
  assert.equal((await r.call({ action: "confirm", plan: "builder", intent_id: "seti_1" })).status, 200);
  assert.deepEqual(r.calls.saveCardEvidence[0].slice(0, 2), [USER, "consent-2"]);
});

test("card country is saved after a Lifetime payment, read from the payment intent", async () => {
  const t = setup({ inv: { metadata: { supabase_user_id: USER, plan: "lifetime", consent_id: "consent-9" } }, card: { country: "US", brand: "visa" } });
  assert.equal((await t.call({ action: "confirm", plan: "lifetime", intent_id: "in_1" })).status, 200);
  assert.deepEqual(t.calls.lookupCard[0], [{ payment_intent: "pi_1" }]);
  assert.deepEqual(t.calls.saveCardEvidence[0], [USER, "consent-9", { country: "US", brand: "visa" }]);
});

test("a failing card lookup never blocks the sale; no card details means nothing saved", async () => {
  const si = { metadata: { supabase_user_id: USER, plan: "builder", consent_id: "consent-1", trial_end: "1798000000" } };
  const t = setup({ si, card: "throws" });
  const res = await t.call({ action: "confirm", plan: "builder", intent_id: "seti_1" });
  assert.equal(res.status, 200);
  assert.ok(t.calls.createSubscription, "the trial still starts");
  assert.equal(t.calls.saveCardEvidence, undefined);

  const n = setup({ si, card: null });
  assert.equal((await n.call({ action: "confirm", plan: "builder", intent_id: "seti_1" })).status, 200);
  assert.equal(n.calls.saveCardEvidence, undefined);
});

test("the payment page asks for a US state, and the options match the server's list", async () => {
  const html = readFileSync(new URL("../../payment/index.html", import.meta.url), "utf8");
  const { US_STATES } = await import("../../supabase/functions/stripe-setup/countries.ts");
  const sel = html.match(/<select id="p-state"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(sel, "payment page has no state select");
  const options = [...sel![1].matchAll(/<option value="([A-Z]{2})">([^<]+)<\/option>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(Object.fromEntries(options), US_STATES);
  assert.match(html, /state: document\.getElementById\('p-country'\)\.value === 'United States'/);
  assert.match(html, /function locationOk\(\)/);
  assert.match(html, /!countryBlocked\(\) && locationOk\(\)/);
});

test("business buyers: the payment page asks for tax only once name, address and city are filled in", () => {
  const html = readFileSync(new URL("../../payment/index.html", import.meta.url), "utf8");
  assert.match(html, /function onBusinessInput\(\)/);
  for (const id of ["p-legal-name", "p-address", "p-city"]) {
    assert.match(html, new RegExp('id="' + id + '"[^>]*oninput="onBusinessInput\\(\\)"'));
  }
  assert.match(html, /if \(!businessFieldsOk\(\)\) \{ TAX = null; return; \}/);
  assert.match(html, /country && businessFieldsOk\(\) && /);
});

// ---- VIES answers, in the shape the real service sends (GET .../rest-api/ms/{country}/vat/{number}) ----

test("VIES: a valid number is read from isValid, with name and address", () => {
  const r = parseViesResponse({ isValid: true, requestDate: "2026-12-09T00:10:00.000Z", userError: "VALID", name: "ACME GMBH", address: "HAUPTSTRASSE 1\n10115 BERLIN", originalVatNumber: "123456789", vatNumber: "123456789" });
  assert.equal(r.status, "valid");
  assert.equal(r.name, "ACME GMBH");
  assert.match(String(r.address), /BERLIN/);
});

test("VIES: placeholder name and address ('---') are dropped", () => {
  const r = parseViesResponse({ isValid: true, userError: "VALID", name: "---", address: "---" });
  assert.equal(r.status, "valid");
  assert.equal(r.name, null);
  assert.equal(r.address, null);
});

test("VIES: an unknown number is invalid", () => {
  assert.equal(parseViesResponse({ isValid: false, userError: "INVALID", name: "---", address: "---" }).status, "invalid");
  assert.equal(parseViesResponse({ isValid: false, userError: "INVALID_INPUT" }).status, "invalid");
});

test("VIES: outages and limits are 'unavailable', even when the service says isValid: false", () => {
  for (const userError of ["MS_UNAVAILABLE", "SERVICE_UNAVAILABLE", "MS_MAX_CONCURRENT_REQ", "GLOBAL_MAX_CONCURRENT_REQ", "TIMEOUT", "VAT_BLOCKED", "IP_BLOCKED"]) {
    assert.equal(parseViesResponse({ isValid: false, userError }).status, "unavailable", userError);
  }
  assert.equal(parseViesResponse({ isValid: true, userError: "MS_UNAVAILABLE" }).status, "unavailable");
});

test("VIES: the older `valid` field still works, and garbage is 'unavailable'", () => {
  assert.equal(parseViesResponse({ valid: true, userError: "VALID" }).status, "valid");
  assert.equal(parseViesResponse({ valid: false, userError: "INVALID" }).status, "invalid");
  for (const bad of [null, undefined, "x", 42, {}, { userError: "VALID" }, { isValid: "true" }]) {
    assert.equal(parseViesResponse(bad).status, "unavailable");
  }
});

function fakeFetch(answers: Array<{ ok?: boolean; status?: number; body?: string } | Error>) {
  const calls: Array<{ url: string; method: string }> = [];
  const fn = async (url: string, init: Record<string, unknown>) => {
    calls.push({ url, method: String(init.method) });
    const a = answers[calls.length - 1] ?? new Error("no more answers");
    if (a instanceof Error) throw a;
    return { ok: a.ok ?? true, status: a.status ?? 200, text: async () => a.body ?? "" };
  };
  return { fn, calls };
}

test("VIES lookup: asks the check-vat-number address first, with country and number, and returns a valid answer", async () => {
  const f = fakeFetch([{ body: JSON.stringify({ valid: true, name: "SAP SE", address: "WALLDORF" }) }]);
  const logs: string[] = [];
  const r = await lookupVies(f.fn, "DE", "143454214", (m) => logs.push(String(m)));
  assert.equal(r.status, "valid");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].method, "POST");
  assert.match(f.calls[0].url, /vies\/rest-api\/check-vat-number$/);
  assert.match(logs[0], /HTTP 200/);
});

test("VIES lookup: when the first address fails, the second one is tried", async () => {
  const f = fakeFetch([{ ok: false, status: 500, body: "boom" }, { body: JSON.stringify({ isValid: true, userError: "VALID", name: "---", address: "---" }) }]);
  const r = await lookupVies(f.fn, "DE", "143454214");
  assert.equal(r.status, "valid");
  assert.deepEqual(f.calls.map((c) => c.method), ["POST", "GET"]);
  assert.match(f.calls[1].url, /ms\/DE\/vat\/143454214$/);
});

test("VIES lookup: a clear 'invalid' is final, an outage tries the second address, and total failure is 'unavailable'", async () => {
  const invalid = fakeFetch([{ body: JSON.stringify({ valid: false, userError: "INVALID" }) }]);
  assert.equal((await lookupVies(invalid.fn, "DE", "999999999")).status, "invalid");
  assert.equal(invalid.calls.length, 1);
  const outage = fakeFetch([{ body: JSON.stringify({ valid: false, userError: "MS_UNAVAILABLE" }) }, { body: JSON.stringify({ isValid: false, userError: "MS_UNAVAILABLE" }) }]);
  assert.equal((await lookupVies(outage.fn, "DE", "143454214")).status, "unavailable");
  assert.equal(outage.calls.length, 2);
  const down = fakeFetch([new Error("network down"), { ok: false, status: 403, body: "forbidden" }]);
  assert.equal((await lookupVies(down.fn, "DE", "143454214")).status, "unavailable");
});

test("VIES lookup: an answer that is not JSON counts as unavailable, never as valid", async () => {
  const f = fakeFetch([{ body: "<html>maintenance</html>" }, { body: "<html>maintenance</html>" }]);
  assert.equal((await lookupVies(f.fn, "DE", "143454214")).status, "unavailable");
});

test("VIES: the function wiring uses lookupVies and logs to the function log", () => {
  const src = readFileSync(new URL("../../supabase/functions/stripe-setup/index.ts", import.meta.url), "utf8");
  assert.match(src, /import \{ createStripeSetupHandler, lookupVies \} from '\.\/handler\.ts'/);
  assert.match(src, /lookupVies\(\(url, init\) => fetch\(url, init as RequestInit\), prefix, number, console\.log\)/);
  assert.ok(!/data\?\.valid/.test(src), "index.ts must not read the answer field itself");
});

test("a Dutch business with a verified number still pays VAT, and the message says so", async () => {
  const nlBusiness = { ...deBusiness, country: "Netherlands", vat_id: "NL005494142B97", postal_code: "3962 EA" };
  const t = setup({ tax: true, calc: taxed, vies: "valid" });
  const prev = await (await t.call({ action: "tax_preview", plan: "builder", billing: nlBusiness })).json();
  assert.equal(prev.vat_check.status, "valid");
  assert.ok(prev.tax_cents > 0);
  assert.match(prev.vat_check.message, /VAT still applies/);
  assert.ok(!/reverse charge/i.test(prev.vat_check.message));
});

test("payment page: a verified VAT number says 'VAT reverse-charged to you', other zero-tax cases keep 'no tax added for your location'", () => {
  const html = readFileSync(new URL("../../payment/index.html", import.meta.url), "utf8");
  assert.match(html, /TAX\.vat_check && TAX\.vat_check\.status === 'valid'/);
  assert.match(html, /'\(VAT reverse-charged to you\)' : '\(no tax added for your location\)'/);
  assert.ok(!/money \+ '\/month \(no tax added for your location\)'/.test(html), "the wording must come from noTaxNote");
  assert.equal((html.match(/noTaxNote/g) ?? []).length >= 4, true);
});

test("payment page: business fields follow a natural order (name, country, state, street, postal code, city, VAT number)", () => {
  const html = readFileSync(new URL("../../payment/index.html", import.meta.url), "utf8");
  const order = ["p-type-business", "p-legal-name", "p-country", "p-state", "p-address", "p-postal", "p-city", "p-vat"].map((id) => html.indexOf('id="' + id + '"'));
  assert.ok(order.every((i) => i > 0), "every field exists");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "fields are in the expected order");
  assert.ok(!html.includes('id="business-fields"'));
  assert.equal((html.match(/class="field biz-only"/g) ?? []).length, 3);
  assert.match(html, /querySelectorAll\('\.biz-only'\)/);
});
