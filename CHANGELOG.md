# Changelog

All notable changes to AI Usage Tracker are documented here.

## v1.7.0

- **Antigravity (`agy`) provider**: monitors 5-hour and weekly subscription quotas via `agy usage --json` (metadata-only, zero inference, no credential files touched), showing Gemini Models bars plus a compact secondary summary line, tooltip, and agent-summary entries for additional model groups (such as Claude & GPT).
- **Muse provider**: monitors 5-hour and weekly subscription quotas via `muse serve` (`usage/read`), with manual Refresh and opt-in activity-gated hourly auto-refresh.
- **Deprecated Gemini (AI Studio)**: retired the key-only Gemini health check in favor of Antigravity's real subscription quota tracking; existing users with a stored legacy Gemini key retain a one-click **Remove** option in Settings > Keys.
- **Tabbed Settings & Claude diagnostics**: redesigned Settings into five focused tabs (General, Providers, Claude, Alerts, Keys), added per-account Claude identity verification, optional confirmed OAuth login renewal (`Renew login`), and inline reading ages on every card.
- **UI & tray polish**:
  - Color-coded tray gauge (blue, amber at 70%, red at 90%) that preserves fill across menu rebuilds and includes Antigravity secondary groups.
  - Subtle vertical time-pace markers on rolling progress bars with projected burn-rate tooltips.
  - Instant poll when enabling a provider in Settings, custom error tooltips, fixed `Credits` row labels, and keyboard shortcuts (`F5`/`Ctrl+R`, `Ctrl+,`, `Ctrl+Shift+C`).
- **Lower idle CPU & memory**: disabled unnecessary GPU acceleration for the flat panel, paused renderer ticks and snapshot broadcasts while hidden in the tray, cached `Intl.DateTimeFormat` formatters, and avoided redundant tray icon PNG / native menu rebuilds.

## v1.6.1

- Restored Claude per-model weekly limits in reading hover details and the copied agent summary (API top-up only).
- Added explicit test-file runner for Node 22 compatibility in CI.
- Displayed Claude reading source and age inline with each card header.

## v1.6.0

- Multi-account Claude Code monitoring: simultaneous local status-line capture across all configured Claude profiles.
- Optional, per-account rate-budgeted Claude API top-up with path-bound user approval, monotonic cooldown persistence, and per-window commit-time reconciliation.

## v1.5.x

- Portable Windows x64 packaging (`npm run package` / `package:release`) with SHA-256 checksums and GitHub Actions workflow.
- Explicit reading freshness indicators (**Current**, **Cached**, **Waiting**) and safe Claude capture restoration (`Undo capture`).

## v1.4.0

- Toast notifications for spike alerts, spinning refresh button, stale-age header indicator, dropdown copy action, empty-state hint, row hover breakdowns, and automatic refresh on system resume / screen unlock.

## v1.3.x

- Added OpenRouter and Grok API-key providers, zoom-to-fit scaling (`0.5x`–`1.8x`), and one-click copy-for-agents usage summary.

## v1.0.0 – v1.2.x

- Initial compact Windows tray monitor for Codex, Claude Code, and Z.ai with Windows Credential Manager storage, redaction logger, history/spike detection, and Z.ai Beijing peak/off-peak indicators.
