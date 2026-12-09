'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { refreshClaudeToken, needsRefresh } = require('../src/main/claudeRefresh');

function profile(oauth) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-refresh-'));
  const file = path.join(dir, '.credentials.json');
  fs.writeFileSync(file, JSON.stringify({ other: 1, claudeAiOauth: { accessToken: 'old-a', refreshToken: 'old-r', scopes: ['x'], ...oauth } }));
  return { dir, file, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}
const ok = (body) => async () => ({ ok: true, status: 200, json: async () => body });

test('refresh: valid token is left alone', async () => {
  const p = profile({ expiresAt: Date.now() + 3600_000 });
  assert.equal(needsRefresh(p.dir), false);
  const r = await refreshClaudeToken(p.dir, { fetchImpl: async () => { throw new Error('no call'); } });
  assert.deepEqual(r, { ok: true, refreshed: false });
});

test('refresh: expired token is renewed and only token fields change', async () => {
  const p = profile({ expiresAt: Date.now() - 1000 });
  assert.equal(needsRefresh(p.dir), true);
  let sent;
  const r = await refreshClaudeToken(p.dir, { fetchImpl: async (url, init) => { sent = JSON.parse(init.body); return ok({ access_token: 'new-a', refresh_token: 'new-r', expires_in: 28800 })(); } });
  assert.deepEqual(r, { ok: true, refreshed: true });
  assert.equal(sent.refresh_token, 'old-r');
  const saved = p.read();
  assert.equal(saved.other, 1);
  assert.equal(saved.claudeAiOauth.accessToken, 'new-a');
  assert.equal(saved.claudeAiOauth.refreshToken, 'new-r');
  assert.deepEqual(saved.claudeAiOauth.scopes, ['x']);
  assert.ok(saved.claudeAiOauth.expiresAt > Date.now() + 7 * 3600_000);
});

test('refresh: rejected login reports NO_AUTH and leaves the file', async () => {
  const p = profile({ expiresAt: 1 });
  const before = fs.readFileSync(p.file, 'utf8');
  const r = await refreshClaudeToken(p.dir, { fetchImpl: async () => ({ ok: false, status: 400 }) });
  assert.equal(r.code, 'NO_AUTH');
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);
});

test('refresh: file changed by Claude Code mid-request is not overwritten', async () => {
  const p = profile({ expiresAt: 1 });
  const r = await refreshClaudeToken(p.dir, { fetchImpl: async () => {
    fs.writeFileSync(p.file, JSON.stringify({ claudeAiOauth: { accessToken: 'cc-a', refreshToken: 'cc-r', expiresAt: Date.now() + 1e7 } }));
    return ok({ access_token: 'new-a', refresh_token: 'new-r', expires_in: 100 })();
  } });
  assert.deepEqual(r, { ok: true, refreshed: false });
  assert.equal(p.read().claudeAiOauth.accessToken, 'cc-a');
});
