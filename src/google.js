// Google APIs (Search Console, GA4) with a service account: GOOGLE_SERVICE_ACCOUNT_JSON is the JSON key file
// Google gives you. The service account's email must be added as a user on the Search Console property and
// the GA4 property (read-only roles are enough). Read-only scopes only.

const SCOPES = 'https://www.googleapis.com/auth/webmasters.readonly https://www.googleapis.com/auth/analytics.readonly';
let cached = null; // { token, expiresAt, email }

export const googleConnected = (env) => !!env.GOOGLE_SERVICE_ACCOUNT_JSON;

function serviceAccount(env) {
  let key;
  try {
    key = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  } catch {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON (paste the whole key file)');
  }
  if (!key.client_email || !key.private_key) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key');
  return key;
}

export const serviceAccountEmail = (env) => serviceAccount(env).client_email;

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlText = (s) => b64url(new TextEncoder().encode(s));

async function signJwt(key) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlText(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64urlText(JSON.stringify({ iss: key.client_email, scope: SCOPES, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const pem = key.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const k = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', k, new TextEncoder().encode(`${header}.${claims}`));
  return `${header}.${claims}.${b64url(sig)}`;
}

export async function googleToken(env) {
  const key = serviceAccount(env);
  if (cached && cached.email === key.client_email && Date.now() < cached.expiresAt) return cached.token;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await signJwt(key) }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error(`Google sign-in failed (${r.status}): ${j.error_description || j.error || 'no details'}`);
  cached = { token: j.access_token, expiresAt: Date.now() + ((j.expires_in || 3600) - 300) * 1000, email: key.client_email };
  return j.access_token;
}

// One Google API call; throws with Google's message on failure.
export async function googleApi(env, url, body) {
  const token = await googleToken(env);
  const r = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Google ${r.status}: ${j.error?.message || 'no details'}`);
  return j;
}
