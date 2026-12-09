'use strict';

/**
 * Google Antigravity (`agy`) adapter.
 *
 * Uses the installed, authenticated Antigravity CLI's metadata-only usage
 * command (`agy usage --json`):
 * - no model inference request is made (num_turns = 0, total_tokens = 0),
 * - Antigravity's credential files are never read or written by the tracker;
 *   the CLI manages its own authentication internally,
 * - we parse only the normalized quota groups and remaining fractions printed
 *   on stdout.
 *
 * Antigravity reports separate 5-hour and weekly quota pools per model group
 * (e.g. "Gemini Models" and "Claude and GPT models"). The primary group
 * (Gemini Models, or the first group present) populates the card's session and
 * weekly bars; additional model groups are kept as structured 'other' windows
 * (`antigravity:group:<id>`) so they survive caching, render as a compact
 * summary line on the card, and appear in tooltips and the copied agent summary.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { clampPercent, okSnapshot, errorSnapshot } = require('./model');

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_STDOUT_BYTES = 512 * 1024;
const USAGE_ARGS = ['usage', '--json'];
const ANTIGRAVITY_NOTE = 'From Antigravity CLI (agy)';

/** ISO timestamp validator; returns normalized ISO string or null. */
function parseResetIso(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

/** Convert remaining fraction [0..1] to used percentage [0..100] at 0.1% precision. */
function remainingFractionToUsedPercent(remaining) {
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return null;
  const clamped = Math.max(0, Math.min(1, remaining));
  return clampPercent(Math.round((1 - clamped) * 1000) / 10);
}

/** Short human-friendly name for an Antigravity model group. */
function shortGroupName(name) {
  if (typeof name !== 'string' || !name.trim()) return null;
  const trimmed = name.trim();
  if (/^gemini\b/i.test(trimmed)) return 'Gemini';
  if (/claude/i.test(trimmed) && /gpt/i.test(trimmed)) return 'Claude/GPT';
  return trimmed.replace(/\s+models$/i, '').slice(0, 24) || null;
}

/** Classify a bucket into semantic kind, short label, and period length. */
function classifyBucket(bucket) {
  const win = typeof bucket.window === 'string' ? bucket.window.trim().toLowerCase() : '';
  const id = typeof bucket.id === 'string' ? bucket.id.trim().toLowerCase() : '';
  const name = typeof bucket.name === 'string' ? bucket.name.trim().toLowerCase() : '';
  if (win === '5h' || win === '5hr' || win === 'session' || /(?:^|-)5h$/.test(id) || /five\s+hour|5[\s-]?h/i.test(name)) {
    return { kind: 'session', label: '5 hr', periodSeconds: 5 * 3600 };
  }
  if (win === 'weekly' || win === 'week' || win === '7d' || /(?:^|-)weekly$/.test(id) || /weekly|7[\s-]?day/i.test(name)) {
    return { kind: 'weekly', label: 'Week', periodSeconds: 7 * 24 * 3600 };
  }
  const fallback = typeof bucket.name === 'string' && bucket.name.trim()
    ? bucket.name.trim().replace(/\s+limit\s+remaining$/i, '').slice(0, 24)
    : (win || 'Usage');
  return { kind: 'other', label: fallback, periodSeconds: null };
}

/** Classify a CLI error string into a structured tracker error code. */
function classifyErrorCode(message) {
  if (/429|rate[ -]?limit|too many requests|quota exceeded/i.test(message)) return 'HTTP_429';
  if (/auth|log[ -]?in|sign[ -]?in|credential|unauthenticated|permission denied|not logged/i.test(message)) return 'NO_AUTH';
  return 'RPC';
}

/**
 * Normalize an `agy usage --json` payload into a provider snapshot.
 * Pure; exported for fixture tests.
 */
function normalizeAntigravityUsage(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return errorSnapshot('antigravity', 'INVALID', 'Antigravity returned an unrecognized payload');
  }

  if (typeof payload.status === 'string' && payload.status.toUpperCase() !== 'SUCCESS') {
    const detail = (typeof payload.error === 'string' && payload.error)
      || (payload.error && typeof payload.error.message === 'string' && payload.error.message)
      || (typeof payload.response === 'string' && payload.response.trim())
      || `Antigravity reported status ${payload.status}`;
    return errorSnapshot('antigravity', classifyErrorCode(detail), detail);
  }

  const data = payload.command && typeof payload.command === 'object' ? payload.command.data : null;
  const groups = data && Array.isArray(data.groups) ? data.groups.filter((g) => g && typeof g === 'object') : null;
  if (!groups) {
    return errorSnapshot('antigravity', 'INVALID', 'Antigravity payload missing usage groups');
  }

  // Pick the Gemini group as primary when present; otherwise the first group with buckets.
  const validGroups = groups.filter((g) => Array.isArray(g.buckets) && g.buckets.length > 0);
  const primaryGroup = validGroups.find((g) => /gemini/i.test(String(g.name || ''))
    || g.buckets.some((b) => b && typeof b.id === 'string' && /^gemini-/i.test(b.id)))
    || validGroups[0]
    || null;

  let session = null;
  let weekly = null;
  const extras = [];

  for (const group of validGroups) {
    const isPrimary = group === primaryGroup;
    const groupShort = shortGroupName(group.name) || 'Other';
    const groupSlug = groupShort.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'group';

    const groupExtras = [];
    for (const bucket of group.buckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      const usedPercent = remainingFractionToUsedPercent(bucket.remaining_fraction);
      if (usedPercent === null) continue;
      const meta = classifyBucket(bucket);
      const resetsAt = parseResetIso(bucket.reset_time);
      const rawId = typeof bucket.id === 'string' && bucket.id.trim()
        ? bucket.id.trim().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60)
        : `${groupSlug}-${meta.kind}`;

      if (isPrimary && meta.kind === 'session' && !session) {
        session = {
          id: `antigravity:${rawId}`,
          kind: 'session',
          label: meta.label,
          usedPercent,
          resetsAt,
          periodSeconds: meta.periodSeconds,
        };
      } else if (isPrimary && meta.kind === 'weekly' && !weekly) {
        weekly = {
          id: `antigravity:${rawId}`,
          kind: 'weekly',
          label: meta.label,
          usedPercent,
          resetsAt,
          periodSeconds: meta.periodSeconds,
        };
      } else {
        const order = meta.kind === 'session' ? 0 : meta.kind === 'weekly' ? 1 : 2;
        groupExtras.push({
          order,
          window: {
            id: `antigravity:group:${rawId}`,
            kind: 'other',
            label: `${groupShort} ${meta.label}`.trim().slice(0, 60),
            usedPercent,
            resetsAt,
            periodSeconds: meta.periodSeconds,
          },
        });
      }
    }
    groupExtras.sort((a, b) => a.order - b.order);
    for (const item of groupExtras) extras.push(item.window);
  }

  const windows = [session, weekly].filter(Boolean).concat(extras);
  if (!windows.length) {
    return errorSnapshot('antigravity', 'NO_DATA', 'Antigravity returned no quota windows');
  }

  const plan = primaryGroup ? shortGroupName(primaryGroup.name) : null;
  return {
    ...okSnapshot('antigravity', { plan, windows, notes: [ANTIGRAVITY_NOTE], fetchedAt: now }),
    source: 'agy-cli',
  };
}

