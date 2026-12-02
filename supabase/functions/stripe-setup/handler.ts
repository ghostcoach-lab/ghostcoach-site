// GhostCoach checkout handler. Two steps, both called by /payment/:
//   prepare  - records consent, reserves a Lifetime spot if needed, and returns a Stripe
//              client_secret. The page confirms it with Stripe.js, which runs 3-D Secure
//              when the bank asks for it.
//   confirm  - re-reads the result from Stripe (never trusts the browser), then starts the
//              trial / subscription / Lifetime access and updates the users row.
// All outside systems are injected so tests can run without Stripe or Supabase.

import type { StripeSetupConfig } from "./config.ts";

export type Plan = "builder" | "operator" | "lifetime";
const PLANS: Plan[] = ["builder", "operator", "lifetime"];

export interface UserRecord {
  email: string;
  plan: string | null;
  stripe_customer_id: string | null;
  status: string;
}

export interface ConsentInput {
  accepted: boolean;
  immediate_performance: boolean;
  terms_version: string;
  disclosure_text: string;
  price_display?: string;
  first_charge_date?: string;
}

export interface StripeSetupDeps {
  config: StripeSetupConfig;
  authenticate(token: string): Promise<{ userId: string } | null>;
  loadUser(userId: string): Promise<UserRecord | null>;
  updateUser(userId: string, fields: Record<string, unknown>): Promise<void>;
  recordConsent(row: Record<string, unknown>): Promise<string>;
  attachConsentIntent(consentId: string, field: "setup_intent_id" | "payment_intent_id", id: string): Promise<void>;
  claimLifetimeSpot(userId: string, limit: number): Promise<boolean>;
  confirmLifetimeSpot(userId: string, paymentIntentId: string): Promise<void>;
  releaseLifetimeSpot(userId: string): Promise<void>;
  stripe: {
    createCustomer(params: Record<string, unknown>, idempotencyKey: string): Promise<{ id: string }>;
    createSetupIntent(params: Record<string, unknown>, idempotencyKey: string): Promise<{ id: string; client_secret: string | null }>;
    retrieveSetupIntent(id: string): Promise<StripeIntent>;
    createPaymentIntent(params: Record<string, unknown>, idempotencyKey: string): Promise<{ id: string; client_secret: string | null }>;
    retrievePaymentIntent(id: string): Promise<StripeIntent>;
    setDefaultPaymentMethod(customerId: string, paymentMethodId: string): Promise<void>;
    createSubscription(params: Record<string, unknown>, idempotencyKey: string): Promise<StripeSubscription>;
    cancelSubscription(id: string): Promise<void>;
  };
  log?: (...args: unknown[]) => void;
}

export interface StripeIntent {
  id: string;
  status: string;
  customer: string | null;
  payment_method: string | null;
  metadata: Record<string, string> | null;
  amount?: number;
}

