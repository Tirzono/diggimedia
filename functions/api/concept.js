// Receives a brief from /free-concept/ and keeps it in Cloudflare: the brief
// in the D1 database bound as DB, any images in the R2 bucket bound as FILES
// (both in wrangler.toml). Briefs are read at /admin/, behind Access.
//
// Spam: a hidden honeypot field, and Turnstile, checked here when the
// TURNSTILE_SECRET secret is set in the Pages project (Infisical
// /diggimedia/website/turnstileSecret).
//
// The page posts with `Accept: application/json` and gets JSON back. Without
// JavaScript the browser posts the form itself and is redirected to a page.

import { FIELDS, ensureSchema } from '../_lib/briefs.js';

const MAX_FILES = 3;
const MAX_BYTES = 5 * 1024 * 1024;
const FILE_TYPES = /^(image\/(png|jpeg|gif|webp|heic|heif)|application\/pdf)$/;

// The page asks for the Turnstile site key, so it lives in wrangler.toml only.
export function onRequestGet({ env }) {
  return Response.json({ turnstileSitekey: env.TURNSTILE_SITEKEY || null });
}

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

  if (env.TURNSTILE_SECRET) {
    const passed = await checkTurnstile(env.TURNSTILE_SECRET, form.get('cf-turnstile-response'), request);
    if (!passed) {
      return reply(400, { error: 'Please wait for the security check under the form to finish, then try again.', field: 'turnstile' });
    }
  } else {
    console.warn('concept: TURNSTILE_SECRET is not set, skipping the bot check');
  }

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
  for (const file of files) {
    if (!FILE_TYPES.test(file.type)) {
      return reply(400, { error: `"${file.name}" is not an image or PDF.`, field: 'images' });
    }
  }

  const id = `${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 8)}`;
  try {
    const stored = [];
    for (const [i, file] of files.entries()) {
      const name = file.name.replace(/[^\w.\- ]+/g, '_').slice(0, 100) || `file-${i + 1}`;
      const key = `briefs/${id}/${i + 1}-${name}`;
      await env.FILES.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
      stored.push({ key, name, type: file.type, size: file.size });
    }
    await ensureSchema(env.DB);
    const columns = Object.keys(FIELDS);
    await env.DB.prepare(
      `INSERT INTO briefs (id, created_at, host, files, ${columns.join(', ')})
       VALUES (?, ?, ?, ?, ${columns.map(() => '?').join(', ')})`,
    )
      .bind(id, new Date().toISOString(), new URL(request.url).host, JSON.stringify(stored), ...columns.map((c) => data[c]))
      .run();
  } catch (error) {
    console.error('concept: storing the brief failed:', error.message);
    return reply(502, { error: 'Sorry, something went wrong sending your brief.' });
  }
  return reply(200, { ok: true });
}

async function checkTurnstile(secret, token, request) {
  if (!token) return false;
  const body = new FormData();
  body.append('secret', secret);
  body.append('response', token.toString());
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) body.append('remoteip', ip);
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    const result = await response.json();
    return result.success === true;
  } catch (error) {
    console.error('concept: Turnstile check failed:', error.message);
    return false;
  }
}
