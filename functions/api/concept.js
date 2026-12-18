// Receives a brief from /free-concept/ and keeps it in Cloudflare: the brief
// in the D1 database bound as DB, any images in the R2 bucket bound as FILES
// (both in wrangler.toml). Briefs are read at /admin/, behind Access.
//
// Spam: a hidden honeypot field, and Turnstile, checked here when the
// TURNSTILE_SECRET secret is set in the Pages project (Infisical
// /diggimedia/website/turnstileSecret).
//
// Abuse of the uploads: only JPEG, PNG, WebP and GIF are kept, recognised by
// their first bytes rather than by what the browser claims, and stored under
// the type those bytes say. Hard limits keep R2 far inside its free 10 GB:
// a few briefs per visitor a day, a ceiling on briefs a day for everyone, and
// a ceiling on all files stored together (LIMITS, each can be overridden by a
// variable of the same name).
//
// The page posts with `Accept: application/json` and gets JSON back. Without
// JavaScript the browser posts the form itself and is redirected to a page.

import { FIELDS, ensureSchema } from '../_lib/briefs.js';

const MAX_FILES = 3;
const MAX_BYTES = 5 * 1024 * 1024;
const LIMITS = {
  BRIEFS_PER_VISITOR_PER_DAY: 3,
  BRIEFS_PER_DAY: 30,
  STORED_BYTES: 1024 * 1024 * 1024,
};
const DAY = 24 * 60 * 60 * 1000;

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

  const limit = (name) => Number(env[name]) || LIMITS[name];
  const ipHash = await sha256(request.headers.get('CF-Connecting-IP') || 'unknown');
  const since = new Date(Date.now() - DAY).toISOString();
  let stored = 0;
  try {
    await ensureSchema(env.DB);
    const counts = await env.DB.prepare(
      `SELECT COUNT(*) AS today, COALESCE(SUM(ip_hash = ?), 0) AS visitor,
              (SELECT COALESCE(SUM(bytes), 0) FROM briefs) AS stored
         FROM briefs WHERE created_at > ?`,
    )
      .bind(ipHash, since)
      .first();
    if (counts.visitor >= limit('BRIEFS_PER_VISITOR_PER_DAY')) {
      return reply(429, { error: 'We already have your brief. If something is missing, just email us.' });
    }
    if (counts.today >= limit('BRIEFS_PER_DAY')) {
      console.warn('concept: daily limit reached');
      return reply(429, { error: 'We have had a lot of briefs today. Please try again tomorrow, or email us.' });
    }
    stored = counts.stored;
  } catch (error) {
    console.error('concept: reading limits failed:', error.message);
    return reply(502, { error: 'Sorry, something went wrong sending your brief.' });
  }

  const files = form.getAll('images').filter((f) => typeof f === 'object' && f.size > 0);
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (files.length > MAX_FILES || total > MAX_BYTES) {
    return reply(400, { error: 'Please choose up to 3 images, 5 MB in total.', field: 'images' });
  }
  if (files.length && stored + total > limit('STORED_BYTES')) {
    console.warn('concept: storage ceiling reached, refusing files');
    return reply(400, { error: 'We cannot take images right now. Please remove them and send links instead.', field: 'images' });
  }
  const images = [];
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const kind = imageKind(bytes);
    if (!kind) {
      return reply(400, { error: `"${file.name}" is not a JPEG, PNG, WebP or GIF image.`, field: 'images' });
    }
    images.push({ bytes, kind, name: file.name });
  }

  const id = `${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 8)}`;
  try {
    const kept = [];
    for (const [i, image] of images.entries()) {
      const base = image.name.replace(/\.[^.]*$/, '').replace(/[^\w\- ]+/g, '_').slice(0, 80) || 'image';
      const name = `${base}.${image.kind.ext}`;
      const key = `briefs/${id}/${i + 1}-${name}`;
      await env.FILES.put(key, image.bytes, { httpMetadata: { contentType: image.kind.type } });
      kept.push({ key, name, type: image.kind.type, size: image.bytes.length });
    }
    const columns = Object.keys(FIELDS);
    await env.DB.prepare(
      `INSERT INTO briefs (id, created_at, host, ip_hash, bytes, files, ${columns.join(', ')})
       VALUES (?, ?, ?, ?, ?, ?, ${columns.map(() => '?').join(', ')})`,
    )
      .bind(
        id,
        new Date().toISOString(),
        new URL(request.url).host,
        ipHash,
        kept.reduce((sum, f) => sum + f.size, 0),
        JSON.stringify(kept),
        ...columns.map((c) => data[c]),
      )
      .run();
  } catch (error) {
    console.error('concept: storing the brief failed:', error.message);
    return reply(502, { error: 'Sorry, something went wrong sending your brief.' });
  }
  return reply(200, { ok: true });
}

// What an image really is, from its first bytes; null for anything else.
function imageKind(b) {
  const starts = (...sig) => sig.every((v, i) => b[i] === v);
  const ascii = (at, text) => [...text].every((c, i) => b[at + i] === c.charCodeAt(0));
  if (starts(0xff, 0xd8, 0xff)) return { type: 'image/jpeg', ext: 'jpg' };
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { type: 'image/png', ext: 'png' };
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return { type: 'image/gif', ext: 'gif' };
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return { type: 'image/webp', ext: 'webp' };
  return null;
}

// Visitors are counted by a hash of their address, not the address itself.
async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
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
