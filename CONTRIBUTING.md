# Contributing to AI Usage Tracker

Contributions — especially provider schema fixes, new provider adapters, and Windows UX improvements — are very welcome.

## Development setup

Requires **Node.js 20+** on Windows.

```powershell
npm ci
npm test          # runs all unit/integration tests plus ESLint
npm run lint      # ESLint alone
npm start         # launches the Electron app against local settings
```

### Safe local testing (Demo mode)

Use demo mode to test UI changes without touching real accounts, CLIs, or Credential Manager:

```powershell
$env:AITRACKER_DEMO = '1'
npm start
# Regenerate demo screenshots:
npm run screenshot
Remove-Item Env:AITRACKER_DEMO
```

## Architecture overview

- `src/main/providers/*.js` — isolated provider adapters returning normalized snapshots (`model.js`). Each adapter exports a pure `normalize*` function for fixture tests and an injectable transport (`fetchImpl` or `spawnImpl`).
- `src/main/providers/index.js` — provider registry, timeout/abort handling, retry policy, and 429 cooldowns.
- `src/main/main.js` — Electron lifecycle, tray, IPC handlers, scheduling, and Claude profile coordination.
- `src/main/snapshotView.js` — pure shaping from raw merged snapshots to renderer view state.
- `src/main/settings.js`, `readingCache.js`, `history.js` — atomic JSON persistence with strict schema allowlists (no secrets).
- `src/renderer/` — sandboxed UI (`index.html`, `styles.css`, `renderer.js`, `summary.js`, `scale.js`).

## Adding or updating a provider

1. Create `src/main/providers/<id>.js` with:
   - A pure normalizer returning `okSnapshot` / `errorSnapshot` from `model.js` (never guess missing percentages; clamp to `[0, 100]`).
   - An injectable transport (`fetchImpl` or `spawnImpl`) that honors `AbortSignal`, enforces a timeout, and never logs credentials or raw secrets.
2. Register the provider in `src/main/providers/index.js`, `src/main/settings.js` (default `false` for optional providers), `src/main/snapshotView.js`, `src/renderer/index.html`, and `src/renderer/renderer.js`.
3. Add a synthetic fixture in `test/fixtures/` and unit tests in `test/<id>.test.js` (tests must never require live accounts or network access).
4. Update `README.md` with setup instructions and exactly what endpoint/command is read.
5. Verify `npm test` and `npm run lint` both pass cleanly.

## Design principles

- **Metadata-only by default**: avoid inference calls that consume user quota unless explicitly documented and user-initiated/opt-in.
- **Honest states**: show `Current`, `Cached`, or `Waiting` accurately; never fabricate missing quota numbers or reset times.
- **No secrets on disk or in logs**: keys belong in Windows Credential Manager and require explicit confirmation dialogs.

## Future improvement ideas

- **Per-card refresh button**: hover-only refresh control on each card to re-check a single provider without waking Muse or polling unrelated accounts.
- **Quota threshold notifications**: optional Windows toast notifications when a window crosses a configurable threshold (e.g., 85%/95%) or a spike alert fires while the panel is hidden to tray.
- **Custom card ordering & pinning**: allow reordering or pinning cards in Settings > Providers.
- **Modularize `src/main/main.js`**: extract IPC handlers, tray management, and Claude coordination into focused modules alongside updating `test/main-integration.test.js`.
