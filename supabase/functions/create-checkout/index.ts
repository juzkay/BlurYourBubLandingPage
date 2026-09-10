/**
 * Starts a Stripe Checkout session for the signed-in user.
 *
 * The price is taken from the request, but only after being checked against an allow-list held
 * here. Trusting a price id sent by the browser would let anyone pay one cent for a lifetime plan
 * by editing a request — the client may say *which* plan, never *what it costs*.
 */
import Stripe from 'https://esm.sh/stripe@14?target=deno';
import { cors, json, requireUser, adminFetch, safeReturnUrl } from '../_shared.ts';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!, { apiVersion: '2024-06-20' });

const ALLOWED: Record<string, 'subscription' | 'payment'> = {
  [Deno.env.get('PRICE_MONTHLY') ?? '']: 'subscription',
  [Deno.env.get('PRICE_YEARLY') ?? '']: 'subscription',
  [Deno.env.get('PRICE_LIFETIME') ?? '']: 'payment',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });

  const user = await requireUser(req);
  if (!user) return json({ error: 'Please sign in again.' }, 401, req);

  const { price_id, plan, return_url } = await req.json().catch(() => ({}));
  const mode = ALLOWED[price_id];
  if (!mode) return json({ error: 'That plan is not available.' }, 400, req);

  // Reuse the customer if this user has bought before, so their history stays in one place.
  const existing = await adminFetch(
    `/entitlements?user_id=eq.${user.id}&select=stripe_customer_id`,
  ).then((r) => r.json()).catch(() => []);
  let customerId = existing?.[0]?.stripe_customer_id ?? null;

  if (!customerId) {
    const customer = await stripe.customers.create({
      email: user.email,
      metadata: { supabase_user_id: user.id },
    });
    customerId = customer.id;
  }

  const returnTo = safeReturnUrl(return_url);
  const session = await stripe.checkout.sessions.create({
    mode,
    customer: customerId,
    line_items: [{ price: price_id, quantity: 1 }],
    success_url: `${returnTo}?checkout=success`,
    cancel_url: `${returnTo}?checkout=cancelled`,
    allow_promotion_codes: true,
    // Carried through to the webhook, which is where entitlement is actually written. The webhook
    // is the source of truth because it is the only party Stripe tells about renewals, failures and
    // cancellations — a success redirect only means the browser came back.
    metadata: { supabase_user_id: user.id, plan: plan ?? '' },
    subscription_data: mode === 'subscription'
      ? { metadata: { supabase_user_id: user.id, plan: plan ?? '' } }
      : undefined,
  });

  return json({ url: session.url }, 200, req);
});
