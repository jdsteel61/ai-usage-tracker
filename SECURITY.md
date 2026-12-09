# Security Policy

## Trust & Data Handling Model

AI Usage Tracker is designed to be a quiet, local-only desktop monitor:

- **No telemetry or backend**: the app runs no analytics, no update checker, and no local network listener. Network calls go strictly to the enabled providers you configure.
- **Sandboxed renderer**: Electron `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and a strict Content Security Policy (`default-src 'none'`).
- **API keys stay out of files and logs**: Z.ai, Grok, and OpenRouter keys are stored only in Windows Credential Manager via a stdin-based PowerShell bridge (`src/main/credmgr.ps1`). Storing, testing, and removing keys each require an explicit confirmation dialog. `settings.json` refuses secret-shaped keys defensively.
- **CLI providers manage their own auth**: Codex (`codex app-server`), Antigravity (`agy usage --json`), and Muse (`muse serve`) authenticate internally; the tracker never reads or writes their credential files.
- **Claude Code capture & opt-in API features**:
  - Local capture wraps `statusLine` only after explicit confirmation, backs up the original field, and persists only normalized percentages and reset timestamps (never transcripts or raw payloads).
  - **API top-up** (off by default) reads `<Claude config dir>/.credentials.json` read-only (refusing symlinks/reparse points and binding approval to the canonical path).
  - **Renew login** (off by default, requires a separate confirmation) rotates expired OAuth tokens atomically and aborts if Claude Code updated the file first.
- **Mandatory log redaction**: `%APPDATA%\ai-usage-tracker\logs\main.log` redacts bearer/basic tokens, API keys, credential fields, long opaque blobs, and user profile paths before writing.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (especially anything involving credential exposure, command injection, or path traversal).

Instead, report it privately via **GitHub Security Advisories** on this repository (`Security` → `Report a vulnerability`), including:
- A clear description of the issue and affected files
- Minimal reproduction steps
- Any suggested mitigation if you have one

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