/** Parse JSON from `agy usage --json` stdout, tolerating leading log lines. */
function parseAgyJsonOutput(stdout) {
  if (typeof stdout !== 'string') return null;
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall back to the last complete JSON object line if diagnostic logs preceded it.
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (line.startsWith('{') && line.endsWith('}')) {
        try { return JSON.parse(line); } catch { /* keep scanning */ }
      }
    }
    return null;
  }
}

/** Check the standard Windows per-user install location for `agy.exe`. */
function findInstalledAgyExe(env = process.env, deps = {}) {
  const access = deps.accessSync || fs.accessSync;
  const localAppData = deps.localAppData !== undefined
    ? deps.localAppData
    : (env.LOCALAPPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Local') : ''));
  if (!localAppData) return null;
  const candidate = path.join(localAppData, 'agy', 'bin', 'agy.exe');
  try {
    access(candidate);
    return candidate;
  } catch {
    return null;
  }
}

/** Resolve the `agy` command on Windows (PATH lookup, .exe/.cmd/.bat). */
function resolveAntigravityCommand(env = process.env, deps = {}) {
  const access = deps.accessSync || fs.accessSync;
  const pathVar = env.PATH || '';
  const exts = env.PATHEXT ? env.PATHEXT.split(';') : ['.EXE', '.CMD', '.BAT'];
  for (const dir of pathVar.split(';')) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, `agy${ext.toLowerCase()}`);
      try {
        access(full);
        return full;
      } catch { /* keep scanning */ }
    }
  }
  return null;
}

/**
 * Resolve `agy` to a spawnable target:
 * - native `.exe` on PATH or standard install dir -> spawn directly
 * - `.cmd`/`.bat` launcher shim -> cmd.exe /c wrap (constant args)
 */
