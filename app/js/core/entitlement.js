/**
 * What this user is entitled to, read locally.
 *
 * The editor never asks a server anything — that is the product's central claim and it is enforced
 * by a `connect-src 'self'` policy, not by good intentions. So entitlement is not checked here; it
 * is *cached* here. Signing in and paying happen on a separate page which is allowed to talk to
 * Supabase and Stripe, and that page writes the result into local storage for this one to read.
 *
 * A determined user can edit local storage and unlock the paid features. That is accepted rather
 * than overlooked: any check the browser performs can be bypassed by whoever controls the browser,
 * and the alternative — sending the photo to a server to be judged — is the one thing this app
 * exists not to do. Friction is the deterrent, and for a consumer tool it is sufficient.
 */

const KEY = 'byb.entitlement';

/** Plans that unlock the paid features. `lifetime` never expires. */
const PAID_PLANS = new Set(['monthly', 'yearly', 'lifetime']);

/**
 * @typedef {object} Entitlement
 * @property {'free'|'monthly'|'yearly'|'lifetime'} plan
 * @property {'active'|'past_due'|'canceled'|'none'} status
 * @property {number|null} until epoch seconds; null for lifetime
 * @property {string|null} email
 * @property {number} updatedAt epoch seconds
 */

const FREE = { plan: 'free', status: 'none', until: null, email: null, updatedAt: 0 };

/** @returns {Entitlement} */
export function readEntitlement() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...FREE };
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || !value.plan) return { ...FREE };
    return { ...FREE, ...value };
  } catch {
    return { ...FREE };
  }
}

export function writeEntitlement(value) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...FREE, ...value, updatedAt: Math.floor(Date.now() / 1000) }));
  } catch { /* private browsing; the user simply stays on the free tier */ }
}

export function clearEntitlement() {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}

/**
 * Whether the paid features are unlocked.
 *
 * A subscription that has lapsed keeps working until its paid-for period actually ends, because
 * Stripe reports the period end and there is no reason to cut someone off early. `past_due` is
 * treated as still entitled for the same reason: a card that failed to renew is a billing problem
 * to resolve, not a reason to lock someone out of photos they are part-way through.
 */
export function hasPremium(now = Date.now() / 1000) {
  const e = readEntitlement();
  if (!PAID_PLANS.has(e.plan)) return false;
  if (e.status === 'canceled' && (!e.until || e.until < now)) return false;
  if (e.plan === 'lifetime') return true;
  return !e.until || e.until > now;
}

/** Human-readable plan name for the UI. */
export function planLabel() {
  const e = readEntitlement();
  switch (e.plan) {
    case 'monthly': return 'Premium — monthly';
    case 'yearly': return 'Premium — yearly';
    case 'lifetime': return 'Premium — lifetime';
    default: return 'Free';
  }
}

/** Longest video export edge a plan allows. Free tops out at 720p. */
export const FREE_MAX_EXPORT_EDGE = 720;

/** Quality steps the free tier may choose. */
export const FREE_QUALITIES = new Set(['standard', 'low']);
