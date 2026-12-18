// Receives a brief from /free-concept/ and emails it to us through
// Purelymail's SMTP server, over a TLS socket from the Pages Function.
//
// Pages environment (set in the Cloudflare dashboard, project "diggimedia"):
//   SMTP_USER       the Purelymail mailbox that sends, its full address
//   SMTP_PASSWORD   secret: a Purelymail app password for that mailbox
//   CONCEPT_TO      where briefs go (default info@diggimedia.co.uk)
//   CONCEPT_FROM    sender address (default SMTP_USER); Purelymail must
//                   allow the mailbox to send as it
//   SMTP_HOST       default smtp.purelymail.com (implicit TLS on port 465)
//
// The page posts with `Accept: application/json` and gets JSON back. Without
// JavaScript the browser posts the form itself and is redirected to a page.

import { connect } from 'cloudflare:sockets';

const MAX_FILES = 3;
const MAX_BYTES = 5 * 1024 * 1024;
const FILE_TYPES = /^(image\/(png|jpeg|gif|webp|heic|heif|svg\+xml)|application\/pdf)$/;

const FIELDS = {
  name: { label: 'Name', max: 120, required: true },
  business: { label: 'Business', max: 160, required: true },
  email: { label: 'Email', max: 200, required: true },
  phone: { label: 'Phone', max: 40 },
  about: { label: 'What the business does', max: 4000, required: true, block: true },
  content: { label: 'What should be on the website', max: 6000, required: true, block: true },
  size: { label: 'Size', max: 40 },
  style: { label: 'Look and feel', max: 3000, block: true },
  links: { label: 'Links', max: 3000, block: true },
  domain: { label: 'Has a domain name', max: 40 },
};

