'use strict';

/** Claude usage: local status-line capture first, with an opt-in API top-up.
 * Local capture reads only the usage file Claude Code's status line wrote. The
 * API top-up (off by default, per profile) runs only when the newest reading
 * is older than API_TOPUP_AFTER_MS, behind the claudeApiBudget rate budget.
 * It reads the access token from the profile's .credentials.json and sends
 * it to the usage endpoint. It never writes or refreshes credentials. */
const fs = require('fs');
const { usagePath } = require('../claudeStatusline');
const { parseRetryAfter } = require('../claudeApiBudget');
const { resolveCredentialFile } = require('../claudeCredentials');
const { normalizeIdentity } = require('../claudeIdentity');
const { refreshClaudeToken, needsRefresh } = require('../claudeRefresh');
const { mergeClaudeReadings, staleLimit, LOCAL_STALE_MS, API_STALE_MS } = require('../claudeMerge');
const { CLAUDE_LOCAL_NOTE, CLAUDE_API_NOTE, clampPercent, okSnapshot, errorSnapshot } = require('./model');

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const USER_AGENT = 'ai-usage-tracker/1.5 (claude-usage-topup)';
const API_TOPUP_AFTER_MS = 10 * 60_000;
const API_TIMEOUT_MS = 15_000;
const TOKEN_RE = /^[!-~]{1,4096}$/; // visible ASCII only: safe to place in a header
const MAX_MODEL_WINDOWS = 6;
const MODEL_LABEL_MAX = 40;
const WINDOW_SPECS = [
  ['five_hour', 'session', '5 hr', 5 * 3600],
  ['seven_day', 'weekly', 'Week', 7 * 24 * 3600],
];

function normalizeClaudeUsage(data, now = Date.now()) {
  const windows = [];
  const timestamps = [];
  for (const [key, kind, label, periodSeconds] of WINDOW_SPECS) {
    const w = data && data.windows && data.windows[key];
    if (!w || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100
        || !Number.isFinite(w.observedAt) || w.observedAt > now
        || !(Date.parse(w.resetsAt) > now)) continue;
    windows.push({ id: `claude:${kind}`, kind, label, usedPercent: w.usedPercent,
      resetsAt: w.resetsAt, periodSeconds, observedAt: w.observedAt });
    timestamps.push(w.observedAt);
  }
  if (!windows.length) return errorSnapshot('claude', 'NO_DATA',
    'No current Claude usage captured. Enable local capture in Settings, then use Claude Code.');
  const fetchedAt = Math.min(...timestamps);
  return { ...okSnapshot('claude', { windows, fetchedAt, notes: [CLAUDE_LOCAL_NOTE] }),
    source: 'claude-statusline', stale: now - fetchedAt > LOCAL_STALE_MS };
}

/** Plain-text model name: letters, digits, spaces and a few separators only. */
function modelLabel(name) {
  if (typeof name !== 'string') return '';
  return name.replace(/[^\p{L}\p{N} .\-_+()]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, MODEL_LABEL_MAX).trim();
}

function modelSlug(value) {
  return typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MODEL_LABEL_MAX) : '';
}

/** Pure: model-specific weekly limits from body.limits (kind 'weekly_scoped'
 * with scope.model). Shown only in hover detail and the copy summary. Malformed,
 * expired or duplicate entries are skipped; at most MAX_MODEL_WINDOWS are kept. */
function modelWindows(body, now) {
  const out = [];
  const limits = body && Array.isArray(body.limits) ? body.limits : [];
  for (const lim of limits) {
    if (out.length >= MAX_MODEL_WINDOWS) break;
    if (!lim || lim.kind !== 'weekly_scoped') continue;
    const model = lim.scope && lim.scope.model;
    if (!model || typeof model !== 'object') continue;
    const slug = modelSlug(model.id) || modelSlug(model.display_name);
    const label = modelLabel(model.display_name) || modelLabel(model.id);
    const resetsAt = typeof lim.resets_at === 'string' ? Date.parse(lim.resets_at) : NaN;
    if (!slug || !label || typeof lim.percent !== 'number' || !Number.isFinite(lim.percent)
        || lim.percent < 0 || lim.percent > 100 || !(resetsAt > now)) continue;
    const id = `claude:model:${slug}`;
    if (out.some((w) => w.id === id)) continue;
    out.push({ id, kind: 'other', label, usedPercent: lim.percent,
      resetsAt: new Date(resetsAt).toISOString(), periodSeconds: 7 * 24 * 3600, observedAt: now });
  }
  return out;
}

