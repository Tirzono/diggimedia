// Everything under /admin/ is behind Cloudflare Access (Tirzono/infrastructure,
// cloudflare-diggimedia-concepts.tf). Access stops a visitor at the edge; this
// checks its token as well, so a hostname or path that Access was not told
// about still shows nothing. ACCESS_AUD and ACCESS_TEAM_DOMAIN are in
// wrangler.toml.

let keys = null;

export async function onRequest({ request, env, next }) {
  if (!env.ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) {
    return new Response('Admin is not configured.', { status: 503 });
  }
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || cookie(request, 'CF_Authorization');
  if (!token || !(await verify(token, env))) {
    return new Response('Forbidden', { status: 403 });
  }
  const response = await next();
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Robots-Tag', 'noindex');
  return new Response(response.body, { status: response.status, headers });
}

function cookie(request, name) {
  const match = (request.headers.get('Cookie') || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? match[1] : null;
}

function decode(part) {
  const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

async function verify(token, env) {
  try {
    const [head, body, signature] = token.split('.');
    const header = JSON.parse(new TextDecoder().decode(decode(head)));
    const claims = JSON.parse(new TextDecoder().decode(decode(body)));
    const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (header.alg !== 'RS256' || claims.iss !== issuer || !audience.includes(env.ACCESS_AUD)) return false;
    if (!claims.exp || claims.exp * 1000 < Date.now()) return false;

    let jwk = (keys || []).find((k) => k.kid === header.kid);
    if (!jwk) {
      const response = await fetch(`${issuer}/cdn-cgi/access/certs`);
      keys = (await response.json()).keys || [];
      jwk = keys.find((k) => k.kid === header.kid);
    }
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode(signature), new TextEncoder().encode(`${head}.${body}`));
  } catch (error) {
    console.error('admin: token check failed:', error.message);
    return false;
  }
}
