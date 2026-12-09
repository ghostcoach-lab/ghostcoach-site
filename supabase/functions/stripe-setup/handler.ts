// GhostCoach checkout handler. Two steps, both called by /payment/:
//   prepare  - records consent, reserves a Lifetime spot if needed, and returns a Stripe
//              client_secret. The page confirms it with Stripe.js, which runs 3-D Secure
//              when the bank asks for it.
//   confirm  - re-reads the result from Stripe (never trusts the browser), then starts the
//              trial / subscription / Lifetime access and updates the users row.
// All outside systems are injected so tests can run without Stripe or Supabase.

import type { StripeSetupConfig } from "./config.ts";
import { countryCode, US_STATES, vatIdType, vatPrefix } from "./countries.ts";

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

export interface Quote {
  trial_end: number;
  quoted_at: number;
  tax_enabled: boolean;
  prices: Record<Plan, { amount_cents: number; currency: string; interval: string | null }>;
}

export interface StripeSetupDeps {
  config: StripeSetupConfig;
  authenticate(token: string): Promise<{ userId: string } | null>;
  loadUser(userId: string): Promise<UserRecord | null>;
  updateUser(userId: string, fields: Record<string, unknown>): Promise<void>;
  recordConsent(row: Record<string, unknown>): Promise<string>;
  attachConsentIntent(consentId: string, field: "setup_intent_id" | "invoice_id", id: string): Promise<void>;
  claimLifetimeSpot(userId: string, limit: number): Promise<boolean>;
  confirmLifetimeSpot(userId: string, paymentIntentId: string): Promise<void>;
  releaseLifetimeSpot(userId: string): Promise<void>;
  // Asks the EU VIES service whether a VAT number exists. Must not throw for "service down": return status "unavailable".
  checkVies(prefix: string, number: string): Promise<ViesResult>;
  saveBillingProfile(row: Record<string, unknown>): Promise<void>;
  // Country of the card that paid, read from Stripe. Returns null if Stripe has no card details.
  lookupCard(source: { payment_method?: string | null; payment_intent?: string | null }): Promise<{ country: string | null; brand: string | null } | null>;
  saveCardEvidence(userId: string, consentId: string | null, card: { country: string | null; brand: string | null }): Promise<void>;
  stripe: {
    createCustomer(params: Record<string, unknown>, idempotencyKey: string): Promise<{ id: string }>;
    createSetupIntent(params: Record<string, unknown>, idempotencyKey: string): Promise<{ id: string; client_secret: string | null }>;
    retrieveSetupIntent(id: string): Promise<StripeIntent>;
    updateCustomer(customerId: string, params: Record<string, unknown>): Promise<void>;
    createTaxId(customerId: string, type: string, value: string, idempotencyKey: string): Promise<void>;
    // Removes every tax id from the customer, so an old valid VAT number can never give a later purchase 0% VAT.
    clearTaxIds(customerId: string): Promise<void>;
    createTaxCalculation(params: Record<string, unknown>): Promise<{
      id: string; amount_total: number; tax_amount_exclusive: number;
      line_items?: { reference: string | null; amount: number; amount_tax: number }[];
    }>;
    createInvoice(params: Record<string, unknown>, idempotencyKey: string): Promise<{ id: string }>;
    createInvoiceItem(params: Record<string, unknown>, idempotencyKey: string): Promise<void>;
    finalizeInvoice(id: string): Promise<StripeInvoice>;
    retrieveInvoice(id: string): Promise<StripeInvoice>;
    voidInvoice(id: string): Promise<void>;
    setDefaultPaymentMethod(customerId: string, paymentMethodId: string): Promise<void>;
    createSubscription(params: Record<string, unknown>, idempotencyKey: string): Promise<StripeSubscription>;
    cancelSubscription(id: string): Promise<void>;
    retrievePrice(id: string): Promise<{ unit_amount: number | null; currency: string; interval: string | null }>;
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

export interface StripeInvoice {
  id: string;
  status: string;
  customer: string | null;
  metadata: Record<string, string> | null;
  total: number;
  tax: number | null;
  automatic_tax_status: string | null;
  payment_intent_id: string | null;
  payment_intent_client_secret: string | null;
}

export interface ViesResult {
  status: "valid" | "invalid" | "unavailable";
  name?: string | null;
  address?: string | null;
}

// Turns the answer of the EU Commission's VIES service into one of three results. Any doubt means "unavailable".
// The service answers with `isValid` (older descriptions say `valid`, so both are read) and a `userError` code.
// A national outage also comes back as HTTP 200 with isValid: false, so the code decides, not the boolean.
export function parseViesResponse(data: unknown): ViesResult {
  const d = data as { isValid?: unknown; valid?: unknown; userError?: unknown; name?: unknown; address?: unknown } | null;
  if (!d || typeof d !== "object") return { status: "unavailable" };
  const flag = typeof d.isValid === "boolean" ? d.isValid : typeof d.valid === "boolean" ? d.valid : null;
  const code = typeof d.userError === "string" ? d.userError : null;
  const clean = (v: unknown) => (typeof v === "string" && v.trim() && v.trim() !== "---" ? v.trim().slice(0, 300) : null);
  if (flag === true && (code === null || code === "VALID")) return { status: "valid", name: clean(d.name), address: clean(d.address) };
  if (flag === false && (code === null || code === "INVALID" || code === "INVALID_INPUT")) return { status: "invalid" };
  return { status: "unavailable" };
}

// Asks the EU Commission's VIES service about one VAT number. Two documented addresses are tried: the
// check-vat-number address first (POST), then the one the VIES website itself uses (GET). Any doubt means
// "unavailable". What the service answered is written to the function log so a failure can be explained.
export async function lookupVies(
  fetchImpl: (url: string, init: Record<string, unknown>) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>,
  prefix: string,
  number: string,
  log: (...args: unknown[]) => void = () => {},
  timeoutMs = 6000,
): Promise<ViesResult> {
  const base = "https://ec.europa.eu/taxation_customs/vies/rest-api";
  const headers = { "Accept": "application/json", "User-Agent": "GhostCoach-VAT-check/1.0 (+https://getghostcoach.com)" };
  const attempts: Array<{ name: string; url: string; init: Record<string, unknown> }> = [
    { name: "POST check-vat-number", url: `${base}/check-vat-number`,
      init: { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ countryCode: prefix, vatNumber: number }) } },
    { name: "GET ms/vat", url: `${base}/ms/${encodeURIComponent(prefix)}/vat/${encodeURIComponent(number)}`,
      init: { method: "GET", headers } },
  ];
  let last: ViesResult = { status: "unavailable" };
  for (const a of attempts) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(a.url, { ...a.init, signal: ctl.signal });
      const text = await res.text();
      log(`stripe-setup: VIES ${a.name} ${prefix} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
      if (!res.ok) continue;
      let data: unknown = null;
      try { data = JSON.parse(text); } catch { continue; }
      const parsed = parseViesResponse(data);
      if (parsed.status !== "unavailable") return parsed;   // a clear answer: valid or invalid
      last = parsed;
    } catch (err) {
      log(`stripe-setup: VIES ${a.name} ${prefix} failed: ${(err as Error)?.message ?? err}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return last;
}

// What we know about the VAT number the customer gave. Only "valid" removes VAT (reverse charge).
export interface VatCheck {
  status: "none" | "valid" | "invalid" | "unavailable";
  checked_at: string | null;
  name?: string | null;
  address?: string | null;
  message: string | null;
}

export interface TaxPreview {
  enabled: boolean;
  tax_cents: number;
  total_cents: number;
  currency: string;
  // Tax and total for every plan, from the same Stripe calculation, so the page can show the total
  // including tax for all three plans at once. tax_cents / total_cents above are for the requested plan.
  plans?: Partial<Record<Plan, { tax_cents: number; total_cents: number }>>;
  vat_check?: { status: VatCheck["status"]; message: string | null };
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
const QUOTE_WINDOW_SECONDS = 3600; // a quoted trial end may be used for up to one hour

export function formatMoney(amountCents: number, currency: string): string {
  const major = amountCents / 100;
  const text = Number.isInteger(major) ? String(major) : major.toFixed(2);
  return (currency.toLowerCase() === "usd" ? "US$" : currency.toUpperCase() + " ") + text;
}

// Countries where we do not sell yet. The United Kingdom needs a UK VAT registration with HMRC first.
// To open a country, remove its code here and in BLOCKED_COUNTRIES on payment/index.html.
export const BLOCKED_COUNTRIES = ["GB"];
export const COUNTRY_BLOCKED_MESSAGE =
  "Sorry, GhostCoach is not available in the United Kingdom yet. We cannot take payment from UK customers right now.";
export function isCountryBlocked(code: string | null | undefined): boolean {
  return !!code && BLOCKED_COUNTRIES.includes(code);
}

const TAX_LOCATION_MESSAGE = "We could not work out the tax for that address. Please check your country and postal code.";
function isTaxLocationError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return e?.code === "customer_tax_location_invalid" || /tax location/i.test(e?.message ?? "");
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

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

export interface Billing {
  customer_type: "individual" | "business";
  country_name: string;
  country: string;
  postal_code: string | null;
  state: string | null; // US only: two-letter code
  vat_id: string | null;
  legal_name: string | null;
  address_line1: string | null;
  city: string | null;
}

// Needed by Stripe Tax to find the right rate. US and Canada cannot be worked out from the country alone.
const POSTAL_REQUIRED = ["US", "CA"];

const clean = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

export function parseBilling(value: unknown): Billing | null {
  const b = value as {
    customer_type?: unknown; country?: unknown; postal_code?: unknown; state?: unknown; vat_id?: unknown;
    legal_name?: unknown; address_line1?: unknown; city?: unknown;
  } | null;
  if (!b) return null;
  const country = countryCode(b.country);
  if (!country) return null;
  const business = b.customer_type === "business";
  const postal = typeof b.postal_code === "string" ? b.postal_code.trim().slice(0, 20) : "";
  if (postal && !/^[\w][\w \-]{1,19}$/.test(postal)) return null;
  if (POSTAL_REQUIRED.includes(country) && !postal) return null;
  // The US needs the state as well as the ZIP code (state sales tax is worked out by state).
  let state: string | null = null;
  if (country === "US") {
    const st = typeof b.state === "string" ? b.state.trim().toUpperCase() : "";
    if (!Object.prototype.hasOwnProperty.call(US_STATES, st)) return null;
    state = st;
  }
  // A VAT number only counts for a business. An individual never gets 0% VAT.
  const vat = business && typeof b.vat_id === "string" ? b.vat_id.replace(/[\s.-]/g, "").toUpperCase() : "";
  if (vat && !/^[A-Z0-9]{5,20}$/.test(vat)) return null;
  let legal: string | null = null, line1: string | null = null, city: string | null = null;
  if (business) {
    legal = clean(b.legal_name, 120);
    line1 = clean(b.address_line1, 120);
    city = clean(b.city, 80);
    // An invoice to a business needs its legal name and a full address.
    if (legal.length < 2 || line1.length < 2 || city.length < 1 || !postal) return null;
  }
  return {
    customer_type: business ? "business" : "individual",
    country_name: b.country as string, country, postal_code: postal || null, state, vat_id: vat || null,
    legal_name: legal, address_line1: line1, city,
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
      if (action !== "quote" && action !== "tax_preview" && action !== "prepare" && action !== "confirm") {
        return reply({ error: "action must be quote, tax_preview, prepare or confirm" }, 400);
      }
      if (action === "quote") return reply(await makeQuote());
      if (action === "tax_preview") {
        const billing = parseBilling(body.billing);
        if (!billing) return reply({ error: "Please check your country and postal code.", code: "billing_invalid" }, 400);
        if (isCountryBlocked(billing.country)) return reply({ error: COUNTRY_BLOCKED_MESSAGE, code: "country_blocked" }, 403);
        const planWanted = PLANS.includes(body.plan as Plan) ? (body.plan as Plan) : "builder";
        try {
          return reply(await previewTax(planWanted, billing, await makeQuote(), await checkVat(billing)));
        } catch (err) {
          if (isTaxLocationError(err)) return reply({ error: TAX_LOCATION_MESSAGE, code: "tax_location_invalid" }, 422);
          throw err;
        }
      }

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

      // ── tax: what Stripe Tax says this customer would pay (exclusive prices, tax added on top) ──
      // 0% VAT (reverse charge) only for a business whose EU VAT number VIES confirms. Missing, wrong,
      // or "VIES is down" all mean: treated as a consumer and VAT is charged.
      async function checkVat(billing: Billing): Promise<VatCheck> {
        const none: VatCheck = { status: "none", checked_at: null, message: null };
        if (billing.customer_type !== "business" || !billing.vat_id) return none;
        if (vatIdType(billing.country) !== "eu_vat") return none;
        const prefix = vatPrefix(billing.country);
        const checkedAt = new Date().toISOString();
        if (!billing.vat_id.startsWith(prefix)) {
          return { status: "invalid", checked_at: checkedAt, message: `The VAT number must start with ${prefix}, the code of your country. VAT is added as for a consumer.` };
        }
        let result: ViesResult;
        try {
          result = await deps.checkVies(prefix, billing.vat_id.slice(prefix.length));
        } catch (err) {
          log("stripe-setup: VIES check failed", err);
          result = { status: "unavailable" };
        }
        if (result.status === "valid") {
          return { status: "valid", checked_at: checkedAt, name: result.name ?? null, address: result.address ?? null, message: "VAT number verified. No VAT is charged (reverse charge)." };
        }
        if (result.status === "invalid") {
          return { status: "invalid", checked_at: checkedAt, message: "We could not verify this VAT number, so VAT is added as for a consumer. Please check the number." };
        }
        return { status: "unavailable", checked_at: checkedAt, message: "The EU VAT check is not available right now, so VAT is added as for a consumer. You can try again in a few minutes." };
      }
      function taxIds(billing: Billing, vat: VatCheck) {
        const type = billing.vat_id && vat.status === "valid" ? vatIdType(billing.country) : null;
        return type && billing.vat_id ? [{ type, value: billing.vat_id }] : undefined;
      }
      async function previewTax(forPlan: Plan, billing: Billing, quote: Quote, vat: VatCheck): Promise<TaxPreview> {
        const price = quote.prices[forPlan];
        const vat_check = { status: vat.status, message: vat.message };
        // Every plan priced in the same currency goes into ONE calculation, so Stripe is asked once.
        const included = PLANS.filter((p) => quote.prices[p].currency === price.currency);
        if (!config.taxEnabled) {
          const plans: NonNullable<TaxPreview["plans"]> = {};
          for (const p of included) plans[p] = { tax_cents: 0, total_cents: quote.prices[p].amount_cents };
          return { enabled: false, tax_cents: 0, total_cents: price.amount_cents, currency: price.currency, plans, vat_check };
        }
        const calc = await stripe.createTaxCalculation({
          currency: price.currency,
          line_items: included.map((p) => ({ amount: quote.prices[p].amount_cents, reference: p, tax_behavior: "exclusive" })),
          customer_details: {
            address: {
              country: billing.country,
              ...(billing.postal_code ? { postal_code: billing.postal_code } : {}),
              ...(billing.state ? { state: billing.state } : {}),
            },
            address_source: "billing",
            ...(taxIds(billing, vat) ? { tax_ids: taxIds(billing, vat) } : {}),
          },
          expand: ["line_items"],
        });
        const plans: NonNullable<TaxPreview["plans"]> = {};
        for (const line of calc.line_items ?? []) {
          const p = PLANS.find((x) => x === line.reference);
          if (p) plans[p] = { tax_cents: line.amount_tax, total_cents: line.amount + line.amount_tax };
        }
        // No line detail from Stripe: the totals are only usable when one plan was calculated.
        if (!plans[forPlan] && included.length === 1) {
          plans[forPlan] = { tax_cents: calc.tax_amount_exclusive, total_cents: calc.amount_total };
        }
        const mine = plans[forPlan];
        if (!mine) throw new Error("Stripe Tax did not return a result for the plan");
        // A verified number does not always mean 0% (a Dutch business buying from a Dutch seller still pays VAT).
        // Say what actually happens, never "reverse charge" while tax is being added.
        if (vat.status === "valid" && mine.tax_cents > 0) {
          vat_check.message = "VAT number verified. VAT still applies to this purchase.";
        }
        return { enabled: true, tax_cents: mine.tax_cents, total_cents: mine.total_cents, currency: price.currency, plans, vat_check };
      }

      // ── quote: live prices from Stripe and the exact trial end the page will show ──
      async function makeQuote(): Promise<Quote> {
        const price = async (id: string | undefined) => {
          if (!id) throw new Error("No Stripe price configured");
          const p = await stripe.retrievePrice(id);
          if (p.unit_amount == null) throw new Error("Stripe price has no fixed amount");
          return { amount_cents: p.unit_amount, currency: p.currency, interval: p.interval };
        };
        const now = Math.floor(Date.now() / 1000);
        return {
          trial_end: now + config.trialDays * 86400,
          quoted_at: now,
          tax_enabled: config.taxEnabled,
          prices: {
            builder: await price(config.priceBuilder),
            operator: await price(config.priceOperator),
            lifetime: { amount_cents: config.lifetimeAmount, currency: "usd", interval: null },
          },
        };
      }

      // ── prepare ────────────────────────────────────────────────────────────
      async function prepare(): Promise<Response> {
        // Checked first: nothing is recorded, no Lifetime spot is held and no Stripe object is created for a blocked country.
        const early = parseBilling(body.billing);
        if (early && isCountryBlocked(early.country)) return reply({ error: COUNTRY_BLOCKED_MESSAGE, code: "country_blocked" }, 403);
        const consent = validateConsent(body.consent);
        if (!consent) return reply({ error: "Please accept the terms to continue.", code: "consent_required" }, 400);

        // The page shows live prices and a trial end it got from "quote". Check they are still
        // valid and that the text the customer saw contains the real price.
        const fresh = await makeQuote();
        const quotedEnd = Number(body.trial_end);
        const now = Math.floor(Date.now() / 1000);
        let trialEnd = 0;
        if (flow === "trial") {
          const ok = Number.isInteger(quotedEnd)
            && quotedEnd <= now + config.trialDays * 86400 + 60
            && quotedEnd >= now + config.trialDays * 86400 - QUOTE_WINDOW_SECONDS;
          if (!ok) return reply({ error: "The trial end date changed. Please check the text and tick the boxes again.", code: "quote_expired", quote: fresh }, 409);
          trialEnd = quotedEnd;
        }
        const priceInfo = fresh.prices[plan];
        const billing = parseBilling(body.billing);
        if (!billing) return reply({ error: "Please check your country and postal code.", code: "billing_invalid" }, 400);
        const vat = await checkVat(billing);
        let taxInfo: TaxPreview;
        try {
          taxInfo = await previewTax(plan, billing, fresh, vat);
        } catch (err) {
          if (isTaxLocationError(err)) return reply({ error: TAX_LOCATION_MESSAGE, code: "tax_location_invalid" }, 422);
          throw err;
        }
        // The text must contain the price, and the total including tax when tax applies.
        const money = formatMoney(priceInfo.amount_cents, priceInfo.currency);
        const totalMoney = formatMoney(taxInfo.total_cents, priceInfo.currency);
        const textOk = consent.disclosure_text.includes(money)
          && (taxInfo.tax_cents === 0 || consent.disclosure_text.includes(totalMoney));
        if (!textOk) {
          return reply({ error: "The price or tax shown is out of date. Please check the text and tick the boxes again.", code: "quote_expired", quote: fresh, tax: taxInfo }, 409);
        }
        const copyHash = await sha256Hex(consent.disclosure_text);

        if (flow === "lifetime") {
          const got = await deps.claimLifetimeSpot(userId, config.lifetimeLimit);
          if (!got) return reply({ error: "All 50 founding-member spots are taken.", code: "lifetime_sold_out" }, 409);
        }

        try {
          const customerId = await ensureCustomer();
          await stripe.updateCustomer(customerId, {
            ...(billing.legal_name ? { name: billing.legal_name } : {}),
            address: {
              country: billing.country,
              ...(billing.postal_code ? { postal_code: billing.postal_code } : {}),
              ...(billing.state ? { state: billing.state } : {}),
              ...(billing.address_line1 ? { line1: billing.address_line1 } : {}),
              ...(billing.city ? { city: billing.city } : {}),
            },
            ...(config.taxEnabled ? { tax: { validate_location: "immediately" } } : {}),
          });
          // Start clean every time: only a number VIES confirmed just now may stay on the customer.
          await stripe.clearTaxIds(customerId);
          const ids = taxIds(billing, vat);
          if (ids) await stripe.createTaxId(customerId, ids[0].type, ids[0].value, `taxid-${customerId}-${ids[0].value}`);
          await deps.saveBillingProfile({
            user_id: userId,
            stripe_customer_id: customerId,
            customer_type: billing.customer_type,
            legal_name: billing.legal_name,
            address_line1: billing.address_line1,
            city: billing.city,
            postal_code: billing.postal_code,
            state: billing.state,
            country: billing.country,
            vat_number: billing.vat_id,
            vies_status: vat.status === "none" ? null : vat.status,
            vies_checked_at: vat.checked_at,
            vies_name: vat.name ?? null,
            vies_address: vat.address ?? null,
            updated_at: new Date().toISOString(),
          });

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
            price_cents: priceInfo.amount_cents,
            currency: priceInfo.currency,
            trial_end: trialEnd ? new Date(trialEnd * 1000).toISOString() : null,
            copy_hash: copyHash,
            tax_cents: taxInfo.tax_cents,
            total_cents: taxInfo.total_cents,
            billing_country: billing.country,
            billing_state: billing.state,
            billing_postal_code: billing.postal_code,
            vat_id_given: Boolean(billing.vat_id),
            customer_type: billing.customer_type,
            vat_status: vat.status === "none" ? null : vat.status,
            ip_address: (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || null,
            user_agent: (req.headers.get("user-agent") ?? "").slice(0, 400) || null,
          });

          const attempt = crypto.randomUUID();
          if (flow === "lifetime") {
            // An invoice (not a bare payment) so the customer gets a proper receipt with tax shown.
            const invoice = await stripe.createInvoice({
              customer: customerId,
              collection_method: "charge_automatically",
              auto_advance: false,
              automatic_tax: { enabled: config.taxEnabled },
              description: "GhostCoach Lifetime (founding member)",
              metadata: { plan: "lifetime", supabase_user_id: userId, consent_id: consentId },
            }, `lifetime-inv-${consentId}`);
            await stripe.createInvoiceItem({
              customer: customerId,
              invoice: invoice.id,
              amount: priceInfo.amount_cents,
              currency: priceInfo.currency,
              description: "GhostCoach Lifetime (founding member)",
              tax_behavior: "exclusive",
            }, `lifetime-item-${consentId}`);
            const final = await stripe.finalizeInvoice(invoice.id);
            if (final.automatic_tax_status === "requires_location_inputs") {
              await safeVoid(invoice.id);
              await safeRelease();
              return reply({ error: TAX_LOCATION_MESSAGE, code: "tax_location_invalid" }, 422);
            }
            if (final.total !== taxInfo.total_cents) {
              await safeVoid(invoice.id);
              await safeRelease();
              return reply({ error: "The total changed. Please check the text and tick the boxes again.", code: "quote_expired", quote: fresh, tax: taxInfo }, 409);
            }
            await deps.attachConsentIntent(consentId, "invoice_id", invoice.id);
            return reply({ flow, client_secret: final.payment_intent_client_secret, intent_id: invoice.id });
          }

          const setup = await stripe.createSetupIntent({
            customer: customerId,
            usage: "off_session",
            payment_method_types: ["card"],
            metadata: { plan, flow, supabase_user_id: userId, consent_id: consentId, attempt, trial_end: String(trialEnd || "") },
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

      async function safeVoid(invoiceId: string) {
        try { await stripe.voidInvoice(invoiceId); } catch (e) { log("stripe-setup: void failed", e); }
      }

      async function safeRelease() {
        try { await deps.releaseLifetimeSpot(userId); } catch (e) { log("stripe-setup: release failed", e); }
      }

      // The card's issuing country is a second piece of evidence of where the customer is. It must never
      // block a sale: if Stripe or the database fails here, the failure is logged and the sale goes on.
      async function recordCard(consentId: string | undefined, source: { payment_method?: string | null; payment_intent?: string | null }) {
        try {
          const card = await deps.lookupCard(source);
          if (card) await deps.saveCardEvidence(userId, consentId ?? null, card);
        } catch (e) { log("stripe-setup: card evidence failed", e); }
      }

      // ── confirm ────────────────────────────────────────────────────────────
      async function confirm(): Promise<Response> {
        const intentId = typeof body.intent_id === "string" ? body.intent_id : "";
        if (!intentId) return reply({ error: "intent_id required" }, 400);

        if (flow === "lifetime") {
          if (!intentId.startsWith("in_")) return reply({ error: "Invalid payment reference" }, 400);
          const inv = await stripe.retrieveInvoice(intentId);
          if (inv.metadata?.supabase_user_id !== userId || inv.metadata?.plan !== "lifetime") {
            return reply({ error: "Payment does not belong to this account" }, 403);
          }
          if (inv.status !== "paid") {
            await safeVoid(inv.id);
            await safeRelease();
            return reply({ error: "Payment was not completed (" + inv.status + "). Please try another card." }, 402);
          }
          await deps.confirmLifetimeSpot(userId, inv.payment_intent_id ?? inv.id);
          await deps.updateUser(userId, { plan: "lifetime", status: "active" });
          await recordCard(inv.metadata?.consent_id, { payment_intent: inv.payment_intent_id });
          return reply({ invoice_id: inv.id, status: "paid", plan: "lifetime" });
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
        await recordCard(si.metadata?.consent_id, { payment_method: si.payment_method });

        if (flow === "restart") {
          const sub = await stripe.createSubscription({
            customer: si.customer,
            items: [{ price: priceId }],
            default_payment_method: si.payment_method,
            automatic_tax: { enabled: config.taxEnabled },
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
          // The trial ends at exactly the time the customer was shown and agreed to.
          trial_end: Number(si.metadata?.trial_end) || Math.floor(Date.now() / 1000) + config.trialDays * 86400,
          default_payment_method: si.payment_method,
          automatic_tax: { enabled: config.taxEnabled },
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
