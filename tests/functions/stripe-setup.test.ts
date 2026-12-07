import assert from "node:assert/strict";
import test from "node:test";

import { readStripeSetupConfig } from "../../supabase/functions/stripe-setup/config.ts";
import { BLOCKED_COUNTRIES, COUNTRY_BLOCKED_MESSAGE, createStripeSetupHandler, isCountryBlocked, parseBilling, validateConsent } from "../../supabase/functions/stripe-setup/handler.ts";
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

function setup(over: { user?: Record<string, unknown> | null; claim?: boolean; si?: Record<string, unknown>; inv?: Record<string, unknown>; finalInv?: Record<string, unknown>; sub?: Record<string, unknown>; tax?: boolean; calcError?: boolean; calc?: { amount_total: number; tax_amount_exclusive: number } } = {}) {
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
    stripe: {
      createCustomer: async (p, k) => { rec("createCustomer", p, k); return { id: "cus_1" }; },
      createSetupIntent: async (p, k) => { rec("createSetupIntent", p, k); return { id: "seti_1", client_secret: "seti_1_secret" }; },
      retrieveSetupIntent: async () => ({ id: "seti_1", status: "succeeded", customer: "cus_1", payment_method: "pm_1", metadata: { supabase_user_id: USER, plan: "builder" }, ...over.si }) as never,
      updateCustomer: async (id, p) => rec("updateCustomer", id, p),
      createTaxId: async (...a) => rec("createTaxId", ...a),
      createTaxCalculation: async (p) => { rec("createTaxCalculation", p); if (over.calcError) throw Object.assign(new Error("bad address"), { code: "customer_tax_location_invalid" }); return { id: "taxcalc_1", ...(over.calc ?? { amount_total: 7900, tax_amount_exclusive: 0 }) }; },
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
  assert.deepEqual(body, { enabled: false, tax_cents: 0, total_cents: 7900, currency: "usd" });
  const t = setup({ tax: true, calc: taxed });
  body = await (await t.call({ action: "tax_preview", plan: "builder", billing: { country: "Netherlands", postal_code: "3962EA", vat_id: "nl 123456789b01" } })).json();
  assert.deepEqual(body, { enabled: true, tax_cents: 1659, total_cents: 9559, currency: "usd" });
  const sent = t.calls.createTaxCalculation[0][0] as Record<string, any>;
  assert.equal(sent.line_items[0].amount, 7900);
  assert.equal(sent.line_items[0].tax_behavior, "exclusive");
  assert.equal(sent.customer_details.address.country, "NL");
  assert.equal(sent.customer_details.address.postal_code, "3962EA");
  assert.deepEqual(sent.customer_details.tax_ids, [{ type: "eu_vat", value: "NL123456789B01" }]);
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
  res = await t.call({ action: "prepare", billing: { country: "Netherlands", postal_code: "3962EA", vat_id: "NL123456789B01" }, plan: "builder", consent: withTotal, trial_end: inFourteenDays() });
  assert.equal(res.status, 200);
  const upd = t.calls.updateCustomer[0][1] as Record<string, any>;
  assert.equal(upd.address.country, "NL");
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
  assert.deepEqual(parseBilling({ country: "Netherlands" }), { country_name: "Netherlands", country: "NL", postal_code: null, vat_id: null });
  assert.equal(parseBilling({ country: "United States" }), null);
  assert.equal(parseBilling({ country: "United States", postal_code: "10001" })!.country, "US");
  assert.equal(parseBilling({ country: "Canada", postal_code: "<b>" }), null);
  assert.equal(parseBilling({ country: "Germany", vat_id: "x" }), null);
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
