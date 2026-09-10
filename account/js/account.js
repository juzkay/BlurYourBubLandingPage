/**
 * Sign-in and billing.
 *
 * Talks to Supabase over plain fetch rather than pulling in the JS SDK. Two reasons: the SDK is a
 * few hundred kilobytes for the three endpoints actually used here, and every dependency added to a
 * page that handles authentication is a dependency that can later decide to phone somewhere new.
 *
 * The one job this page does for the editor is to write an entitlement into local storage. The
 * editor reads it and never asks anyone anything.
 */

import { SUPABASE_URL, SUPABASE_ANON_KEY, PRICES } from '../config.js';
import { writeEntitlement, clearEntitlement, planLabel } from '../../app/js/core/entitlement.js';

const $ = (id) => document.getElementById(id);
const els = {
  signIn: $('signIn'), signInForm: $('signInForm'), email: $('email'),
  sendLink: $('sendLink'), signInNote: $('signInNote'),
  account: $('account'), whoami: $('whoami'), planNow: $('planNow'),
  plans: $('plans'), planGrid: $('planGrid'),
  manage: $('manage'), managePlan: $('managePlan'), signOut: $('signOut'),
  status: $('status'),
};

const SESSION_KEY = 'byb.session';

function say(message, kind = '') {
  els.status.textContent = message;
  els.status.className = 'acct-status' + (kind ? ` ${kind}` : '');
}

// ---------------------------------------------------------------- session

function readSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; }
}
function writeSession(s) {
  try { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch { /* ignore */ }
}
function dropSession() {
  try { localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
}

/**
 * Picks up the tokens Supabase appends to the URL after a magic link is followed, then removes
 * them from the address bar so an access token is not left sitting in history or copied into a
 * shared link.
 */
function claimTokensFromUrl() {
  if (!location.hash || location.hash.length < 2) return null;
  const params = new URLSearchParams(location.hash.slice(1));
  const access_token = params.get('access_token');
  const refresh_token = params.get('refresh_token');
  const expires_in = Number(params.get('expires_in') || 3600);
  history.replaceState(null, '', location.pathname + location.search);
  if (!access_token) return null;
  return { access_token, refresh_token, expires_at: Math.floor(Date.now() / 1000) + expires_in };
}

async function api(path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`${SUPABASE_URL}${path}`, {
    method,
    headers: {
      apikey: SUPABASE_ANON_KEY,
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error_description || data?.msg || data?.error || `Request failed (${res.status})`);
  return data;
}

async function refreshIfNeeded(session) {
  if (!session) return null;
  if (session.expires_at - 60 > Date.now() / 1000) return session;
  if (!session.refresh_token) return null;
  try {
    const data = await api('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST', body: { refresh_token: session.refresh_token },
    });
    const next = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + (data.expires_in || 3600),
    };
    writeSession(next);
    return next;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- entitlement

/**
 * Reads the user's row and mirrors it into the editor's local cache.
 *
 * A missing row is not an error — it simply means this person has never paid, which is the normal
 * state for most users.
 */
async function syncEntitlement(session, email) {
  const rows = await api('/rest/v1/entitlements?select=plan,status,until', { token: session.access_token });
  const row = Array.isArray(rows) && rows[0];
  const value = row
    ? {
        plan: row.plan || 'free',
        status: row.status || 'none',
        until: row.until ? Math.floor(new Date(row.until).getTime() / 1000) : null,
        email,
      }
    : { plan: 'free', status: 'none', until: null, email };
  writeEntitlement(value);
  return value;
}

// ---------------------------------------------------------------- rendering

function renderPlans() {
  els.planGrid.innerHTML = '';
  for (const [key, plan] of Object.entries(PRICES)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'plan' + (plan.save ? ' best' : '');
    b.innerHTML =
      `<span><span class="name">${plan.label}${plan.save ? `<span class="tag">${plan.save}</span>` : ''}</span>`
      + `<span class="note">${plan.note}</span></span>`
      + `<span class="price">${plan.amount}</span>`;
    b.addEventListener('click', () => startCheckout(key, plan));
    els.planGrid.appendChild(b);
  }
}

function renderAccount(session, email, ent) {
  els.signIn.hidden = true;
  els.account.hidden = false;
  els.whoami.textContent = `Signed in as ${email}.`;

  const paid = ent.plan !== 'free';
  els.planNow.innerHTML = paid
    ? `<span>Your plan: <b>${planLabel()}</b>${ent.until ? ` — renews ${new Date(ent.until * 1000).toLocaleDateString()}` : ''}</span><span class="badge">PREMIUM</span>`
    : '<span>Your plan: <b>Free</b> — single photos and videos, 720p export</span>';

  els.plans.hidden = paid;
  els.manage.hidden = !paid;
  if (!paid) renderPlans();
}

function renderSignedOut() {
  els.account.hidden = true;
  els.signIn.hidden = false;
  clearEntitlement();
}

// ---------------------------------------------------------------- actions

async function startCheckout(key, plan) {
  const session = await refreshIfNeeded(readSession());
  if (!session) { renderSignedOut(); say('Please sign in again.', 'err'); return; }
  say('Opening secure checkout…');
  try {
    const data = await api('/functions/v1/create-checkout', {
      method: 'POST', token: session.access_token,
      body: { price_id: plan.id, mode: plan.mode, plan: key,
              return_url: `${location.origin}${location.pathname}` },
    });
    if (!data?.url) throw new Error('Checkout could not be started.');
    location.href = data.url;
  } catch (err) {
    say(err.message || 'Could not start checkout.', 'err');
  }
}

async function openPortal() {
  const session = await refreshIfNeeded(readSession());
  if (!session) { renderSignedOut(); return; }
  say('Opening billing…');
  try {
    const data = await api('/functions/v1/create-portal', {
      method: 'POST', token: session.access_token,
      body: { return_url: `${location.origin}${location.pathname}` },
    });
    if (!data?.url) throw new Error('Billing portal is not available yet.');
    location.href = data.url;
  } catch (err) {
    say(err.message || 'Could not open billing.', 'err');
  }
}

els.signInForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = els.email.value.trim();
  if (!email) return;
  els.sendLink.disabled = true;
  say('');
  try {
    // `redirect_to` is a query parameter on this endpoint, not a body field.
    //
    // Sending it in the body — which is how the JS SDK's own API reads — means it is silently
    // ignored, and Supabase falls back to the project's Site URL. Testing locally then bounced
    // people to the live site, which looks like a broken link rather than a misplaced parameter.
    const redirectTo = `${location.origin}${location.pathname}`;
    await api(`/auth/v1/otp?redirect_to=${encodeURIComponent(redirectTo)}`, {
      method: 'POST',
      body: { email, create_user: true },
    });
    els.signInNote.textContent = `Check ${email} for a sign-in link. You can close this tab.`;
  } catch (err) {
    // Supabase reports a failed send as a bare "Error sending magic link email", which reads like a
    // fault in this site. It is usually the recipient's provider refusing Supabase's shared sender
    // — Microsoft addresses especially — and nothing here can change that.
    const msg = String(err?.message || '');
    if (/sending.*email/i.test(msg)) {
      say('We could not send the email. Some providers block our current mail service — '
        + 'try a Gmail address, or let us know and we will sort it out.', 'err');
    } else if (/rate limit/i.test(msg)) {
      say('Too many sign-in emails just now. Wait a few minutes and try again.', 'err');
    } else {
      say(msg || 'Could not send the link.', 'err');
    }
  } finally {
    els.sendLink.disabled = false;
  }
});

els.signOut.addEventListener('click', () => {
  dropSession();
  clearEntitlement();
  renderSignedOut();
  say('Signed out. The Studio still works on the free tier.');
});

els.managePlan.addEventListener('click', openPortal);

// ---------------------------------------------------------------- boot

/**
 * Catches the commonest setup mistake before it becomes a mystery.
 *
 * With the placeholders still in place the page tries to reach a host that does not exist, and the
 * browser reports only "Failed to fetch" — which reads like a broken Supabase project rather than a
 * file that has not been filled in yet.
 */
function configLooksUnset() {
  const problems = [];
  if (!SUPABASE_URL || SUPABASE_URL.includes('YOUR-PROJECT')) problems.push('SUPABASE_URL');
  if (!SUPABASE_ANON_KEY || SUPABASE_ANON_KEY.startsWith('YOUR-') || SUPABASE_ANON_KEY.length < 40) {
    problems.push('SUPABASE_ANON_KEY');
  }
  const unset = Object.entries(PRICES).filter(([, v]) => v.id.includes('REPLACE')).map(([k]) => k);
  if (unset.length) problems.push(`price IDs (${unset.join(', ')})`);
  return problems;
}

(async () => {
  const missing = configLooksUnset();
  if (missing.length) {
    renderSignedOut();
    els.signInForm.querySelector('button').disabled = true;
    say(`Not configured yet — fill in account/config.js: ${missing.join(', ')}. See BILLING-SETUP.md step 9.`, 'err');
    return;
  }

  const fromLink = claimTokensFromUrl();
  if (fromLink) writeSession(fromLink);

  const session = await refreshIfNeeded(readSession());
  if (!session) { renderSignedOut(); return; }

  try {
    const user = await api('/auth/v1/user', { token: session.access_token });
    const ent = await syncEntitlement(session, user.email);
    renderAccount(session, user.email, ent);

    // Returning from Stripe: the webhook may land a moment after the redirect, so the row is
    // re-read a few times before concluding nothing happened. Reporting "still free" to someone who
    // has just paid is the single worst moment to be wrong.
    if (new URLSearchParams(location.search).get('checkout') === 'success') {
      say('Payment received — activating…');
      for (let i = 0; i < 6 && ent.plan === 'free'; i++) {
        await new Promise((r) => setTimeout(r, 1200));
        const again = await syncEntitlement(session, user.email);
        if (again.plan !== 'free') {
          renderAccount(session, user.email, again);
          say('You’re on Premium. Enjoy.', 'ok');
          return;
        }
      }
      say('Payment received. If your plan does not appear in a minute, refresh this page.');
    }
  } catch (err) {
    dropSession();
    renderSignedOut();
    say(err.message || 'Please sign in again.', 'err');
  }
})();
