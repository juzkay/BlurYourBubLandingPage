# Blur Your Bub — web app project status

Companion to `VIDEO-BLUR-LAG-STATUS.md` (deep detail on the current video tracking bug). This
doc is the wider picture: what the whole web app is, what's built, what's half-built, and what's
still to do — for handing off to a new chat.

## What this is

`bluryourbub.com` was historically just an app-promo landing page for the existing iOS app. This
repo now also contains a full **web app version** of the product, built from scratch this
project: automatic face-blurring for photos and video, entirely client-side (nothing uploaded,
ever — that's the core privacy pitch, enforced by a strict CSP on `/app/`). Zero-build vanilla
JS/ESM, no Node/npm on this machine, no bundler. A separate `/account/` area handles sign-in and
billing with a looser CSP (needs Supabase + Stripe), kept deliberately separate so the editor's
"nothing leaves your device" guarantee stays provably absolute.

Repo layout:
- `/app/` — the editor (photo + video + bulk/batch), strict CSP
- `/account/` — sign-in, plans, billing, looser CSP
- `/supabase/` — schema, Edge Functions (Deno/TypeScript), email templates
- root — the original marketing site (untouched except noted below)

## What's built and working

**Detection & tracking engine**
- YuNet face detector (ONNX via onnxruntime-web, WebGPU with wasm fallback) — MIT licensed,
  replaced an earlier MediaPipe BlazeFace detector (kept as a fallback option) because BlazeFace
  failed on crowds/small faces/stage lighting.
- Custom `FaceTracker` (association, prediction, reacquisition, OneEuro smoothing), track
  merging (handles fragmented/duplicate tracks), backfill (extends tracks through weak-detection
  gaps using corroborating evidence).
- Keyframe interpolation (`resolveAt`) shared by preview and export — the one path both go
  through, so they can never disagree about what's covered.

**Photo editing** — detect, drag/resize/delete blurs, hand-drawn blurs, blur or pixelate style,
strength/softness controls. Works well; largely stable throughout this whole project.

**Video editing** — same core capabilities plus: timeline scrubbing, play/pause (spacebar),
undo, confidence strip (shows tracked/unsure/no-blur per stretch), "Follow the face" (manual
re-tracking for a stretch the tracker was unsure about), "blur the whole frame" (can be scoped to
just part of the clip, non-draggable/locked region), per-blur visibility (hide/show a specific
blur for a specific stretch without deleting it), export dialog with resolution/quality options.
**This is the area with the current open bug** — see `VIDEO-BLUR-LAG-STATUS.md`. Photo mode does
not have this problem; only video, only on large/high-framerate source files.

**Bulk/batch photos** — process a folder of photos in one pass, per-photo review before export,
zip export.

**Mobile-aware UX** — matches the landing page's light purple gradient theme; loading states use
the app's own animated logo; various UX iterations (clear-preview toggle, export options moved
into a confirmation dialog, whole-frame blur starts from current playhead not clip start, etc.)
— these were all explicitly requested and resolved earlier in the project and are stable.

**Entitlement/gating** — `app/js/core/entitlement.js`: local-only cache (`localStorage`),
read-only from the editor, written only by `/account/`. Gates: bulk/batch photos and video export
above 720p are premium-only; free tier gets standard/low quality exports up to 720p. Pricing
agreed: $6.99/mo, $39/yr, $79 lifetime (USD).

## What's built but NOT finished: billing / accounts

This is the biggest remaining gap before shipping, separate from the video bug.

**Supabase** — Auth (magic-link/OTP) and Postgres (`entitlements` table, RLS restricting to
own-row SELECT only, no client write access) are set up and the schema is applied. Custom SMTP
(Resend) is configured and working — magic-link emails send and arrive (this took real
debugging: an early "Error sending magic link email" turned out to be an SMTP `535 invalid
credentials` error, i.e. the SMTP *username* was wrong, not a delivery/recipient problem).

**Stripe** — Checkout Sessions and Customer Portal are wired via Supabase Edge Functions
(`create-checkout`, `create-portal`), plus a `stripe-webhook` function that verifies signatures
and handles `checkout.session.completed` / `customer.subscription.*` / `invoice.payment_failed`,
writing entitlements via the service-role key only.

