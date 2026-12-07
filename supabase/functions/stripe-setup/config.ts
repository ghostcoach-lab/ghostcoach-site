export interface StripeSetupConfig {
  priceBuilder: string | undefined;
  priceOperator: string | undefined;
  lifetimeAmount: number;
  lifetimeLimit: number;
  trialDays: number;
  // Turn on only after the Stripe Tax registrations and tax-exclusive prices exist (see docs/stripe-tax-setup-guide.md).
  taxEnabled: boolean;
}

export const LIFETIME_LIMIT = 50;
export const TRIAL_DAYS = 14;

export function readStripeSetupConfig(env: (name: string) => string | undefined): StripeSetupConfig {
  const amount = parseInt(env("STRIPE_LIFETIME_AMOUNT") ?? "49900", 10);
  return {
    priceBuilder: env("STRIPE_PRICE_BUILDER")?.trim() || undefined,
    priceOperator: env("STRIPE_PRICE_OPERATOR")?.trim() || undefined,
    lifetimeAmount: Number.isFinite(amount) && amount > 0 ? amount : 49900,
    lifetimeLimit: LIFETIME_LIMIT,
    trialDays: TRIAL_DAYS,
    taxEnabled: (env("STRIPE_TAX_ENABLED") ?? "").trim().toLowerCase() === "true",
  };
}
