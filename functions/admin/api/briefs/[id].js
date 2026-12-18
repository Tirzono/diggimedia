// Moves one brief along (status, notes), or deletes it with its files.
import { STATUSES, ensureSchema } from '../../../_lib/briefs.js';

export async function onRequestPatch({ request, env, params }) {
  const body = await request.json().catch(() => ({}));
  if (body.status !== undefined && !STATUSES.includes(body.status)) {
    return Response.json({ error: 'Unknown status' }, { status: 400 });
  }
  if (body.notes !== undefined && (typeof body.notes !== 'string' || body.notes.length > 10000)) {
    return Response.json({ error: 'Notes must be text, up to 10,000 characters' }, { status: 400 });
  }
  await ensureSchema(env.DB);
  const result = await env.DB.prepare(
    'UPDATE briefs SET status = COALESCE(?, status), notes = COALESCE(?, notes) WHERE id = ?',
  )
    .bind(body.status ?? null, body.notes ?? null, params.id)
    .run();
  if (!result.meta.changes) return Response.json({ error: 'Not found' }, { status: 404 });
  return Response.json({ ok: true });
}

export async function onRequestDelete({ env, params }) {
  await ensureSchema(env.DB);
  const row = await env.DB.prepare('SELECT files FROM briefs WHERE id = ?').bind(params.id).first();
  if (!row) return Response.json({ error: 'Not found' }, { status: 404 });
  const keys = JSON.parse(row.files || '[]').map((f) => f.key);
  if (keys.length) await env.FILES.delete(keys);
  await env.DB.prepare('DELETE FROM briefs WHERE id = ?').bind(params.id).run();
  return Response.json({ ok: true });
}
