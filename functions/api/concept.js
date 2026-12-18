// Receives a brief from /free-concept/ and emails it to us through Postmark.
//
// Pages environment (set in the Cloudflare dashboard, project "diggimedia"):
//   POSTMARK_TOKEN  secret: a Postmark server API token
//   CONCEPT_TO      where briefs go (default info@diggimedia.co.uk)
//   CONCEPT_FROM    a verified Postmark sender (default website@diggimedia.nl)
//
// The page posts with `Accept: application/json` and gets JSON back. Without
// JavaScript the browser posts the form itself and is redirected to a page.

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
      Name: file.name.replace(/[^\w.\- ]+/g, '_').slice(0, 100) || 'attachment',
      Content: toBase64(await file.arrayBuffer()),
      ContentType: file.type,
    });
  }

  if (!env.POSTMARK_TOKEN) {
    console.error('concept: POSTMARK_TOKEN is not set');
    return reply(503, { error: 'Sorry, our form is not working right now.' });
  }

  const text = Object.entries(FIELDS)
    .filter(([key]) => data[key])
    .map(([key, spec]) => (spec.block ? `\n${spec.label}:\n${data[key]}\n` : `${spec.label}: ${data[key]}`))
    .join('\n') +
    `\n\nAttachments: ${attachments.length ? attachments.map((a) => a.Name).join(', ') : 'none'}` +
    `\nSent from ${new URL(request.url).host}/free-concept/ on ${new Date().toISOString()}`;

  const response = await fetch('https://api.postmarkapp.com/email', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': env.POSTMARK_TOKEN,
    },
    body: JSON.stringify({
      From: env.CONCEPT_FROM || 'Diggi Media website <website@diggimedia.nl>',
      To: env.CONCEPT_TO || 'info@diggimedia.co.uk',
      ReplyTo: `"${data.name.replace(/["\\]/g, '')}" <${data.email}>`,
      Subject: `Free concept: ${data.business}`,
      TextBody: text,
      Attachments: attachments,
      MessageStream: 'outbound',
      Tag: 'free-concept',
    }),
  });

  if (!response.ok) {
    console.error('concept: Postmark answered', response.status, await response.text());
    return reply(502, { error: 'Sorry, something went wrong sending your brief.' });
  }
  return reply(200, { ok: true });
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
