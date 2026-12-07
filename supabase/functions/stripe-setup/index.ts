// GhostCoach — Stripe checkout Edge Function (see handler.ts for the flow).
//
// Required Supabase Edge Function secrets:
//   STRIPE_SECRET_KEY, STRIPE_PRICE_BUILDER, STRIPE_PRICE_OPERATOR
//   (optional) STRIPE_LIFETIME_AMOUNT in cents, default 49900
//   (optional) STRIPE_TAX_ENABLED=true once Stripe Tax is set up (registrations + tax-exclusive prices)
//   SUPABASE_URL (auto-injected), SB_SERVICE_ROLE_KEY

import { serve }        from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import Stripe           from 'https://esm.sh/stripe@14?target=deno';

import { readStripeSetupConfig } from './config.ts';
import { createStripeSetupHandler } from './handler.ts';

const stripe   = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!);
const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SB_SERVICE_ROLE_KEY')!);

const must = <T>(res: { data: T; error: { message: string } | null }): T => {
  if (res.error) throw new Error(res.error.message);
  return res.data;
};

// deno-lint-ignore no-explicit-any
const toInvoice = (inv: any) => ({
  id: inv.id as string,
  status: inv.status as string,
  customer: (typeof inv.customer === 'string' ? inv.customer : inv.customer?.id) ?? null,
  metadata: inv.metadata ?? null,
  total: inv.total as number,
  tax: inv.tax ?? null,
  automatic_tax_status: inv.automatic_tax?.status ?? null,
  payment_intent_id: typeof inv.payment_intent === 'string' ? inv.payment_intent : inv.payment_intent?.id ?? null,
  payment_intent_client_secret: typeof inv.payment_intent === 'object' ? inv.payment_intent?.client_secret ?? null : null,
});

