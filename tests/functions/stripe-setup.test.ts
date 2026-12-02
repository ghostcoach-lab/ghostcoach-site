import assert from "node:assert/strict";
import test from "node:test";

import { readStripeSetupConfig } from "../../supabase/functions/stripe-setup/config.ts";
import { createStripeSetupHandler, validateConsent } from "../../supabase/functions/stripe-setup/handler.ts";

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
const inFourteenDays = () => Math.floor(Date.now() / 1000) + 14 * 86400;

function setup(over: { user?: Record<string, unknown> | null; claim?: boolean; si?: Record<string, unknown>; pi?: Record<string, unknown>; sub?: Record<string, unknown> } = {}) {
  const calls: Record<string, unknown[][]> = {};
  const rec = (name: string, ...args: unknown[]) => { (calls[name] ??= []).push(args); };
  const user = over.user === null ? null : { email: "a@b.co", plan: "builder", stripe_customer_id: null, status: "pending", ...over.user };
  const config = readStripeSetupConfig((n) => ({ STRIPE_PRICE_BUILDER: "price_b", STRIPE_PRICE_OPERATOR: "price_o" } as Record<string, string>)[n]);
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
      createPaymentIntent: async (p, k) => { rec("createPaymentIntent", p, k); return { id: "pi_1", client_secret: "pi_1_secret" }; },
      retrievePaymentIntent: async () => ({ id: "pi_1", status: "succeeded", customer: "cus_1", payment_method: "pm_1", metadata: { supabase_user_id: USER, plan: "lifetime" }, ...over.pi }) as never,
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
  const res = await call({ action: "prepare", plan: "builder" });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "consent_required");
  assert.equal(calls.createSetupIntent, undefined);
  assert.equal(calls.recordConsent, undefined);
});

test("trial prepare: records consent with ip, creates SetupIntent for off-session use, no charge", async () => {
  const { call, calls } = setup();
  const res = await call({ action: "prepare", plan: "builder", consent, trial_end: inFourteenDays() });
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
  await call({ action: "prepare", plan: "operator", consent: { ...consent, disclosure_text: "US$99 per month after the trial. I agree." }, trial_end: inFourteenDays() });
  assert.equal(calls.createCustomer, undefined);
  assert.equal((calls.createSetupIntent[0][0] as Record<string, unknown>).customer, "cus_old");
});

test("lifetime prepare: claims a spot, creates a PaymentIntent that allows 3-D Secure", async () => {
  const { call, calls } = setup();
  const res = await call({ action: "prepare", plan: "lifetime", consent: lifetimeConsent });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).client_secret, "pi_1_secret");
  assert.deepEqual(calls.claim[0], [USER, 50]);
  const pi = calls.createPaymentIntent[0][0] as Record<string, unknown>;
  assert.equal(pi.amount, 49900);
  assert.equal(pi.confirm, undefined);
  assert.equal(pi.currency, "usd");
  assert.deepEqual(pi.automatic_payment_methods, { enabled: true, allow_redirects: "never" });
});

test("lifetime sold out returns 409 and creates nothing", async () => {
  const { call, calls } = setup({ claim: false });
  const res = await call({ action: "prepare", plan: "lifetime", consent: lifetimeConsent });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "lifetime_sold_out");
  assert.equal(calls.createPaymentIntent, undefined);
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
    stripe: { retrievePrice: async () => ({ unit_amount: 7900, currency: "usd", interval: "month" }) } as never,
  });
  const res = await failing(new Request("https://x.test/", { method: "POST", headers: { Authorization: "Bearer t" }, body: JSON.stringify({ action: "prepare", plan: "lifetime", consent: lifetimeConsent }) }));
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

test("lifetime confirm: succeeded payment marks spot paid and user active", async () => {
  const { call, calls } = setup();
  const res = await call({ action: "confirm", plan: "lifetime", intent_id: "pi_1" });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.confirmSpot[0], [USER, "pi_1"]);
  assert.deepEqual(calls.updateUser[0][1], { plan: "lifetime", status: "active" });
});

test("lifetime confirm: unpaid intent releases the spot and grants nothing; foreign intent refused", async () => {
  const unpaid = setup({ pi: { status: "requires_payment_method" } });
  let r = await unpaid.call({ action: "confirm", plan: "lifetime", intent_id: "pi_1" });
  assert.equal(r.status, 402);
  assert.equal(unpaid.calls.release.length, 1);
  assert.equal(unpaid.calls.updateUser, undefined);
  r = await setup({ pi: { metadata: { supabase_user_id: "x", plan: "lifetime" } } }).call({ action: "confirm", plan: "lifetime", intent_id: "pi_1" });
  assert.equal(r.status, 403);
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
  assert.equal((await setup({ user: { status: "trialing" } }).call({ action: "prepare", plan: "builder", consent, trial_end: inFourteenDays() })).status, 409);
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
  let res = await call({ action: "prepare", plan: "builder", consent, trial_end: inFourteenDays() - 7200 });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "quote_expired");
  res = await call({ action: "prepare", plan: "builder", consent });
  assert.equal(res.status, 409);
  res = await call({ action: "prepare", plan: "builder", consent: { ...consent, disclosure_text: "After the trial: US$59 per month. I agree." }, trial_end: inFourteenDays() });
  assert.equal(res.status, 409);
  assert.equal(calls.recordConsent, undefined);
  assert.equal(calls.createSetupIntent, undefined);
});

test("lifetime: stale price text is refused before a spot is claimed", async () => {
  const { call, calls } = setup();
  const res = await call({ action: "prepare", plan: "lifetime", consent });
  assert.equal(res.status, 409);
  assert.equal(calls.claim, undefined);
});

test("validateConsent", () => {
  assert.ok(validateConsent(consent));
  assert.equal(validateConsent({ ...consent, accepted: false }), null);
  assert.equal(validateConsent({ ...consent, disclosure_text: "short" }), null);
  assert.equal(validateConsent({ ...consent, terms_version: "<script>" }), null);
  assert.equal(validateConsent({ ...consent, immediate_performance: undefined }), null);
  assert.equal(validateConsent(null), null);
});
