-- Entitlements for the web app.
--
-- Deliberately minimal: one row per user saying what they are entitled to and until when. No
-- photos, no videos, no processing history — the app never sends any of that anywhere, and a table
-- that could hold it would undermine the claim.

create table if not exists public.entitlements (
  user_id                uuid primary key references auth.users (id) on delete cascade,
  plan                   text not null default 'free',      -- free | monthly | yearly | lifetime
  status                 text not null default 'none',      -- none | active | past_due | canceled
  until                  timestamptz,                       -- period end; null for lifetime
  stripe_customer_id     text,
  stripe_subscription_id text,
  updated_at             timestamptz not null default now()
);

create index if not exists entitlements_customer_idx
  on public.entitlements (stripe_customer_id);

alter table public.entitlements enable row level security;

-- A signed-in user may read their own row. Nobody may write from the browser: entitlements are
-- only ever set by the Stripe webhook, running with the service role. Letting the client write here
-- would make the paywall a suggestion rather than a record.
drop policy if exists "read own entitlement" on public.entitlements;
create policy "read own entitlement"
  on public.entitlements for select
  using (auth.uid() = user_id);
