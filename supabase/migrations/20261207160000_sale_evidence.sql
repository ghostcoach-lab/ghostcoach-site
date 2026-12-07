begin;

-- Location evidence for each sale: the billing state / postal code the customer entered and the
-- country of the card that paid (a second, independent piece of evidence of where the customer is).
alter table public.checkout_consents
  add column billing_state text,
  add column billing_postal_code text,
  add column card_country text,
  add column card_brand text;

alter table public.billing_profiles
  add column state text,
  add column card_country text,
  add column card_brand text;

comment on column public.checkout_consents.card_country is
  'Issuing country of the card used at checkout (two-letter code), read from Stripe after the card is confirmed.';

commit;
