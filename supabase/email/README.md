# Auth email templates

Paste these into **Supabase → Authentication → Emails**. There are two worth doing, because the
first email a new person gets is *Confirm signup*, not *Magic Link* — customising only the latter
leaves the one most people actually see unbranded.

| Template | When it is sent |
|---|---|
| **Confirm signup** | First time an address is used |
| **Magic Link** | Every sign-in after that |

Set the **Subject** as well as the body:

- Confirm signup → `Confirm your email — Blur Your Bub`
- Magic Link → `Your Blur Your Bub sign-in link`

---

## If sign-in emails fail to send

A `500 unexpected_failure` with *"Error sending magic link email"* is the built-in mail service
failing to deliver — not a problem with your project, your keys or these templates. (A rate limit
looks different: `429` with `over_email_send_rate_limit`.)

The usual cause is the recipient's provider rejecting Supabase's shared sender. **Microsoft
addresses — hotmail.com, outlook.com, live.com — are the worst for this**, because Microsoft blocks
shared sending infrastructure aggressively and Supabase's built-in service is shared across every
free project on the platform.

**Check Supabase → Logs → Auth first — it is the only place the real reason appears.** Everything the
browser sees is a generic 500. The log line names the actual SMTP response, and that single line
usually ends the search:

| Log line | Meaning |
|---|---|
| `535 "Authentication credentials invalid"` | Custom SMTP is on and its username/password are wrong. Nothing to do with templates, recipients or the built-in service. |
| `550` / `554` / mentions of policy or reputation | The recipient's provider refused the sender. |
| No SMTP line at all | The built-in service failed before sending. |

For a 535 with Resend, the username must be the literal word `resend` — not an email address and not
the API key. That one field accounts for most of them. The password is the API key itself (`re_…`).

To get moving again immediately, turn custom SMTP **off**: the built-in service takes over, which is
rate limited but enough to test with.

Two ways to tell a recipient-side rejection apart quickly:

1. Send to a **Gmail** address. If that arrives and Outlook does not, it is the sender being
   blocked, and no amount of configuration on your side will fix it.
2. Check **Supabase → Logs → Auth** for the `error_id` in the failure response — it will show the
   underlying SMTP rejection.

The fix is custom SMTP, below. There is no way to make the built-in service deliver reliably.

## Setting up custom SMTP (Resend)

Free tier is 3,000 emails a month, which is far beyond what sign-in links need.

1. Sign up at <https://resend.com> and add `bluryourbub.com` as a domain.
2. Add the DNS records it gives you (SPF, DKIM, and a return-path CNAME) wherever your domain is
   managed. Wait for it to verify — usually minutes.
3. Create an **API key**.
4. In **Supabase → Authentication → Emails → SMTP Settings**, enable custom SMTP:

   ```
   Host:            smtp.resend.com
   Port:            465
   Username:        resend
   Password:        <your Resend API key>
   Sender email:    hello@bluryourbub.com
   Sender name:     Blur Your Bub
   ```

5. Send yourself another link. It should now arrive from *Blur Your Bub*, and land in inboxes rather
   than being refused.

Doing this also removes the built-in service's rate limit of a handful of emails per hour, which
would otherwise stop sign-ins working on any busy day.

## The sender name cannot be changed without SMTP

The `From` on these emails — *Supabase Auth &lt;noreply@mail.app.supabase.io&gt;* — is fixed while
you use Supabase's built-in mail service. The subject and body will say Blur Your Bub, but the
sender will not.

To get *Blur Your Bub &lt;hello@bluryourbub.com&gt;* you need **custom SMTP**: Authentication →
Emails → SMTP Settings. Any of Resend, Postmark, Mailgun or SendGrid will do; all have free tiers
big enough for this.

Worth doing before launch for a second reason: the built-in service is **rate limited to a handful
of emails per hour** and is explicitly not meant for production. On a busy day people would simply
stop receiving sign-in links, which looks exactly like the site being broken.