function resolveAntigravityTarget(env = process.env, deps = {}) {
  const cmd = deps.command !== undefined
    ? deps.command
    : (resolveAntigravityCommand(env, deps) || findInstalledAgyExe(env, deps));
  if (!cmd) return null;
  const lower = cmd.toLowerCase();
  if (lower.endsWith('.exe')) return { exe: cmd, args: [] };
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return { exe: 'cmd.exe', args: ['/d', '/s', '/c', `"${cmd}" ${USAGE_ARGS.join(' ')}`], usageInArgs: true };
  }
  return null;
}

/**
 * Transport: spawn `agy usage --json`, collect stdout, and normalize.
 * `deps` is injectable for tests: { spawnImpl, target, resolveTarget, env, signal, now }.
 */
async function fetchAntigravityQuotas(deps = {}) {
  const { spawnImpl = spawn, signal } = deps;
  if (signal && signal.aborted) return errorSnapshot('antigravity', 'ABORTED', 'Antigravity poll aborted');
  const env = deps.env || process.env;
  const resolved = deps.target !== undefined
    ? deps.target
    : (typeof deps.resolveTarget === 'function' ? deps.resolveTarget() : resolveAntigravityTarget(env, deps));
  if (!resolved) {
    return errorSnapshot('antigravity', 'NO_CLI', 'Antigravity CLI (agy) not found (install agy and sign in)');
  }

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(resolved.exe, [...resolved.args, ...(resolved.usageInArgs ? [] : USAGE_ARGS)], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env,
      });
    } catch (cause) {
      resolve(errorSnapshot('antigravity', 'NO_CLI', `Could not start Antigravity CLI: ${cause.message}`));
      return;
    }

    let settled = false;
    let stdout = '';
    let stdoutOverflow = false;
    let stderrTail = '';
    let timer = null;

    const finish = (snap) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
      child.stdout.removeListener('data', onStdout);
      child.stderr.removeListener('data', onStderr);
      child.removeListener('close', onClose);
      child.removeListener('error', onError);
      if (child.exitCode !== null && child.exitCode !== undefined) { resolve(snap); return; }
      let killTimer = null;
      const terminated = () => {
        clearTimeout(killTimer);
        child.removeListener('exit', terminated);
        child.removeListener('close', terminated);
        resolve(snap);
      };
      child.once('exit', terminated);
      child.once('close', terminated);
      killTimer = setTimeout(() => {
        snap.retrySafe = false;
        terminated();
      }, 200);
      try { child.kill(); } catch { /* bounded cleanup wait below */ }
    };

    const fail = (code, message) => finish(errorSnapshot('antigravity', code, message));
    const abort = () => fail('ABORTED', 'Antigravity poll aborted');

    timer = setTimeout(() => fail('TIMEOUT', 'Antigravity CLI timed out'), deps.timeoutMs || REQUEST_TIMEOUT_MS);

    const onError = (cause) => {
      fail('NO_CLI', cause.code === 'ENOENT' ? 'Antigravity CLI (agy) not found' : `Could not start Antigravity CLI: ${cause.message}`);
    };
    child.on('error', onError);

    const onStdout = (chunk) => {
      if (stdoutOverflow) return;
      stdout += chunk.toString('utf8');
      if (Buffer.byteLength(stdout, 'utf8') > MAX_STDOUT_BYTES) {
        stdoutOverflow = true;
        fail('INVALID', 'Antigravity CLI returned an unexpectedly large response');
      }
    };
    child.stdout.on('data', onStdout);

    const onStderr = (chunk) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-300);
    };
    child.stderr.on('data', onStderr);

    const onClose = (code) => {
      if (settled) return;
      const parsed = parseAgyJsonOutput(stdout);
      if (parsed) {
        const now = typeof deps.now === 'function' ? deps.now() : Date.now();
        finish(normalizeAntigravityUsage(parsed, now));
        return;
      }
      if (code !== 0) {
        const detail = stderrTail.trim().split(/\r?\n/).pop() || `Antigravity CLI exited with code ${code}`;
        const errCode = classifyErrorCode(detail);
        fail(errCode === 'RPC' ? 'EXIT' : errCode, detail);
        return;
      }
      fail('INVALID', 'Antigravity CLI returned malformed JSON');
    };
    child.on('close', onClose);

    if (signal) {
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    }
  });
}

module.exports = {
  fetchAntigravityQuotas,
  normalizeAntigravityUsage,
  parseAgyJsonOutput,
  resolveAntigravityTarget,
  resolveAntigravityCommand,
  findInstalledAgyExe,
  remainingFractionToUsedPercent,
  shortGroupName,
  classifyBucket,
  ANTIGRAVITY_NOTE,
};
