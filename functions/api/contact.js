// POST /api/contact: the contact form (src/pages/contact.astro).
// Runs as a Cloudflare Pages Function. It checks every field, verifies Cloudflare Turnstile, then sends two emails:
// the message to the company mailbox (reply goes to the sender), and a short confirmation to the sender (reply goes
// to the company mailbox). Nothing is stored here.
//
// Sending: through Resend when RESEND_API_KEY is set, otherwise through Microsoft 365 (Microsoft Graph, app-only)
// when the three MS_ settings are set. Reuses the same Cloudflare Pages settings as /api/apply.

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export async function onRequestPost({ request, env }) {
  const mailbox = env.HR_MAILBOX || 'hr@crescoprime.com';
  const fallback = `Please email ${mailbox} instead.`;

  let form;
  try {
    form = await request.formData();
  } catch {
    return json(400, { ok: false, message: `We could not read the form. ${fallback}` });
  }

  // The hidden trap field: people never see it, bots fill it in. Pretend it worked.
  if (form.get('website')) return json(200, { ok: true });

  const text = (name, max) => String(form.get(name) ?? '').trim().slice(0, max);
  const a = {
    name: text('name', 120),
    email: text('email', 200),
    company: text('company', 160),
    phone: text('phone', 40),
    topic: text('topic', 120),
    message: text('message', 3000),
    consent: form.get('consent') === 'yes',
  };

  const errors = {};
  if (!a.name) errors.name = 'Please enter your name.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email)) errors.email = 'Please enter a valid email address.';
  if (!a.message || a.message.length < 10) errors.message = 'Please write a short message (at least 10 characters).';
  if (!a.consent) errors.consent = 'Please tick this box to send your message.';

  if (Object.keys(errors).length) {
    console.log('Contact refused, fields:', Object.keys(errors).join(', ')); // names only, for the live log
    return json(400, { ok: false, errors, message: 'Please check the highlighted fields.' });
  }

  // Switched off until the settings exist, so a half-configured site never loses a message silently.
  const dryRun = env.MAIL_DRY_RUN === '1';
  const via = env.RESEND_API_KEY ? 'resend' : env.MS_TENANT_ID && env.MS_CLIENT_ID && env.MS_CLIENT_SECRET ? 'microsoft' : null;
  if (!env.TURNSTILE_SECRET_KEY || (!dryRun && !via)) {
    return json(503, { ok: false, message: `The contact form is not switched on yet. ${fallback}` });
  }

  // Cloudflare Turnstile: was this sent by a person?
  const verdict = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: new URLSearchParams({
      secret: env.TURNSTILE_SECRET_KEY,
      response: String(form.get('cf-turnstile-response') || ''),
      remoteip: request.headers.get('CF-Connecting-IP') || '',
    }),
  })
    .then((r) => r.json())
    .catch(() => ({ success: false }));
  if (!verdict.success) {
    console.log('Contact refused, spam check:', (verdict['error-codes'] || []).join(', ') || 'no answer');
    return json(403, { ok: false, message: 'The spam check did not pass. Please wait a moment and send the form again.' });
  }

  const submitted = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const rows = [
    ['Name', a.name],
    ['Email', a.email],
    ['Company', a.company || 'Not given'],
    ['Phone', a.phone || 'Not given'],
    ['Topic', a.topic || 'General enquiry'],
    ['Message', a.message],
    ['Consent', `Agreed to the privacy policy, ${submitted}`],
  ];
  const cell = 'padding:8px 12px;border-bottom:1px solid #e3e3df;vertical-align:top;';
  const teamHtml = `<div style="font:15px/1.5 Arial,sans-serif;color:#242424">
<h2 style="margin:0 0 16px;font-size:20px">New message from ${escape(a.name)}</h2>
<table style="border-collapse:collapse;max-width:640px">${rows
    .map(([k, v]) => `<tr><td style="${cell}color:#6b6b66;white-space:nowrap">${escape(k)}</td><td style="${cell}white-space:pre-wrap">${escape(v)}</td></tr>`)
    .join('')}</table>
<p style="margin:16px 0 0;color:#6b6b66;font-size:13px">Sent from the contact form on crescoprime.com. Reply to this email to answer ${escape(a.name)}.</p></div>`;

  const first = a.name.split(/\s+/)[0];
  const ackHtml = `<div style="font:15px/1.6 Arial,sans-serif;color:#242424;max-width:560px">
<p>Hi ${escape(first)},</p>
<p>Thank you for contacting Cresco Prime. Your message has reached our team and we will reply to this address.</p>
<p>Cresco Prime<br><span style="color:#6b6b66">IT services and consulting, Frisco, Texas<br>crescoprime.com</span></p></div>`;

  const subjectTopic = a.topic ? `${a.topic} | ` : '';
  const teamMail = {
    to: { address: mailbox },
    replyTo: { address: a.email, name: a.name },
    subject: `Contact: ${subjectTopic}${a.name}`,
    html: teamHtml,
  };
  const ackMail = {
    to: { address: a.email, name: a.name },
    replyTo: { address: mailbox },
    subject: 'We received your message | Cresco Prime',
    html: ackHtml,
  };

  if (dryRun) {
    return json(200, { ok: true, dryRun: { via: via || 'none', from: senderOf(env, mailbox, via), team: teamMail, sender: ackMail } });
  }

  const send = via === 'resend' ? (m) => sendResend(env, m) : async (m) => sendGraph(await graphToken(env), mailbox, m);
  try {
    await send(teamMail);
  } catch (error) {
    console.error('Contact message not delivered:', error.message); // no sender data in the logs
    return json(502, { ok: false, message: `Your message could not be delivered. ${fallback}` });
  }
  // The confirmation is a courtesy: if it fails, the message has still reached the team.
  try {
    await send(ackMail);
  } catch (error) {
    console.error('Contact confirmation not sent:', error.message);
  }
  return json(200, { ok: true });
}

const senderOf = (env, mailbox, via) => (via === 'microsoft' ? mailbox : env.MAIL_FROM || 'Cresco Prime <apply@careers.crescoprime.com>');
const named = ({ address, name }) => (name ? `${name.replace(/["<>]/g, '')} <${address}>` : address);

// Resend: https://resend.com/docs/api-reference/emails/send-email
async function sendResend(env, m) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({
      from: senderOf(env, null, 'resend'),
      to: [named(m.to)],
      reply_to: named(m.replyTo),
      subject: m.subject,
      html: m.html,
    }),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(`resend ${response.status} ${detail.name || ''}`);
  }
}

// Microsoft 365: Microsoft Graph sendMail as the company mailbox.
async function sendGraph(token, mailbox, m) {
  const person = ({ address, name }) => ({ emailAddress: { address, ...(name && { name }) } });
  const message = {
    subject: m.subject,
    body: { contentType: 'HTML', content: m.html },
    toRecipients: [person(m.to)],
    replyTo: [person(m.replyTo)],
  };
  const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}/sendMail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, saveToSentItems: true }),
  });
  if (response.status !== 202) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(`sendMail ${response.status} ${detail.error?.code || ''}`);
  }
}

let cached = null; // a token lasts about an hour; reuse it while this worker instance is warm
async function graphToken(env) {
  if (cached && cached.expires > Date.now() + 60_000) return cached.value;
  const response = await fetch(`https://login.microsoftonline.com/${env.MS_TENANT_ID}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: env.MS_CLIENT_ID,
      client_secret: env.MS_CLIENT_SECRET,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw new Error(`token ${response.status} ${data.error || ''}`);
  cached = { value: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return cached.value;
}