const handler = createStripeSetupHandler({
  config: readStripeSetupConfig((n) => Deno.env.get(n)),
  log: (...a) => console.error(...a),

  authenticate: async (token) => {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    return error || !user ? null : { userId: user.id };
  },
  loadUser: async (userId) => {
    const { data } = await supabase.from('users')
      .select('email, plan, stripe_customer_id, status').eq('id', userId).single();
    return data ?? null;
  },
  updateUser: async (userId, fields) => {
    must(await supabase.from('users').update(fields).eq('id', userId));
  },
  recordConsent: async (row) => {
    const { data, error } = await supabase.from('checkout_consents').insert(row).select('id').single();
    if (error || !data) throw new Error(error?.message ?? 'Could not record consent');
    return data.id as string;
  },
  attachConsentIntent: async (consentId, field, id) => {
    must(await supabase.from('checkout_consents').update({ [field]: id }).eq('id', consentId));
  },
  claimLifetimeSpot: async (userId, limit) => {
    const { data, error } = await supabase.rpc('claim_lifetime_spot', { p_user_id: userId, p_limit: limit });
    if (error) throw new Error(error.message);
    return data === true;
  },
  confirmLifetimeSpot: async (userId, paymentIntentId) => {
    const { error } = await supabase.rpc('confirm_lifetime_spot', { p_user_id: userId, p_payment_intent_id: paymentIntentId });
    if (error) throw new Error(error.message);
  },
  releaseLifetimeSpot: async (userId) => {
    const { error } = await supabase.rpc('release_lifetime_spot', { p_user_id: userId });
    if (error) throw new Error(error.message);
  },

  checkVies: async (prefix, number) => {
    // The EU Commission's public VIES service. It is often slow or down: any doubt means "unavailable".
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
      const res = await fetch(`https://ec.europa.eu/taxation_customs/vies/rest-api/ms/${encodeURIComponent(prefix)}/vat/${encodeURIComponent(number)}`, { signal: ctl.signal });
      if (!res.ok) return { status: 'unavailable' as const };
      const data = await res.json();
      if (data?.userError && data.userError !== 'VALID' && data.userError !== 'INVALID') return { status: 'unavailable' as const };
      if (data?.valid === true) {
        const clean = (v: unknown) => (typeof v === 'string' && v.trim() && v.trim() !== '---' ? v.trim().slice(0, 300) : null);
        return { status: 'valid' as const, name: clean(data.name), address: clean(data.address) };
      }
      return { status: data?.valid === false ? 'invalid' as const : 'unavailable' as const };
    } catch {
      return { status: 'unavailable' as const };
    } finally {
      clearTimeout(timer);
    }
  },
  lookupCard: async ({ payment_method, payment_intent }) => {
    let pmId = payment_method ?? null;
    if (!pmId && payment_intent) {
      const pi = await stripe.paymentIntents.retrieve(payment_intent);
      pmId = typeof pi.payment_method === 'string' ? pi.payment_method : pi.payment_method?.id ?? null;
    }
    if (!pmId) return null;
    const pm = await stripe.paymentMethods.retrieve(pmId);
    return pm.card ? { country: pm.card.country ?? null, brand: pm.card.brand ?? null } : null;
  },
  saveCardEvidence: async (userId, consentId, card) => {
    if (consentId) {
      must(await supabase.from('checkout_consents').update({ card_country: card.country, card_brand: card.brand }).eq('id', consentId));
    }
    must(await supabase.from('billing_profiles').update({ card_country: card.country, card_brand: card.brand }).eq('user_id', userId));
  },
  saveBillingProfile: async (row) => {
    must(await supabase.from('billing_profiles').upsert(row, { onConflict: 'user_id' }));
  },

  stripe: {
    createCustomer: (p, key) => stripe.customers.create(p as never, { idempotencyKey: key }),
    createSetupIntent: (p, key) => stripe.setupIntents.create(p as never, { idempotencyKey: key }),
    retrieveSetupIntent: async (id) => (await stripe.setupIntents.retrieve(id)) as never,
    updateCustomer: async (id, p) => { await stripe.customers.update(id, p as never); },
    createTaxId: async (id, type, value, key) => {
      await stripe.customers.createTaxId(id, { type, value } as never, { idempotencyKey: key });
    },
    clearTaxIds: async (id) => {
      const existing = await stripe.customers.listTaxIds(id, { limit: 100 });
      for (const t of existing.data) await stripe.customers.deleteTaxId(id, t.id);
    },
    createTaxCalculation: async (p) => {
      // deno-lint-ignore no-explicit-any
      const c = await stripe.tax.calculations.create(p as never) as any;
      return {
        id: c.id,
        amount_total: c.amount_total,
        tax_amount_exclusive: c.tax_amount_exclusive,
        line_items: (c.line_items?.data ?? []).map((l: { reference?: string | null; amount: number; amount_tax: number }) => ({
          reference: l.reference ?? null, amount: l.amount, amount_tax: l.amount_tax,
        })),
      };
    },
    createInvoice: (p, key) => stripe.invoices.create(p as never, { idempotencyKey: key }),
    createInvoiceItem: async (p, key) => { await stripe.invoiceItems.create(p as never, { idempotencyKey: key }); },
    finalizeInvoice: async (id) => toInvoice(await stripe.invoices.finalizeInvoice(id, { expand: ['payment_intent'] })),
    retrieveInvoice: async (id) => toInvoice(await stripe.invoices.retrieve(id, { expand: ['payment_intent'] })),
    voidInvoice: async (id) => { await stripe.invoices.voidInvoice(id); },
    setDefaultPaymentMethod: async (customerId, pm) => {
      await stripe.customers.update(customerId, { invoice_settings: { default_payment_method: pm } });
    },
    createSubscription: async (p, key) => {
      const sub = await stripe.subscriptions.create(
        { ...(p as never), expand: ['latest_invoice.payment_intent'] } as never,
        { idempotencyKey: key },
      ) as any;
      const pi = sub.latest_invoice?.payment_intent;
      return {
        id: sub.id,
        status: sub.status,
        trial_end: sub.trial_end,
        latest_payment_intent_status: pi?.status ?? null,
        latest_payment_intent_client_secret: pi?.client_secret ?? null,
      };
    },
    cancelSubscription: async (id) => { await stripe.subscriptions.cancel(id); },
    retrievePrice: async (id) => {
      const p = await stripe.prices.retrieve(id);
      return { unit_amount: p.unit_amount, currency: p.currency, interval: p.recurring?.interval ?? null };
    },
  },
});

serve(handler);
