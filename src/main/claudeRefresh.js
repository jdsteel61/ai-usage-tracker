'use strict';

/**
 * Opt-in OAuth token refresh for a Claude profile, so the API top-up keeps
 * working when Claude Code has not run locally for a while. The saved access
 * token is short-lived; Claude Code normally renews it. This does the same with
 * the saved refresh token and writes the rotated pair back (atomically, only
 * the token fields, every other field kept). It is skipped whenever the saved
 * access token is still valid, and abandoned if the credentials file changes
 * while the request is in flight (Claude Code renewed it first), so the two
 * never overwrite each other's rotation. Tokens are never logged or returned
 * in an error.
 */
const fs = require('fs');
const { resolveCredentialFile } = require('./claudeCredentials');
const { writeFileAtomic } = require('./atomicWrite');

const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'; // Claude Code's public OAuth client
const SKEW_MS = 2 * 60_000; // renew a little before the stated expiry
const TIMEOUT_MS = 15_000;
const TOKEN_RE = /^[!-~]{1,4096}$/;

function readOauth(configDir, deps) {
  const resolved = resolveCredentialFile(configDir, deps.credentialFs);
  if (!resolved.ok) return null;
  try {
    const raw = (deps.readFileSync || fs.readFileSync)(resolved.file, 'utf8');
    const data = JSON.parse(raw);
    const oauth = data && data.claudeAiOauth;
    if (!oauth || typeof oauth !== 'object') return null;
    return { file: resolved.file, mtimeMs: resolved.mtimeMs, data, oauth };
  } catch { return null; }
}

/** True when the saved access token is missing or at/near its stated expiry. */
function needsRefresh(configDir, deps = {}) {
  const cur = readOauth(configDir, deps);
  if (!cur) return false;
  const now = deps.now ? deps.now() : Date.now();
  return !(Number.isFinite(cur.oauth.expiresAt) && cur.oauth.expiresAt > now + SKEW_MS);
}

/** { ok: true, refreshed: boolean } or { ok: false, code, message }. Never throws. */
async function refreshClaudeToken(configDir, deps = {}) {
  const fail = (code, message) => ({ ok: false, code, message });
  const before = readOauth(configDir, deps);
  if (!before) return fail('NO_AUTH', 'No usable saved Claude login in this profile');
  const now = deps.now ? deps.now() : Date.now();
  if (Number.isFinite(before.oauth.expiresAt) && before.oauth.expiresAt > now + SKEW_MS && !deps.force) {
    return { ok: true, refreshed: false };
  }
  const refreshToken = before.oauth.refreshToken;
  if (typeof refreshToken !== 'string' || !TOKEN_RE.test(refreshToken)) {
    return fail('NO_AUTH', 'Saved Claude login has no refresh token; sign in to Claude Code again');
  }
  let res;
  try {
    res = await (deps.fetchImpl || fetch)(deps.tokenUrl || TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID }),
      signal: globalThis.AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch { return fail('NETWORK', 'Claude token refresh unreachable'); }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    return fail('NO_AUTH', 'Claude refused the saved login; sign in to Claude Code again');
  }
  if (!res.ok) return fail(`HTTP_${res.status}`, `Claude token refresh returned ${res.status}`);
  let body;
  try { body = await res.json(); } catch { return fail('INVALID', 'Claude token refresh returned malformed JSON'); }
  const access = body && body.access_token;
  const rotated = body && body.refresh_token;
  const lifetime = Number(body && body.expires_in);
  if (typeof access !== 'string' || !TOKEN_RE.test(access) || !(lifetime > 0)
      || (rotated !== undefined && (typeof rotated !== 'string' || !TOKEN_RE.test(rotated)))) {
    return fail('INVALID', 'Claude token refresh returned an unusable token');
  }
  // Claude Code may have renewed (and rotated) while we waited: keep its file.
  const after = readOauth(configDir, deps);
  if (!after || after.mtimeMs !== before.mtimeMs || after.oauth.refreshToken !== refreshToken) {
    return after ? { ok: true, refreshed: false } : fail('NO_AUTH', 'Claude login changed during refresh');
  }
  const next = { ...after.data, claudeAiOauth: { ...after.oauth, accessToken: access,
    refreshToken: rotated || refreshToken, expiresAt: (deps.now ? deps.now() : Date.now()) + lifetime * 1000 } };
  try {
    (deps.writeFileAtomic || writeFileAtomic)(after.file, JSON.stringify(next), deps.credentialFs ? { fsImpl: deps.credentialFs } : undefined);
  } catch {
    // The old refresh token may now be spent server-side; say so plainly.
    return fail('WRITE', 'Claude token was refreshed but could not be saved; sign in to Claude Code again');
  }
  return { ok: true, refreshed: true };
}

module.exports = { refreshClaudeToken, needsRefresh, TOKEN_URL, CLIENT_ID };
