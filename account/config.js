/**
 * Public configuration for the account page.
 *
 * Everything here is safe to publish. The anon key is designed to be seen by browsers — it grants
 * only what row-level security allows, which is "read your own entitlement row and nothing else".
 *
 * The Stripe *secret* key is not here and must never be: it lives in the Edge Function's
 * environment, where the browser cannot reach it.
 */
export const SUPABASE_URL = 'https://kwdrpbvdssqwcqcvoiqs.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_8yHza7AnUpPESVtzxtkLsg_3oORDngU';

/**
 * Stripe Price IDs, created in the Stripe dashboard. All USD.
 * They look like `price_1QxxxxxxxxxxxxxxxxxxxxxX`.
 */
export const PRICES = {
  monthly:  { id: 'price_1U7DDVDz4J9YN5dNYgF9Ij34',  label: 'Monthly',  amount: '$6.99', note: 'Billed monthly',    mode: 'subscription' },
  yearly:   { id: 'price_1U7DDuDz4J9YN5dNyxcpoEUd',   label: 'Yearly',   amount: '$39',   note: '$3.25 a month, billed yearly', save: 'Save 53%',     mode: 'subscription', best: true },
  lifetime: { id: 'price_1U7DEGDz4J9YN5dNLFvwxxzb', label: 'Lifetime', amount: '$79',   note: 'One payment, no renewal',  mode: 'payment' },
};