/** Pure: the usage endpoint's { five_hour|seven_day: { utilization, resets_at } }. */
function normalizeClaudeApiUsage(body, auth, now = Date.now()) {
  const windows = [];
  for (const [key, kind, label, periodSeconds] of WINDOW_SPECS) {
    const w = body && body[key];
    const usedPercent = w ? clampPercent(w.utilization) : null;
    const resetsAt = w ? Date.parse(w.resets_at) : NaN;
    if (usedPercent === null || !(resetsAt > now)) continue;
    windows.push({ id: `claude:${kind}`, kind, label, usedPercent,
      resetsAt: new Date(resetsAt).toISOString(), periodSeconds, observedAt: now });
  }
  if (!windows.length) return errorSnapshot('claude', 'NO_DATA', 'Claude usage API returned no current subscription windows');
  return { ...okSnapshot('claude', { plan: auth && auth.plan ? String(auth.plan).slice(0, 40) : null,
    windows: [...windows, ...modelWindows(body, now)], fetchedAt: now, notes: [CLAUDE_API_NOTE] }), source: 'claude-api', stale: false };
}

/** Read-only token access. null when signed out or the credential file is not
 * a plain file inside the profile folder; { mtimeMs } is what the budget watches
 * to learn that the user signed in again. A token that is not plain visible
 * ASCII is treated as no usable login and is never put in a header. */
function readClaudeAuth(deps = {}) {
  const resolved = resolveCredentialFile(deps.configDir, deps.credentialFs);
  if (!resolved.ok) return null;
  const { mtimeMs } = resolved;
  let raw;
  try { raw = (deps.readFileSync || fs.readFileSync)(resolved.file, 'utf8'); } catch { return null; }
  try {
    const oauth = (JSON.parse(raw) || {}).claudeAiOauth || {};
    if (typeof oauth.accessToken !== 'string' || !TOKEN_RE.test(oauth.accessToken)) return { token: null, mtimeMs };
    return { token: oauth.accessToken, plan: oauth.subscriptionType || null, mtimeMs };
  } catch { return { token: null, mtimeMs }; }
}

/** One usage API call. Never retries. Error snapshots carry retryAfterMs on 429. */
async function fetchClaudeApi(auth, deps = {}) {
  const { AbortSignal } = globalThis;
  if (typeof auth.token !== 'string' || !TOKEN_RE.test(auth.token)) {
    return errorSnapshot('claude', 'NO_AUTH', 'Claude sign-in needed: no usable saved login in this profile');
  }
  const fetchImpl = deps.fetchImpl || fetch;
  const timeout = AbortSignal.timeout(API_TIMEOUT_MS);
  let res;
  try {
    res = await fetchImpl(deps.usageUrl || USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        Accept: 'application/json',
        'anthropic-beta': 'oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
        'User-Agent': USER_AGENT,
      },
      signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout,
    });
  } catch {
    // Transport errors from an authenticated request can echo request headers:
    // never copy their text anywhere.
    return errorSnapshot('claude', 'NETWORK', 'Claude usage API unreachable');
  }
  const now = deps.now ? deps.now() : Date.now();
  if (res.status === 401 || res.status === 403) {
    return errorSnapshot('claude', 'NO_AUTH', 'Claude sign-in needed: the usage API rejected the saved login');
  }
  if (res.status === 429) {
    const header = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
    const snap = errorSnapshot('claude', 'HTTP_429', 'Claude usage API rate limited');
    return { ...snap, retryAfterMs: parseRetryAfter(header, now) };
  }
  if (!res.ok) return errorSnapshot('claude', `HTTP_${res.status}`, `Claude usage API returned ${res.status}`);
  let body;
  try { body = await res.json(); } catch { return errorSnapshot('claude', 'INVALID', 'Claude usage API returned malformed JSON'); }
  return normalizeClaudeApiUsage(body, auth, now);
}

