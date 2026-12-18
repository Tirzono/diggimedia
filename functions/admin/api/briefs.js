// The briefs, newest first, for /admin/.
import { STATUSES, ensureSchema } from '../../_lib/briefs.js';

export async function onRequestGet({ env }) {
  await ensureSchema(env.DB);
  const { results } = await env.DB.prepare('SELECT * FROM briefs ORDER BY created_at DESC LIMIT 500').all();
  for (const row of results) row.files = JSON.parse(row.files || '[]');
  return Response.json({ briefs: results, statuses: STATUSES });
}