export async function onRequestPost({ request, env }) {
  const wantsJson = (request.headers.get('Accept') || '').includes('application/json');
  const reply = (status, body) => {
    if (wantsJson) return Response.json(body, { status });
    if (status === 200) return Response.redirect(new URL('/free-concept/thanks/', request.url), 303);
    return new Response((body.error || 'Something went wrong.') + '\n\nPlease go back and try again.', {
      status,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  };

  let form;
  try {
    form = await request.formData();
  } catch {
    return reply(400, { error: 'We could not read the form. Please try again.' });
  }

  // Bots fill in the hidden field; pretend all went well.
  if ((form.get('website') || '').toString().trim()) return reply(200, { ok: true });

  const data = {};
  for (const [key, spec] of Object.entries(FIELDS)) {
    const value = (form.get(key) || '').toString().trim();
    if (spec.required && !value) {
      return reply(400, { error: `Please fill in "${spec.label}".`, field: key });
    }
    if (value.length > spec.max) {
      return reply(400, { error: `"${spec.label}" is too long, please shorten it.`, field: key });
    }
    data[key] = spec.block ? value : value.replace(/[\r\n]+/g, ' ');
  }
  if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(data.email)) {
    return reply(400, { error: 'Please check your email address.', field: 'email' });
  }
  if (form.get('consent') !== 'yes') {
    return reply(400, { error: 'Please tick the box so we may use your details for your concept.', field: 'consent' });
  }

  const files = form.getAll('images').filter((f) => typeof f === 'object' && f.size > 0);
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (files.length > MAX_FILES || total > MAX_BYTES) {
    return reply(400, { error: 'Please choose up to 3 files, 5 MB in total.', field: 'images' });
  }
  const attachments = [];
  for (const file of files) {
    if (!FILE_TYPES.test(file.type)) {
      return reply(400, { error: `"${file.name}" is not an image or PDF.`, field: 'images' });
    }
    attachments.push({
      name: file.name.replace(/[^\w.\- ]+/g, '_').slice(0, 100) || 'attachment',
      base64: toBase64(await file.arrayBuffer()),
      type: file.type,
    });
  }

  if (!env.SMTP_USER || !env.SMTP_PASSWORD) {
    console.error('concept: SMTP_USER or SMTP_PASSWORD is not set');
    return reply(503, { error: 'Sorry, our form is not working right now.' });
  }

  const text = Object.entries(FIELDS)
    .filter(([key]) => data[key])
    .map(([key, spec]) => (spec.block ? `\n${spec.label}:\n${data[key]}` : `${spec.label}: ${data[key]}`))
    .join('\n') +
    `\n\nAttachments: ${attachments.length ? attachments.map((a) => a.name).join(', ') : 'none'}` +
    `\nSent from ${new URL(request.url).host}/free-concept/ on ${new Date().toISOString()}`;

  const from = env.CONCEPT_FROM || env.SMTP_USER;
  const to = env.CONCEPT_TO || 'info@diggimedia.co.uk';
  const message = buildMessage({
    from: { name: 'Diggi Media website', address: from },
    to,
    replyTo: { name: data.name, address: data.email },
    subject: `Free concept: ${data.business}`,
    text,
    attachments,
  });

  try {
    await sendMail(env, from, to, message);
  } catch (error) {
    console.error('concept: sending failed:', error.message);
    return reply(502, { error: 'Sorry, something went wrong sending your brief.' });
  }
  return reply(200, { ok: true });
}

// A MIME message: the brief as text, files as base64 attachments.
function buildMessage({ from, to, replyTo, subject, text, attachments }) {
  const boundary = 'b' + crypto.randomUUID().replace(/-/g, '');
  const domain = from.address.split('@')[1];
  const lines = [
    `From: ${encodeWord(from.name)} <${from.address}>`,
    `To: <${to}>`,
    `Reply-To: ${encodeWord(replyTo.name)} <${replyTo.address}>`,
    `Subject: ${encodeWord(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(toBase64(new TextEncoder().encode(text))),
  ];
  for (const file of attachments) {
    lines.push(
      `--${boundary}`,
      `Content-Type: ${file.type}; name="${file.name}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${file.name}"`,
      '',
      wrap(file.base64),
    );
  }
  lines.push(`--${boundary}--`, '');
  return lines.join('\r\n');
}

// RFC 2047 encoded word, so names and subjects may hold any character.
function encodeWord(value) {
  return `=?UTF-8?B?${toBase64(new TextEncoder().encode(value))}?=`;
}

function wrap(base64) {
  return base64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

// Just enough SMTP to hand one message to an authenticated submission server.
async function sendMail(env, from, to, message) {
  const socket = connect(
    { hostname: env.SMTP_HOST || 'smtp.purelymail.com', port: Number(env.SMTP_PORT || 465) },
    { secureTransport: 'on' },
  );
  const writer = socket.writable.getWriter();
  const reader = socket.readable.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';

  async function response(expect) {
    for (;;) {
      // A reply is done at a line whose code is followed by a space.
      const match = buffer.match(/^(?:\d{3}-[^\n]*\n)*(\d{3})(?: [^\n]*)?\r?\n/);
      if (match) {
        buffer = buffer.slice(match[0].length);
        if (match[1] !== String(expect)) {
          throw new Error(`SMTP expected ${expect}, got: ${match[0].trim().slice(0, 200)}`);
        }
        return;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('SMTP server closed the connection');
      buffer += value;
    }
  }
  const send = (line) => writer.write(new TextEncoder().encode(line + '\r\n'));

  const timeout = setTimeout(() => socket.close(), 15000);
  try {
    await response(220);
    await send('EHLO diggimedia.co.uk');
    await response(250);
    await send('AUTH PLAIN ' + toBase64(new TextEncoder().encode(`\0${env.SMTP_USER}\0${env.SMTP_PASSWORD}`)));
    await response(235);
    await send(`MAIL FROM:<${from}>`);
    await response(250);
    await send(`RCPT TO:<${to}>`);
    await response(250);
    await send('DATA');
    await response(354);
    // Lines starting with a dot get a second one (RFC 5321 4.5.2).
    await send(message.replace(/^\./gm, '..') + '\r\n.');
    await response(250);
    await send('QUIT');
  } finally {
    clearTimeout(timeout);
    await socket.close().catch(() => {});
  }
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