/** Explicit account verification, never part of the polling loop. Shares the
 * usage rate budget, and never refreshes or writes the profile's credentials. */
async function verifyClaudeAccount(deps = {}) {
  const { AbortSignal } = globalThis;
  const auth = readClaudeAuth(deps);
  const fail = (code, message, retryAt) => ({ ok: false, error: { code, message,
    ...(Number.isFinite(retryAt) ? { retryAt } : {}) } });
  if (!auth?.token) return fail('NO_AUTH', 'No usable saved Claude login in this profile');
  const id = deps.profileId || 'claude';
  const state = { credMtimeMs: auth.mtimeMs, localAt: deps.localAt || 0 };
  if (!deps.budget) return fail('SUSPENDED', 'Claude API budget is unavailable');
  const verdict = deps.budget.check(id, state, { force: true });
  if (!verdict.ok) return fail(verdict.reason === 'auth' ? 'NO_AUTH' : verdict.reason === 'cooldown' ? 'HTTP_429'
    : verdict.reason === 'suspended' ? 'SUSPENDED' : 'QUEUED',
    verdict.reason === 'auth' ? 'API login rejected; sign in to Claude Code in this local profile again'
      : 'Account verification is waiting for the Claude API budget', verdict.retryAt);
  if (!deps.budget.begin(id)) return fail('SUSPENDED', 'Claude API budget could not be saved');
  try {
    const timeout = AbortSignal.timeout(API_TIMEOUT_MS);
    const res = await (deps.fetchImpl || fetch)(deps.profileUrl || PROFILE_URL, {
      method: 'GET', headers: { Authorization: `Bearer ${auth.token}`, Accept: 'application/json',
        'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': USER_AGENT },
      signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout,
    });
    if (res.status === 429) {
      const now = deps.now ? deps.now() : Date.now();
      const retryAt = deps.budget.rateLimited(id, parseRetryAfter(res.headers?.get?.('retry-after'), now));
      return fail('HTTP_429', 'Claude account API rate limited', retryAt);
    }
    if (res.status === 401) {
      deps.budget.authFailed(id, state);
      return fail('NO_AUTH', 'API login rejected; sign in to Claude Code in this local profile again');
    }
    // A profile-only scope rejection must not block an otherwise working usage token.
    if (res.status === 403) return fail('PROFILE_FORBIDDEN', 'Claude API did not allow account verification for this login');
    if (!res.ok) return fail(`HTTP_${res.status}`, `Claude account API returned ${res.status}`);
    let body;
    try { body = await res.json(); } catch { return fail('INVALID', 'Claude account API returned malformed JSON'); }
    const identity = normalizeIdentity(body?.account, body?.organization, 'api');
    if (!identity) return fail('INVALID', 'Claude account API returned no recognizable account identity');
    deps.budget.success(id);
    return { ok: true, identity, credentialMtimeMs: auth.mtimeMs,
      verifiedAt: deps.now ? deps.now() : Date.now() };
  } catch {
    return fail('NETWORK', 'Claude account verification failed; no identity was verified');
  }
}

function readLocalClaude(deps, now) {
  let data;
  try { data = JSON.parse((deps.readFileSync || fs.readFileSync)(deps.usagePath || usagePath(deps.configDir), 'utf8')); }
  catch { return errorSnapshot('claude', 'NO_DATA', 'Enable local capture in Settings, then use Claude Code to collect usage.'); }
  return normalizeClaudeUsage(data, now);
}

/** Run the API top-up if the budget allows. Returns an ok snapshot, or an
 * error snapshot describing why there is no new API reading. Waiting states
 * carry error.retryAt (wall clock) so the caller can schedule the next try. */
