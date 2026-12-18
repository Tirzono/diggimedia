// A brief's uploaded file, from R2.
export async function onRequestGet({ env, params }) {
  const key = (params.path || []).join('/');
  if (!key.startsWith('briefs/')) return new Response('Not found', { status: 404 });
  const object = await env.FILES.get(key);
  if (!object) return new Response('Not found', { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('Content-Disposition', 'inline');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
  return new Response(object.body, { headers });
}
