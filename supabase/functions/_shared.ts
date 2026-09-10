// Shared helpers for the billing functions.

/**
 * Origins allowed to call these functions.
 *
 * A list rather than a single value, because the site is legitimately served from more than one
 * origin — the live domain and a local server during development. Pinning it to one meant every
 * call from localhost was blocked by the browser, and CORS failures surface as a bare
 * "Failed to fetch" with no clue that the origin was the problem.
 *
 * `ALLOWED_ORIGINS` is comma-separated; `SITE_ORIGIN` is used if it is not set.
 */
export function allowedOrigins(): string[] {
  const list = Deno.env.get('ALLOWED_ORIGINS') ?? Deno.env.get('SITE_ORIGIN') ?? '';
  return list.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Decides where Stripe may send a customer back to.
 *
 * The browser asks, and the browser is not trusted with the answer: this becomes `success_url`,
 * a destination a *paying* customer is handed to, so an unchecked value turns this endpoint into
 * an open redirect carrying the credibility of a payment page. Only the origin is checked against
 * the allow-list, because only the origin is a security question.
 *
 * The path is kept. The client asks to return to `/account/`, which is the page that reads
 * `?checkout=success` and refreshes the entitlement — validating down to a bare origin would land
 * a customer who has just paid on the marketing homepage with no sign anything happened, which is
 * a worse failure than the one being defended against and an easy one to introduce here.
 */
export function safeReturnUrl(requested: unknown): string {
  const allowed = allowedOrigins();
  const fallback = Deno.env.get('SITE_ORIGIN') || allowed[0] || '';
  if (typeof requested !== 'string' || !requested) return fallback;
  try {
    const url = new URL(requested);
    if (!allowed.includes(url.origin)) return fallback;
    // Query and fragment are dropped: callers append their own, and carrying a caller-supplied
    // one through only creates ways for the two to collide.
    return `${url.origin}${url.pathname}`;
  } catch {
    return fallback;
  }
}

/**
 * The origin is echoed back only when it is on the list — never reflected blindly, which would
 * let any site call these endpoints with a user's credentials attached.
 */
export function cors(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  const allowed = allowedOrigins();
  const permitted = allowed.length === 0 || allowed.includes(origin);
  return {
    'Access-Control-Allow-Origin': permitted && origin ? origin : (allowed[0] ?? '*'),
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    // Responses differ per origin, so caches must not share one across sites.
    Vary: 'Origin',
  };
}

export function json(body: unknown, status = 200, req?: Request) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...(req ? cors(req) : {}), 'Content-Type': 'application/json' },
  });
}

/**
 * Identifies the caller from their Supabase access token.
 *
 * The token is verified by asking Supabase who it belongs to, rather than by decoding it here.
 * Decoding a JWT tells you what it claims; only verification tells you whether that claim is true,
 * and this is the boundary that decides who gets charged and who gets entitled.
 */
export async function requireUser(req: Request) {
  const auth = req.headers.get('Authorization') ?? '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return null;

  const res = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${token}`, apikey: Deno.env.get('SUPABASE_ANON_KEY')! },
  });
  if (!res.ok) return null;
  const user = await res.json();
  return user?.id ? user as { id: string; email: string } : null;
}

/** Service-role writes. Never reachable from a browser. */
export async function adminFetch(path: string, init: RequestInit = {}) {
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  return fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}
