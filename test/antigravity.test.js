'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const {
  normalizeAntigravityUsage,
  fetchAntigravityQuotas,
  parseAgyJsonOutput,
  resolveAntigravityTarget,
  remainingFractionToUsedPercent,
  shortGroupName,
} = require('../src/main/providers/antigravity');
const { findWindow } = require('../src/main/providers/model');

const FIX = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

test('antigravity: normalizes Gemini primary windows and Claude/GPT secondary group', () => {
  const now = 1_797_000_000_000;
  const snap = normalizeAntigravityUsage(FIX('antigravity-usage.json'), now);
  assert.equal(snap.ok, true);
  assert.equal(snap.providerId, 'antigravity');
  assert.equal(snap.plan, 'Gemini');
  assert.equal(snap.source, 'agy-cli');
  assert.equal(snap.fetchedAt, now);

  const session = findWindow(snap, 'session');
  const weekly = findWindow(snap, 'weekly');
  assert.ok(session, 'session window present');
  assert.ok(weekly, 'weekly window present');
  assert.equal(session.usedPercent, 2.8);
  assert.equal(session.label, '5 hr');
  assert.equal(session.periodSeconds, 5 * 3600);
  assert.equal(session.resetsAt, '2026-12-09T18:56:44.000Z');
  assert.equal(weekly.usedPercent, 0.7);
  assert.equal(weekly.label, 'Week');
  assert.equal(weekly.periodSeconds, 7 * 24 * 3600);
  assert.equal(weekly.resetsAt, '2026-12-16T13:56:44.000Z');

  const extras = snap.windows.filter((w) => w.kind === 'other');
  assert.equal(extras.length, 2);
  assert.equal(extras[0].id, 'antigravity:group:3p-5h');
  assert.equal(extras[1].id, 'antigravity:group:3p-weekly');
  const thirdPartySession = extras[0];
  const thirdPartyWeekly = extras[1];
  assert.equal(thirdPartyWeekly.label, 'Claude/GPT Week');
  assert.equal(thirdPartyWeekly.usedPercent, 16);
  assert.equal(thirdPartyWeekly.resetsAt, '2026-12-15T10:00:00.000Z');
  assert.equal(thirdPartySession.label, 'Claude/GPT 5 hr');
  assert.equal(thirdPartySession.usedPercent, 0);
  assert.equal(thirdPartySession.resetsAt, null);
});

test('antigravity: clamps out-of-range remaining fractions and ignores malformed buckets', () => {
  assert.equal(remainingFractionToUsedPercent(1), 0);
  assert.equal(remainingFractionToUsedPercent(0), 100);
  assert.equal(remainingFractionToUsedPercent(-0.2), 100);
  assert.equal(remainingFractionToUsedPercent(1.5), 0);
  assert.equal(remainingFractionToUsedPercent('bad'), null);

  const snap = normalizeAntigravityUsage({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', window: '5h', remaining_fraction: -0.5 },
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 'nan' },
          ],
        }],
      },
    },
  });
  assert.equal(snap.ok, true);
  assert.equal(snap.windows.length, 1);
  assert.equal(snap.windows[0].usedPercent, 100);
});

test('antigravity: non-success status and empty groups map to structured errors', () => {
  const unauth = normalizeAntigravityUsage({ status: 'ERROR', error: 'User not signed in; login required' });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.error.code, 'NO_AUTH');

  const rateLimited = normalizeAntigravityUsage({ status: 'ERROR', error: 'HTTP 429 rate limit exceeded' });
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.error.code, 'HTTP_429');

  const empty = normalizeAntigravityUsage({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } });
  assert.equal(empty.ok, false);
  assert.equal(empty.error.code, 'NO_DATA');

  const invalid = normalizeAntigravityUsage({ status: 'SUCCESS' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'INVALID');
});

