import crypto from 'node:crypto';

const DISCORD_ISSUER = 'https://discord.com';
const DISCORD_API = 'https://discord.com/api/v10';
export const DISCORD_SCOPES = 'openid identify email guilds.members.read';

let discoveryCache = null;
let jwksCache = null;

async function fetchJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* non-JSON */ }
  return { res, data };
}

export async function discordDiscovery() {
  if (discoveryCache) return discoveryCache;
  const { res, data } = await fetchJson(`${DISCORD_ISSUER}/.well-known/openid-configuration`);
  if (!res.ok || !data?.authorization_endpoint || !data?.token_endpoint) {
    throw new Error('Discord OIDC discovery failed');
  }
  discoveryCache = data;
  return data;
}

export function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export async function discordAuthorizeUrl({ clientId, redirectUri, state, nonce, challenge }) {
  const disco = await discordDiscovery();
  const url = new URL(disco.authorization_endpoint);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', DISCORD_SCOPES);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function verifyIdToken(idToken, { clientId, nonce }) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('invalid id_token');
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  if (header.alg !== 'RS256') throw new Error('unexpected id_token alg');

  const disco = await discordDiscovery();
  if (!jwksCache || !jwksCache.keys?.some((k) => k.kid === header.kid)) {
    const { res, data } = await fetchJson(disco.jwks_uri);
    if (!res.ok || !data?.keys) throw new Error('JWKS fetch failed');
    jwksCache = data;
  }
  const jwk = jwksCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('id_token kid not found');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headerB64}.${payloadB64}`),
    key,
    Buffer.from(signatureB64, 'base64url'),
  );
  if (!ok) throw new Error('id_token signature invalid');
  if (payload.iss !== DISCORD_ISSUER) throw new Error('id_token iss mismatch');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(clientId)) throw new Error('id_token aud mismatch');
  if (!payload.exp || payload.exp * 1000 < Date.now()) throw new Error('id_token expired');
  if (nonce && payload.nonce !== nonce) throw new Error('id_token nonce mismatch');
  if (!payload.sub) throw new Error('id_token sub missing');
  return payload;
}

/**
 * Exchange the authorization code, verify the ID token, fetch userinfo and
 * check membership of the target guild(s).
 * Returns { sub, email, emailVerified, displayName, member, guildId, membershipUnknown }
 * membershipUnknown=true means Discord API failed; caller must not treat the
 * user as a non-member in that case.
 */
export async function discordCallback({ code, clientId, clientSecret, redirectUri, codeVerifier, nonce, guildIds }) {
  const disco = await discordDiscovery();
  const { res, data: tokens } = await fetchJson(disco.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: codeVerifier,
    }),
  });
  if (!res.ok || !tokens?.access_token || !tokens?.id_token) {
    throw new Error('Discord token exchange failed');
  }
  const claims = await verifyIdToken(tokens.id_token, { clientId, nonce });

  let email = claims.email || null;
  let emailVerified = claims.email_verified === true || claims.email_verified === 'true';
  let displayName = claims.name || claims.preferred_username || '';
  if (disco.userinfo_endpoint) {
    const { res: uiRes, data: ui } = await fetchJson(disco.userinfo_endpoint, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    if (uiRes.ok && ui) {
      email = email || ui.email || null;
      emailVerified = emailVerified || ui.email_verified === true || ui.email_verified === 'true';
      displayName = displayName || ui.global_name || ui.username || ui.name || '';
    }
  }

  // Membership check: only the target guild(s), never enumerate all guilds.
  // The access token is discarded after this function returns.
  let member = false;
  let matchedGuildId = null;
  let membershipUnknown = false;
  for (const guildId of guildIds) {
    const { res: mRes } = await fetchJson(`${DISCORD_API}/users/@me/guilds/${encodeURIComponent(guildId)}/member`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    if (mRes.status === 200) { member = true; matchedGuildId = guildId; break; }
    if (mRes.status === 404) continue;
    membershipUnknown = true; // 429 / 5xx / network: do not judge as non-member
  }
  if (member) membershipUnknown = false;

  return {
    iss: DISCORD_ISSUER,
    sub: String(claims.sub),
    email,
    emailVerified,
    displayName: displayName || 'メンバー',
    member,
    guildId: matchedGuildId,
    membershipUnknown,
  };
}
