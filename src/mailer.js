/**
 * Transactional Verification Email Dispatcher (Cloudflare Workers & Node.js compatible).
 *
 * Supports:
 *  - Resend       (RESEND_API_KEY + EMAIL_FROM)
 *  - Brevo        (BREVO_API_KEY + EMAIL_FROM)
 *  - SendGrid     (SENDGRID_API_KEY + EMAIL_FROM)
 *  - Dev Console  (Automatic fallback on local dev when no provider API key is set yet)
 */

function readEnv(c, key) {
  return (
    c?.env?.[key] ||
    (typeof process !== 'undefined' ? process.env?.[key] : undefined) ||
    ''
  );
}

export function resolvePublicAppUrl(c) {
  const configured = readEnv(c, 'PUBLIC_APP_URL').trim();
  if (configured) return configured.replace(/\/+$/, '');

  const origin = (c?.req?.header('Origin') || '').trim();
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        return u.origin;
      }
    } catch {
      // ignore invalid header
    }
  }
  return 'http://localhost:5173';
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildVerificationEmailContent({ name, verificationUrl }) {
  const safeName = escapeHtml(name || 'Member');
  const safeUrl = escapeHtml(verificationUrl);
  const subject = 'Confirm Your Umoja Terra Account';

  const text = [
    `Hello ${name || 'Member'},`,
    '',
    'Thank you for registering on Umoja Terra.',
    'Please confirm your email address and activate your account by opening the verification link below:',
    '',
    verificationUrl,
    '',
    'This link expires in 24 hours. If you did not request this account, you can safely ignore this message.'
  ].join('\n');

  const html = `
<!DOCTYPE html>
<html>
  <body style="margin:0;padding:24px;background-color:#FAF9F6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1E293B;">
    <div style="max-width:540px;margin:0 auto;background:#FFFFFF;border:1px solid #E5E0D5;border-radius:12px;overflow:hidden;">
      <div style="background:#1A3E26;padding:22px 28px;color:#FFFFFF;">
        <div style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#D4AF37;font-weight:700;">Umoja Terra Verification</div>
        <h1 style="margin:6px 0 0;font-size:20px;font-weight:700;">Confirm Your Email Address</h1>
      </div>
      <div style="padding:28px;">
        <p style="margin:0 0 14px;font-size:15px;line-height:1.6;">Hello <strong>${safeName}</strong>,</p>
        <p style="margin:0 0 22px;font-size:14px;line-height:1.6;color:#475569;">
          Click the button below to verify that this email address exists and belongs to you. Your Umoja Terra account will only be created once confirmed.
        </p>
        <div style="margin:24px 0;">
          <a href="${safeUrl}" style="display:inline-block;background:#1A3E26;color:#FFFFFF;text-decoration:none;padding:13px 24px;border-radius:8px;font-weight:700;font-size:14px;">
            Confirm My Account &rarr;
          </a>
        </div>
        <p style="margin:20px 0 6px;font-size:12px;color:#64748B;">Or copy and paste this link into your browser:</p>
        <p style="margin:0 0 20px;font-size:12px;word-break:break-all;color:#1A3E26;">${safeUrl}</p>
        <hr style="border:none;border-top:1px solid #E5E7EB;margin:20px 0;" />
        <p style="margin:0;font-size:12px;color:#94A3B8;">This verification link expires in 24 hours. If you did not initiate this request, no account will be created.</p>
      </div>
    </div>
  </body>
</html>`.trim();

  return { subject, text, html };
}

export async function sendVerificationEmail(c, { toEmail, toName, token }) {
  const appUrl = resolvePublicAppUrl(c);
  const verificationUrl = `${appUrl}/?verify_email=${encodeURIComponent(token)}`;
  const { subject, text, html } = buildVerificationEmailContent({ name: toName, verificationUrl });

  const fromEmail = readEnv(c, 'EMAIL_FROM') || 'Umoja Terra <noreply@umojaterra.com>';
  const resendKey = readEnv(c, 'RESEND_API_KEY');
  const brevoKey = readEnv(c, 'BREVO_API_KEY');
  const sendgridKey = readEnv(c, 'SENDGRID_API_KEY');

  // 1. Resend API
  if (resendKey) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [toEmail],
        subject,
        html,
        text
      })
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      return {
        sent: false,
        error: errBody?.message || 'Unable to deliver verification email to this address. Please check that the email exists.'
      };
    }
    return { sent: true, provider: 'resend' };
  }

  // 2. Brevo (Sendinblue) API
  if (brevoKey) {
    const senderMatch = /^(.*)<([^>]+)>$/.exec(fromEmail.trim());
    const sender = senderMatch
      ? { name: senderMatch[1].trim() || 'Umoja Terra', email: senderMatch[2].trim() }
      : { name: 'Umoja Terra', email: fromEmail.trim() };

    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': brevoKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        sender,
        to: [{ email: toEmail, name: toName || toEmail }],
        subject,
        htmlContent: html,
        textContent: text
      })
    });
    if (!res.ok) {
      return {
        sent: false,
        error: 'Unable to deliver verification email to this address. Please check that the email exists.'
      };
    }
    return { sent: true, provider: 'brevo' };
  }

  // 3. SendGrid API
  if (sendgridKey) {
    const senderMatch = /^(.*)<([^>]+)>$/.exec(fromEmail.trim());
    const fromObj = senderMatch
      ? { name: senderMatch[1].trim() || 'Umoja Terra', email: senderMatch[2].trim() }
      : { name: 'Umoja Terra', email: fromEmail.trim() };

    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sendgridKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: toEmail, name: toName || toEmail }] }],
        from: fromObj,
        subject,
        content: [
          { type: 'text/plain', value: text },
          { type: 'text/html', value: html }
        ]
      })
    });
    if (!res.ok) {
      return {
        sent: false,
        error: 'Unable to deliver verification email to this address. Please check that the email exists.'
      };
    }
    return { sent: true, provider: 'sendgrid' };
  }

  // 4. Strict production enforcement if REQUIRE_EMAIL_PROVIDER=true
  if (readEnv(c, 'REQUIRE_EMAIL_PROVIDER') === 'true') {
    return {
      sent: false,
      error: 'Email delivery provider is not configured on the server (set RESEND_API_KEY, BREVO_API_KEY, or SENDGRID_API_KEY).'
    };
  }

  // 5. Local Development Console Outbox (never leaks token in HTTP response)
  console.log('\n📧 ============================================================');
  console.log(`📨 [UMOJA DEV EMAIL OUTBOX] Verification Email Dispatched`);
  console.log(`   To:      ${toName} <${toEmail}>`);
  console.log(`   Subject: ${subject}`);
  console.log(`   Confirm: ${verificationUrl}`);
  console.log('============================================================\n');

  return { sent: true, provider: 'dev-outbox' };
}