test('antigravity: parseAgyJsonOutput handles pure JSON and leading log lines', () => {
  const fixture = FIX('antigravity-usage.json');
  assert.deepEqual(parseAgyJsonOutput(JSON.stringify(fixture)), fixture);
  const noisy = `I1209 14:00:00 server.go] Starting\n${JSON.stringify(fixture)}\n`;
  assert.deepEqual(parseAgyJsonOutput(noisy), fixture);
  assert.equal(parseAgyJsonOutput('not json'), null);
});

test('antigravity: shortGroupName formats known and custom groups', () => {
  assert.equal(shortGroupName('Gemini Models'), 'Gemini');
  assert.equal(shortGroupName('Claude and GPT models'), 'Claude/GPT');
  assert.equal(shortGroupName('Experimental Models'), 'Experimental');
  assert.equal(shortGroupName(''), null);
});

function fakeAgySpawn({ stdout = '', stderr = '', exitCode = 0, spawnError = null, seen = null } = {}) {
  return (exe, args) => {
    if (seen) seen.push({ exe, args });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => { child.exitCode = 1; child.emit('exit', 1); child.emit('close', 1); };
    setImmediate(() => {
      if (spawnError) {
        child.emit('error', spawnError);
        return;
      }
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      child.stdout.end();
      child.stderr.end();
      child.exitCode = exitCode;
      child.emit('close', exitCode);
    });
    return child;
  };
}

test('antigravity: fetch runs agy usage --json and normalizes output', async () => {
  const seen = [];
  const snap = await fetchAntigravityQuotas({
    spawnImpl: fakeAgySpawn({ stdout: JSON.stringify(FIX('antigravity-usage.json')), seen }),
    target: { exe: 'C:\\agy\\bin\\agy.exe', args: [] },
  });
  assert.equal(snap.ok, true);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { exe: 'C:\\agy\\bin\\agy.exe', args: ['usage', '--json'] });
  assert.equal(findWindow(snap, 'session').usedPercent, 2.8);
  assert.equal(findWindow(snap, 'weekly').usedPercent, 0.7);
});

test('antigravity: fetch reports NO_CLI, NO_AUTH, and EXIT cleanly', async () => {
  const missing = await fetchAntigravityQuotas({ target: null });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'NO_CLI');

  const noAuth = await fetchAntigravityQuotas({
    spawnImpl: fakeAgySpawn({ stderr: 'Error: authentication required, please sign in\n', exitCode: 1 }),
    target: { exe: 'agy.exe', args: [] },
  });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.error.code, 'NO_AUTH');

  const crashed = await fetchAntigravityQuotas({
    spawnImpl: fakeAgySpawn({ stderr: 'unexpected crash\n', exitCode: 2 }),
    target: { exe: 'agy.exe', args: [] },
  });
  assert.equal(crashed.ok, false);
  assert.equal(crashed.error.code, 'EXIT');
});

test('antigravity: resolveAntigravityTarget checks PATH, falls back to LOCALAPPDATA, and wraps shims', () => {
  assert.deepEqual(
    resolveAntigravityTarget({}, { command: 'C:\\tools\\agy.exe' }),
    { exe: 'C:\\tools\\agy.exe', args: [] },
  );
  const shim = resolveAntigravityTarget({}, { command: 'C:\\tools\\agy.cmd' });
  assert.equal(shim.exe, 'cmd.exe');
  assert.equal(shim.usageInArgs, true);
  assert.deepEqual(shim.args, ['/d', '/s', '/c', '"C:\\tools\\agy.cmd" usage --json']);

  const localFallback = resolveAntigravityTarget(
    { PATH: '', LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
    {
      accessSync: (p) => {
        if (p !== path.join('C:\\Users\\demo\\AppData\\Local', 'agy', 'bin', 'agy.exe')) {
          throw new Error('ENOENT');
        }
      },
    },
  );
  assert.deepEqual(localFallback, {
    exe: path.join('C:\\Users\\demo\\AppData\\Local', 'agy', 'bin', 'agy.exe'),
    args: [],
  });

  assert.equal(resolveAntigravityTarget({ PATH: '' }, { localAppData: '' }), null);
});