async function topUpFromApi(deps, localAt) {
  const budget = deps.budget;
  const id = deps.profileId || 'claude';
  let auth = readClaudeAuth(deps);
  if (!auth || !auth.token) return errorSnapshot('claude', 'NO_AUTH', 'Claude sign-in needed: no saved login in this profile');
  // Opt-in: renew an expired token (the refresh endpoint is separate from the
  // usage endpoint, so it does not spend the usage rate budget).
  if (deps.tokenRefresh && needsRefresh(deps.configDir, deps)) {
    const renewed = await refreshClaudeToken(deps.configDir, deps);
    if (renewed.ok) auth = readClaudeAuth(deps) || auth;
    else if (renewed.code === 'NO_AUTH' || renewed.code === 'WRITE') return errorSnapshot('claude', 'NO_AUTH', renewed.message);
  }
  const state = { credMtimeMs: auth.mtimeMs, localAt };
  const withRetry = (snap, retryAt) => (Number.isFinite(retryAt) ? { ...snap, error: { ...snap.error, retryAt } } : snap);
  const verdict = budget.check(id, state, { force: !!deps.force });
  if (!verdict.ok) {
    if (verdict.reason === 'auth') return errorSnapshot('claude', 'NO_AUTH', 'Claude sign-in needed: sign in to Claude Code again');
    if (verdict.reason === 'suspended') {
      return withRetry(errorSnapshot('claude', 'SUSPENDED', 'Claude usage API top-up is paused: its rate budget is not safely saved'), verdict.retryAt);
    }
    if (verdict.reason === 'cooldown') return withRetry(errorSnapshot('claude', 'HTTP_429', 'Claude usage API rate limited'), verdict.retryAt);
    return withRetry(errorSnapshot('claude', 'QUEUED', 'Claude usage API check is waiting for its turn'), verdict.retryAt);
  }
  if (!budget.begin(id)) {
    return errorSnapshot('claude', 'SUSPENDED', 'Claude usage API top-up is paused: its rate budget is not safely saved');
  }
  const snap = await fetchClaudeApi(auth, deps);
  if (snap.ok) budget.success(id);
  else if (snap.error.code === 'HTTP_429') {
    return withRetry(snap, budget.rateLimited(id, snap.retryAfterMs));
  } else if (snap.error.code === 'NO_AUTH') budget.authFailed(id, state);
  return snap;
}

/** `deps`: { configDir, profileId, apiTopUp, tokenRefresh (opt-in OAuth renewal), budget, force (manual refresh), previous (last stored reading),
 * fetchImpl, now, signal, readFileSync, credentialFs, usagePath }. Session and
 * weekly each take the newest observation across local capture, the previous
 * reading, and a fresh API reading. A failed API call never replaces a good
 * reading, but leaves it marked stale until a newer observation arrives. */
async function fetchClaudeQuotas(deps = {}) {
  const now = deps.now ? deps.now() : Date.now();
  const local = readLocalClaude(deps, now);
  const previous = deps.previous && deps.previous.ok ? deps.previous : null;
  let best = mergeClaudeReadings([previous, local], now);
  const needsTopUp = !!deps.force || !best || now - best.fetchedAt > API_TOPUP_AFTER_MS
    || best.windows.some((w) => w.kind !== 'other' && Date.parse(w.resetsAt) <= now);
  let apiError = null;
  if (deps.apiTopUp && deps.budget && needsTopUp) {
    const api = await topUpFromApi(deps, local.ok ? local.fetchedAt : 0);
    if (api.ok) best = mergeClaudeReadings([best, api], now);
    else apiError = api;
  }
  if (!best) return apiError || local;
  const failure = apiError && apiError.error.code !== 'QUEUED' ? apiError.error
    : deps.apiTopUp && best === previous && previous.lastError ? previous.lastError : null; // unresolved earlier failure
  const rest = { ...best };
  delete rest.lastError; // from an earlier failed attempt
  delete rest.topUpRetryAt;
  const retryAt = apiError && Number.isFinite(apiError.error.retryAt) ? apiError.error.retryAt : null;
  return { ...rest, stale: !!failure || now - best.fetchedAt > staleLimit(best),
    ...(failure ? { lastError: failure } : {}), ...(retryAt ? { topUpRetryAt: retryAt } : {}) };
}

module.exports = {
  fetchClaudeQuotas, fetchClaudeApi, normalizeClaudeUsage, normalizeClaudeApiUsage, readClaudeAuth,
  verifyClaudeAccount,
  LOCAL_STALE_MS, API_STALE_MS, API_TOPUP_AFTER_MS,
};