export interface StripeSubscription {
  id: string;
  status: string;
  trial_end: number | null;
  latest_payment_intent_status?: string | null;
  latest_payment_intent_client_secret?: string | null;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, x-client-info, apikey",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const RETURNING = ["canceled", "incomplete", "incomplete_expired"];

export function validateConsent(value: unknown): ConsentInput | null {
  const c = value as Partial<ConsentInput> | null;
  if (!c || c.accepted !== true || typeof c.immediate_performance !== "boolean") return null;
  if (typeof c.terms_version !== "string" || !/^[\w.-]{1,40}$/.test(c.terms_version)) return null;
  if (typeof c.disclosure_text !== "string") return null;
  const text = c.disclosure_text.trim();
  if (text.length < 20 || text.length > 4000) return null;
  const short = (v: unknown) => (typeof v === "string" ? v.slice(0, 120) : undefined);
  return {
    accepted: true,
    immediate_performance: c.immediate_performance,
    terms_version: c.terms_version,
    disclosure_text: text,
    price_display: short(c.price_display),
    first_charge_date: short(c.first_charge_date),
  };
}

export function createStripeSetupHandler(deps: StripeSetupDeps) {
  const log = deps.log ?? (() => {});
  const { config, stripe } = deps;

  return async function handle(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
    if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);

    try {
      const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
      const auth = token ? await deps.authenticate(token) : null;
      if (!auth) return reply({ error: "Unauthorised" }, 401);
      const userId = auth.userId;

      let body: Record<string, unknown>;
      try {
        body = await req.json();
      } catch {
        return reply({ error: "Invalid JSON" }, 400);
      }
      const action = body.action;
      if (action !== "prepare" && action !== "confirm") return reply({ error: "action must be prepare or confirm" }, 400);

      const record = await deps.loadUser(userId);
      if (!record) return reply({ error: "User record not found" }, 404);

      // 'pending' = new customer (free trial). 'canceled'/'incomplete*' = returning customer,
      // pays now. Anything else already has a plan.
      const returning = RETURNING.includes(record.status);
      if (record.status !== "pending" && !returning) {
        return reply({ error: "Trial already activated", status: record.status }, 409);
      }

      const requested = body.plan as Plan;
      const plan: Plan = PLANS.includes(requested) ? requested
        : returning ? "builder"
        : PLANS.includes(record.plan as Plan) ? (record.plan as Plan)
        : "builder";
      const flow: "trial" | "restart" | "lifetime" = plan === "lifetime" ? "lifetime" : returning ? "restart" : "trial";

      const priceId = plan === "builder" ? config.priceBuilder : plan === "operator" ? config.priceOperator : undefined;
      if (plan !== "lifetime" && !priceId) return reply({ error: "No Stripe price configured for this plan" }, 500);

      if (action === "prepare") return await prepare();
      return await confirm();

      // ── prepare ────────────────────────────────────────────────────────────
      async function prepare(): Promise<Response> {
        const consent = validateConsent(body.consent);
        if (!consent) return reply({ error: "Please accept the terms to continue.", code: "consent_required" }, 400);

        if (flow === "lifetime") {
          const got = await deps.claimLifetimeSpot(userId, config.lifetimeLimit);
          if (!got) return reply({ error: "All 50 founding-member spots are taken.", code: "lifetime_sold_out" }, 409);
        }

        try {
          const customerId = await ensureCustomer();

          const consentId = await deps.recordConsent({
            user_id: userId,
            stripe_customer_id: customerId,
            flow,
            plan,
            terms_version: consent.terms_version,
            disclosure_text: consent.disclosure_text,
            immediate_performance: consent.immediate_performance,
            price_display: consent.price_display ?? null,
            first_charge_date: consent.first_charge_date ?? null,
            ip_address: (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || null,
            user_agent: (req.headers.get("user-agent") ?? "").slice(0, 400) || null,
          });

          const attempt = crypto.randomUUID();
          if (flow === "lifetime") {
            const intent = await stripe.createPaymentIntent({
              amount: config.lifetimeAmount,
              currency: "usd",
              customer: customerId,
              automatic_payment_methods: { enabled: true, allow_redirects: "never" },
              description: "GhostCoach Lifetime (founding member)",
              metadata: { plan: "lifetime", supabase_user_id: userId, consent_id: consentId },
            }, `lifetime-pi-${consentId}`);
            await deps.attachConsentIntent(consentId, "payment_intent_id", intent.id);
            return reply({ flow, client_secret: intent.client_secret, intent_id: intent.id });
          }

          const setup = await stripe.createSetupIntent({
            customer: customerId,
            usage: "off_session",
            payment_method_types: ["card"],
            metadata: { plan, flow, supabase_user_id: userId, consent_id: consentId, attempt },
          }, `setup-si-${consentId}`);
          await deps.attachConsentIntent(consentId, "setup_intent_id", setup.id);
          return reply({ flow, client_secret: setup.client_secret, intent_id: setup.id });
        } catch (err) {
          if (flow === "lifetime") await safeRelease();
          throw err;
        }
      }

      async function ensureCustomer(): Promise<string> {
        if (record!.stripe_customer_id) return record!.stripe_customer_id;
        const customer = await stripe.createCustomer(
          { email: record!.email, metadata: { supabase_user_id: userId } },
          `customer-${userId}`,
        );
        await deps.updateUser(userId, { stripe_customer_id: customer.id });
        return customer.id;
      }

      async function safeRelease() {
        try { await deps.releaseLifetimeSpot(userId); } catch (e) { log("stripe-setup: release failed", e); }
      }

      // ── confirm ────────────────────────────────────────────────────────────
      async function confirm(): Promise<Response> {
        const intentId = typeof body.intent_id === "string" ? body.intent_id : "";
        if (!intentId) return reply({ error: "intent_id required" }, 400);

        if (flow === "lifetime") {
          if (!intentId.startsWith("pi_")) return reply({ error: "Invalid payment reference" }, 400);
          const pi = await stripe.retrievePaymentIntent(intentId);
          if (pi.metadata?.supabase_user_id !== userId || pi.metadata?.plan !== "lifetime") {
            return reply({ error: "Payment does not belong to this account" }, 403);
          }
          if (pi.status !== "succeeded") {
            await safeRelease();
            return reply({ error: "Payment was not completed (" + pi.status + "). Please try another card." }, 402);
          }
          await deps.confirmLifetimeSpot(userId, pi.id);
          await deps.updateUser(userId, { plan: "lifetime", status: "active" });
          return reply({ payment_intent_id: pi.id, status: "succeeded", plan: "lifetime" });
        }

        if (!intentId.startsWith("seti_")) return reply({ error: "Invalid setup reference" }, 400);
        const si = await stripe.retrieveSetupIntent(intentId);
        if (si.metadata?.supabase_user_id !== userId) return reply({ error: "Setup does not belong to this account" }, 403);
        if (si.status !== "succeeded" || !si.payment_method || !si.customer) {
          return reply({ error: "Your card could not be verified (" + si.status + "). Please try another card." }, 402);
        }
        // The plan was fixed when the setup was prepared; do not let the browser change it now.
        const preparedPlan = si.metadata?.plan as Plan | undefined;
        if (!preparedPlan || preparedPlan !== plan) return reply({ error: "Plan changed during checkout. Please start again." }, 409);

        await stripe.setDefaultPaymentMethod(si.customer, si.payment_method);

        if (flow === "restart") {
          const sub = await stripe.createSubscription({
            customer: si.customer,
            items: [{ price: priceId }],
            default_payment_method: si.payment_method,
            metadata: { plan, supabase_user_id: userId, restart: "true" },
            payment_settings: { payment_method_types: ["card"], save_default_payment_method: "on_subscription" },
          }, `sub-restart-${si.id}`);

          if (sub.status === "active") {
            await deps.updateUser(userId, { plan, status: "active", stripe_subscription_id: sub.id });
            return reply({ subscription_id: sub.id, status: "active", restarted: true });
          }
          if (sub.status === "incomplete" && sub.latest_payment_intent_status === "requires_action") {
            return reply({
              requires_action: true,
              client_secret: sub.latest_payment_intent_client_secret,
              subscription_id: sub.id,
              status: sub.status,
            });
          }
          try { await stripe.cancelSubscription(sub.id); } catch (e) { log("stripe-setup cleanup:", e); }
          return reply({ error: "Your card was declined. Please try another card." }, 402);
        }

        const sub = await stripe.createSubscription({
          customer: si.customer,
          items: [{ price: priceId }],
          trial_period_days: config.trialDays,
          default_payment_method: si.payment_method,
          metadata: { plan, supabase_user_id: userId },
          payment_settings: { payment_method_types: ["card"], save_default_payment_method: "on_subscription" },
        }, `sub-trial-${si.id}`);

        const trialEnd = sub.trial_end
          ? new Date(sub.trial_end * 1000).toISOString()
          : new Date(Date.now() + config.trialDays * 86400000).toISOString();
        await deps.updateUser(userId, {
          plan,
          status: "trialing",
          trial_start: new Date().toISOString(),
          trial_end: trialEnd,
          stripe_subscription_id: sub.id,
        });
        return reply({ subscription_id: sub.id, status: sub.status, trial_end: trialEnd });
      }
    } catch (err) {
      log("stripe-setup:", err);
      return reply({ error: err instanceof Error ? err.message : "Internal error" }, 500);
    }
  };
}
