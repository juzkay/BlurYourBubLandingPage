/**
 * Opens Stripe's own billing portal, where people change plans, update cards and cancel.
 *
 * Hosted by Stripe on purpose: cancellation, proration, dunning and invoice history are a lot of
 * surface to build and a lot of ways to get someone's money wrong.
 */
import Stripe from 'https://esm.sh/stripe@14?target=deno';
import { cors, json, requireUser, adminFetch, safeReturnUrl } from '../_shared.ts';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!, { apiVersion: '2024-06-20' });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });

  const user = await requireUser(req);
  if (!user) return json({ error: 'Please sign in again.' }, 401, req);

  const rows = await adminFetch(
    `/entitlements?user_id=eq.${user.id}&select=stripe_customer_id`,
  ).then((r) => r.json()).catch(() => []);
  const customerId = rows?.[0]?.stripe_customer_id;
  if (!customerId) return json({ error: 'No billing history yet.' }, 400, req);

  const { return_url } = await req.json().catch(() => ({}));
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: safeReturnUrl(return_url) || undefined,
  });
  return json({ url: session.url }, 200, req);
});
