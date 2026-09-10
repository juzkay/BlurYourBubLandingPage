/**
 * The only thing that may grant or revoke Premium.
 *
 * Entitlement is written here rather than when the browser returns from Checkout, because the
 * redirect only tells you a browser came back — it says nothing about renewals, failed cards,
 * refunds or cancellations, and it can be typed into an address bar by anyone. Stripe's webhook is
 * the one channel that reports all of those, and it is signed.
 *
 * Every event is verified against the signing secret before it is believed. Without that check this
 * endpoint would be a public URL that hands out subscriptions to whoever posts the right JSON.
 */
import Stripe from 'https://esm.sh/stripe@14?target=deno';
import { adminFetch } from '../_shared.ts';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!, { apiVersion: '2024-06-20' });
const SIGNING_SECRET = Deno.env.get('STRIPE_WEBHOOK_SECRET')!;

/** Maps a Stripe price to the plan name the app understands. */
function planFor(priceId: string | undefined, fallback: string): string {
  if (priceId === Deno.env.get('PRICE_MONTHLY')) return 'monthly';
  if (priceId === Deno.env.get('PRICE_YEARLY')) return 'yearly';
  if (priceId === Deno.env.get('PRICE_LIFETIME')) return 'lifetime';
  return fallback || 'free';
}

async function upsert(row: Record<string, unknown>) {
  const res = await adminFetch('/entitlements?on_conflict=user_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ ...row, updated_at: new Date().toISOString() }]),
  });
  if (!res.ok) console.error('entitlement write failed', res.status, await res.text());
}

/** Finds the user a Stripe customer belongs to, for events that carry no metadata. */
async function userIdForCustomer(customerId: string): Promise<string | null> {
  const rows = await adminFetch(
    `/entitlements?stripe_customer_id=eq.${customerId}&select=user_id`,
  ).then((r) => r.json()).catch(() => []);
  if (rows?.[0]?.user_id) return rows[0].user_id;

  // Falls back to the customer record, which carries the id we set when it was created. Covers the
  // first subscription event arriving before any row exists.
  try {
    const customer = await stripe.customers.retrieve(customerId);
    const id = (customer as Stripe.Customer)?.metadata?.supabase_user_id;
    return id || null;
  } catch {
    return null;
  }
}

Deno.serve(async (req) => {
  const signature = req.headers.get('stripe-signature');
  if (!signature) return new Response('missing signature', { status: 400 });

  const raw = await req.text();
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(raw, signature, SIGNING_SECRET);
  } catch (err) {
    return new Response(`signature check failed: ${(err as Error).message}`, { status: 400 });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const s = event.data.object as Stripe.Checkout.Session;
        const userId = s.metadata?.supabase_user_id ?? await userIdForCustomer(String(s.customer));
        if (!userId) break;

        if (s.mode === 'payment') {
          // Lifetime: paid once, never expires.
          await upsert({
            user_id: userId, plan: 'lifetime', status: 'active', until: null,
            stripe_customer_id: String(s.customer),
          });
        } else {
          const sub = await stripe.subscriptions.retrieve(String(s.subscription));
          await upsert({
            user_id: userId,
            plan: planFor(sub.items.data[0]?.price?.id, s.metadata?.plan ?? ''),
            status: sub.status === 'trialing' ? 'active' : sub.status,
            until: new Date(sub.current_period_end * 1000).toISOString(),
            stripe_customer_id: String(s.customer),
            stripe_subscription_id: sub.id,
          });
        }
        break;
      }

      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription;
        const userId = sub.metadata?.supabase_user_id ?? await userIdForCustomer(String(sub.customer));
        if (!userId) break;

        const ended = event.type === 'customer.subscription.deleted' || sub.status === 'canceled';
        await upsert({
          user_id: userId,
          // A cancelled subscription keeps its plan name and its paid-for end date. The app treats
          // it as entitled until that date, because the period has been paid for and cutting
          // someone off the moment they cancel is taking money for time not given.
          plan: planFor(sub.items.data[0]?.price?.id, 'free'),
          status: ended ? 'canceled' : (sub.status === 'trialing' ? 'active' : sub.status),
          until: new Date(sub.current_period_end * 1000).toISOString(),
          stripe_customer_id: String(sub.customer),
          stripe_subscription_id: sub.id,
        });
        break;
      }

      case 'invoice.payment_failed': {
        const inv = event.data.object as Stripe.Invoice;
        const userId = await userIdForCustomer(String(inv.customer));
        if (!userId) break;
        // Marked, not revoked. Stripe will retry the card for a while, and locking someone out on
        // the first failure punishes an expired card rather than a decision to stop paying.
        await upsert({ user_id: userId, status: 'past_due', stripe_customer_id: String(inv.customer) });
        break;
      }
    }
  } catch (err) {
    console.error('webhook handling failed', event.type, err);
    // 500 asks Stripe to retry, which is what should happen if our own write failed.
    return new Response('handler error', { status: 500 });
  }

  return new Response('ok', { status: 200 });
});
