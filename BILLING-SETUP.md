# Billing setup

Everything here is done by you in the Stripe and Supabase dashboards. I can't create accounts or
handle your secret keys — and no key marked *secret* should ever be pasted into a file in this repo.

Work through it entirely in Stripe **Test mode** first. Switching to live is the last step.

---

## 1. Stripe — create the products (~10 min)

1. Sign up at <https://stripe.com>, then flip the **Test mode** toggle on (top right).
2. **Product catalogue → Add product**. Make one product, *Blur Studio Premium*, with three prices,
   all in **USD**:

   | Price | Amount | Billing |
   |---|---|---|
   | Monthly | 6.99 | Recurring, monthly |
   | Yearly | 39.00 | Recurring, yearly |
   | Lifetime | 79.00 | One-off |

3. Copy each **Price ID** (looks like `price_1Q...`). You need all three.
prod_V7S8uaEdiWoWxD
prod_V7S83xjlTflfeG
prod_V7S7S0rolXltZ4

## 2. Stripe — keys

**Developers → API keys**:
- **Publishable key** — not needed; checkout is created server-side.
- **Secret key** (`sk_test_...`) — goes into Supabase in step 4. Never into this repo.

## 3. Supabase — the table

Open **SQL Editor → New query**, then copy the *contents* of the file `supabase/schema.sql` into it
and hit Run. (Paste the SQL itself — not the filename.) It is reproduced here so you can copy it
straight from this page:

```sql
create table if not exists public.entitlements (
  user_id                uuid primary key references auth.users (id) on delete cascade,
  plan                   text not null default 'free',
  status                 text not null default 'none',
  until                  timestamptz,
  stripe_customer_id     text,
  stripe_subscription_id text,
  updated_at             timestamptz not null default now()
);

create index if not exists entitlements_customer_idx
  on public.entitlements (stripe_customer_id);

alter table public.entitlements enable row level security;

drop policy if exists "read own entitlement" on public.entitlements;
create policy "read own entitlement"
  on public.entitlements for select
  using (auth.uid() = user_id);
```

That is one table. A signed-in user can read only their own row; nobody can write from a browser.
Entitlements are written solely by the webhook, using the service role.

You should see **Success. No rows returned** — that is what a `create table` reports.

## 4. Supabase — function secrets

**Edge Functions → Secrets**, add:

```
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...        # from step 6 — add it after
PRICE_MONTHLY=price_...
PRICE_YEARLY=price_...
PRICE_LIFETIME=price_...
SITE_ORIGIN=https://bluryourbub.com
```

`SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are provided automatically.

## 5. Supabase — deploy the functions

```bash
supabase functions deploy create-checkout
supabase functions deploy create-portal
supabase functions deploy stripe-webhook --no-verify-jwt
```

`--no-verify-jwt` on the webhook only: Stripe calls it, not a signed-in user, and it authenticates
by signature instead.

## 6. Stripe — the webhook

1. **Developers → Webhooks → Add endpoint**
2. URL: `https://YOUR-PROJECT.supabase.co/functions/v1/stripe-webhook`
3. Events:
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.payment_failed`
4. Copy the **Signing secret** (`whsec_...`) into `STRIPE_WEBHOOK_SECRET` (step 4).

## 7. Stripe — customer portal

**Settings → Billing → Customer portal** → enable. Allow plan changes and cancellation.
This is what "Manage billing" opens; Stripe hosts cancellations, card updates and invoices.

## 8. Supabase — email links

**Authentication → URL Configuration**:
- Site URL: `https://bluryourbub.com`
- Redirect URLs — add **both**:
  - `https://bluryourbub.com/account/`
  - `http://127.0.0.1:8788/account/`  ← required for local testing

A redirect that is not on this list is not rejected with an error; Supabase quietly falls back to
the Site URL instead. The symptom is a sign-in link that dumps you on the live homepage, which
looks like a broken link rather than a missing allow-list entry.

## 9. Fill in `account/config.js`  ← easy to miss, nothing works without it

This is the only step that is not in a dashboard. Open the file in your editor and replace the
placeholders. Leaving them causes `Failed to fetch` on sign-in, because the page tries to reach a
host that does not exist.

```js
export const SUPABASE_URL = 'https://YOUR-PROJECT.supabase.co';
export const SUPABASE_ANON_KEY = 'eyJ...';       // Settings → API → anon/public
```
Plus the three Price IDs. All three values are public by design — the anon key grants only what
row-level security allows.

## 10. Test it

1. Open `/account/`, sign in with a real email you can read.
2. Pick a plan. Pay with `4242 4242 4242 4242`, any future expiry, any CVC.
3. You should land back on `/account/` and see **PREMIUM**.
4. Open `/app/` and confirm batch photos and 4K export are unlocked.
5. In Stripe, cancel the subscription and confirm the app returns to Free after the period ends.

## 11. Going live

Flip Stripe out of Test mode, then repeat: new prices, new secret key, new webhook + signing
secret. Update the Supabase secrets and `config.js`. Test-mode data does not carry over.

---

## How it fits together

```
/app/      strict CSP, no network at all. Reads entitlement from localStorage.
/account/  sign-in + billing. Talks to Supabase, redirects to Stripe.
           Writes entitlement into localStorage for /app/ to read.

Stripe ──webhook──▶ stripe-webhook ──service role──▶ entitlements table
```

The editor never talks to a server, so "your photos are never uploaded" stays literally true and
checkable in the Network tab. Billing lives on a page that has no access to your photos.

**A determined user can edit localStorage and unlock Premium.** That is a deliberate trade: any
check a browser makes can be bypassed by whoever owns the browser, and the alternative is uploading
the photo to be judged — the one thing this product exists not to do.