**Known-incomplete / needs finishing, in priority order:**

1. **A real end-to-end Stripe purchase has never been completed.** Everything up to clicking
   "Upgrade" has been verified (auth, checkout session creation, CORS), but no one has actually
   run a `4242 4242 4242 4242` test-card purchase through to a written entitlement. This is the
   single most important thing left to verify before this can ship.

2. ~~**CORS workaround / production broken**~~ — **DONE.** All three functions are now deployed
   from this repo's source via the CLI (which turned out to be already authenticated; a full
   `supabase link` is *not* needed, `--project-ref kwdrpbvdssqwcqcvoiqs` on each command is
   enough, and link in fact fails because it wants a database password we don't have). Secrets
   `ALLOWED_ORIGINS=https://bluryourbub.com,http://127.0.0.1:8788,http://localhost:8788` and
   `SITE_ORIGIN=https://bluryourbub.com` are set. Verified live by preflight probe: the prod
   origin is echoed back correctly, both local origins work, an unlisted origin is refused, and
   `Vary: Origin` is present — which is itself the proof that the deployed code is the source in
   this repo rather than the old hand-typed dashboard version.

3. ~~**`stripe-webhook` hand-typed and never redeployed**~~ — **DEPLOYED from source**
   (`--no-verify-jwt`). It now returns Stripe's genuine SDK signature error on a bad signature,
   confirming real `constructEventAsync` verification is running. Its *entitlement-writing* path
   still cannot be called verified until a real purchase fires a real event — that is item 1.

4. **Stripe is still in Test mode.** Switching to Live mode (real price IDs, real webhook
   signing secret, real publishable/secret keys) has not been started.

5. **Account page design polish was mid-flight when interrupted**, not confirmed complete —
   was moving from a "gimmicky" typographic style to something more professional-looking, at the
   user's request. Inter font and "Save 53%" plan tags were applied and screenshot-verified;
   unclear if fully finished.

## Explicitly deferred (not forgotten, just not yet requested)

- Landing page (`bluryourbub.com`'s root marketing site) still has **no nav links to `/app/` or
  `/account/`** — flagged repeatedly through the project, user has consistently said "not yet."
- ~~No cache-busting on script URLs~~ — **DONE.** `tools/stamp-version.py` rewrites every
  first-party `.js`/`.css` URL to carry `?v=<hash-of-all-source>`. One shared hash for every file,
  never per-file, so a module graph can never load two copies of the same module under two URLs.
  `vendor/` is deliberately untouched (third-party drops, and onnxruntime builds its own `.wasm`
  URLs from a directory path that a query string would corrupt). It runs in CI before the Pages
  upload, so committed source stays unstamped and nobody has to remember it. Verified: all 25
  modules load stamped, vendor and the ort wasm path resolve unchanged, and the script is
  idempotent and reversible (`--check`, `--strip`).
- The two duplicate GitHub Pages workflows (`deploy.yml` and `static.yml`) both fired on every
  push to `main` under one concurrency group — a coin-flip over which one actually deployed.
  Collapsed to `deploy.yml` alone.

## Current blocking bug

Video face-tracking visibly loses sync with the subject's real position on large/high-framerate
source video specifically (not photos, not small video files). Actively being debugged across
many iterations this session — 8 real fixes landed, root cause still not fully nailed down as of
the last exchange (a scrub-bar async-seek race was just fixed and is unverified; a separate
run-to-run non-determinism issue in frame sampling was also just discovered and is unexplored).
**Full detail, reproduction steps, and a prioritized next-steps list are in
`VIDEO-BLUR-LAG-STATUS.md`** — read that file in full before touching this area again.

## Quick orientation for a new session

- Local dev: a Python `http.server` on port 8788 has been used all session
  (`http://127.0.0.1:8788/`), serving this repo directly — no build step, just static files.
- The user is non-technical about backend/infra specifics (first time using Stripe) but
  technical enough to run devtools, paste console output, and test methodically — explain
  Stripe/Supabase steps clearly rather than assuming familiarity, but no need to explain basic
  web/JS concepts.
- `BILLING-SETUP.md` in this repo has the full click-by-click Stripe/Supabase setup guide
  already written from earlier in the project.
