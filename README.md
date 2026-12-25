<div align="center">

<img src="icon.png" alt="Claude Usage Bar" width="96" height="96">

# Claude Usage Bar

**Your Claude Code rate-limit usage, always visible in the VS Code status bar.**

Live session + weekly progress · color alerts at 70% / 90% · reset countdowns · never sends Claude a message.

[![Open VSX Version](https://img.shields.io/open-vsx/v/HarshAgarwal1012/claude-usage-bar?label=Open%20VSX&color=A60EE5)](https://open-vsx.org/extension/HarshAgarwal1012/claude-usage-bar)
[![VS Code Marketplace Version](https://img.shields.io/visual-studio-marketplace/v/HarshAgarwal1012.claude-usage-bar?label=marketplace&color=007ACC)](https://marketplace.visualstudio.com/items?itemName=HarshAgarwal1012.claude-usage-bar)
[![Installs](https://img.shields.io/visual-studio-marketplace/i/HarshAgarwal1012.claude-usage-bar)](https://marketplace.visualstudio.com/items?itemName=HarshAgarwal1012.claude-usage-bar)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

</div>

---

## Why

If you're on a Claude Code subscription, you're rate-limited on a **weekly cap** and, on most plans, a **5-hour session window**. Claude's own panel surfaces this — but only when you open it. The moment you're heads-down coding in VS Code, you have no idea whether you're at 20% of your session or 95% and about to get cut off mid-refactor.

**Claude Usage Bar** puts your usage in the VS Code status bar so you can glance at it like any other dev metric. It checks your usage about every 5 minutes and never sends Claude a message.

---

## Table of Contents

- [Features](#features)
- [Status Bar Display](#status-bar-display)
- [How It Works](#how-it-works)
- [Install](#install)
- [Requirements](#requirements)
- [Settings](#settings)
- [Commands](#commands)
- [Known Limitations](#known-limitations)
- [Release Notes](#release-notes)
- [Contributing](#contributing)
- [License](#license)

---

## Features

- **Live usage bar** — `S: ●●●●●●●●○○ 82% · 1h 12m` in the status bar, always visible
- **Session (5h) and weekly (7d) limits** tracked separately, with per-limit hover breakdown
- **Display mode** — show session, weekly, or both via settings or a command
- **Shows the limit you have** — if your plan reports only a weekly or only a 5-hour limit, the bar shows that one, whatever the display mode
- **Color alerts** — status bar turns yellow at 70% and red at 90%, so you can't miss it
- **Progress bar per limit** — circle bar (`●●●○○`) on session, weekly, both, or neither
- **Active model + context size** — `Opus 5.5 · Ctx 80K` from your latest Claude session in this workspace
- **Reset countdown** — ticks every 30 seconds; shows `2d 6h` for long weekly windows
- **Regular checks** — asks Claude for your usage at startup, about every 5 minutes, and when you click the bar, and waits when Claude asks it to. It uses your Claude Code sign-in and never sends Claude a message
- **Keeps your last number** — if a check fails, the bar keeps the last reading and the hover text says how old it is and why
- **Persisted state** — last known usage survives VS Code restarts, so you never see a blank bar at startup
- **Click to refresh** — click the status bar to check now (while Claude is limiting checks, a click sends nothing)
- **Auto-reset on expiry** — usage resets to 0% the moment the session timer hits zero
- **Terminal fallback** — no script is included, but if you have your own `statusLine` script that writes rate-limit data to `~/.claude/usage-bar-data.json`, the extension reads that file too

---

## Status Bar Display

| Display | Meaning |
|---|---|
| `S: ●●●●●●●●○○ 82% · 1h 12m` | Session: 82% used, resets in 1h 12m |
| `S: 82% · 1h 12m` | Same thing, without the bar (`progressBar: "none"`) |
| `W: ●●●●○○○○○○ 40% · 2d 6h` | Weekly: 40% used, resets in 2d 6h |
| `S: 0%` | Nothing used in the current 5-hour window |
| `W: 0%` | Nothing used in the current weekly window |
| `Claude: no limits reported` | Claude reports no usage limits for your account |
| `$(warning) Claude: not signed in` | No Claude Code credentials on this machine and no earlier reading — sign in to Claude Code |
| `$(hubot) Opus 5.5 · Ctx 80K` | Model and context size of the latest Claude reply in this workspace |
| **Yellow background** | ≥ 70% used |
| **Red background** | ≥ 90% used |

**Hover** the status bar for a full breakdown of all limits (session, weekly, Sonnet-specific, extra usage).
**Click** to check now.

---

## How It Works

The extension asks Anthropic's `/api/oauth/usage` endpoint for your usage itself: at startup, about every 5 minutes, and when you click the bar. It signs in with Claude Code's OAuth token, read from the macOS Keychain or `~/.claude/.credentials.json`. If Claude says to slow down, it waits before asking again.

It also picks up Claude Code's own usage requests when it sees them. Both extensions can run in the same VS Code extension-host process, where Node's [`diagnostics_channel`](https://nodejs.org/api/diagnostics_channel.html) lets this one read the reply.

For terminal-based Claude sessions: if you have your own `statusLine` script that writes rate-limit data to `~/.claude/usage-bar-data.json`, the extension reads that file too. No script is included.

---

## Install

The newest version is on [Open VSX](https://open-vsx.org/extension/HarshAgarwal1012/claude-usage-bar) and [GitHub Releases](https://github.com/Harsh1210/claude-usage-bar/releases/latest). The VS Code Marketplace currently has an older version (0.3.5).

### Cursor, VSCodium and other Open VSX editors

Search for **Claude Usage Bar** in the Extensions panel (`Ctrl+Shift+X` / `Cmd+Shift+X`) and click **Install**.

### VS Code

VS Code doesn't install from Open VSX directly, so use the `.vsix` file:

1. Download it from [GitHub Releases](https://github.com/Harsh1210/claude-usage-bar/releases/latest) or [Open VSX](https://open-vsx.org/extension/HarshAgarwal1012/claude-usage-bar).
2. Run **Extensions: Install from VSIX…** from the Command Palette and pick the file, or:

```bash
code --install-extension claude-usage-bar-0.4.2.vsix
```

---

## Requirements

- **Claude Code** VS Code extension — [install from Anthropic](https://claude.ai/download) and sign in (OAuth, not API key)
- **macOS, Linux, Windows** — including Remote-SSH / WSL / containers (sign in to Claude Code on the remote host)

---

## Settings

All settings live under `claudeUsageBar.*` in VS Code settings:

| Setting | Type | Default | Description |
|---|---|---|---|
| `claudeUsageBar.displayMode` | `session` \| `weekly` \| `both` | `session` | Which rate limit(s) to show in the status bar. If your plan reports only one, that one is shown |
| `claudeUsageBar.progressBar` | `both` \| `session` \| `weekly` \| `none` | `both` | Which limits show a progress bar next to the percentage |
| `claudeUsageBar.showSessionInfo` | `boolean` | `true` | Show the active model and context size (`Opus 5.5 · Ctx 80K`) |
| `claudeUsageBar.showProgressBar` | `boolean` | `true` | _Deprecated_ — use `progressBar`; still honoured until `progressBar` is set |

---

## Commands

Access via Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`):

| Command | Description |
|---|---|
| `Claude Usage: Refresh Rate Limit` | Check usage now and redraw the status bar (sends nothing while Claude is limiting checks) |
| `Claude Usage: Switch Display Mode (Session / Weekly / Both)` | Cycle display mode without opening settings (persists to settings) |

---

## Known Limitations

- **Model / context** reflect the last Claude *reply* — after `/model` the item updates on the next reply. With several sessions open in one folder, the most recently active one is shown.
- **Claude AI login required** — API-key auth for Claude Code is not supported (the usage endpoint is OAuth-scoped)
- Usage is checked **about every 5 minutes**, not after every prompt you send. The extension makes its own checks, and also picks up Claude Code's own usage requests when it sees them. Click the status bar to check sooner; while Claude is limiting checks, the bar keeps the last number.

---

## Release Notes

### 0.4.2
- **Honest wording** — the extension makes its own usage checks, and the description and README now say so. It never sends Claude a message
- **A failed check keeps your last number** — the hover text shows how old it is and why the check failed. A click while Claude is limiting checks sends nothing
- **A reply without usage data no longer shows 0%** — your last number stays
- **Above 100%** — a reading above 100% no longer breaks the bar
- **Accounts with no limits** see `Claude: no limits reported`, and `weekly` mode shows the session limit when there is no weekly one
- **Bad terminal data is ignored** — expired, non-numeric or outdated values no longer reach the bar

After upgrading, the bar says `Waiting for Claude...` until the first successful check.

### 0.4.1
- **Weekly only on plans without a 5-hour limit** — when Claude reports no 5-hour window, the bar shows weekly usage instead of a meaningless `S: 0%`

### 0.4.0
- **Linux, Windows & remote hosts** — reads `~/.claude/.credentials.json` when there's no macOS Keychain ([#11](https://github.com/Harsh1210/claude-usage-bar/issues/11), [#15](https://github.com/Harsh1210/claude-usage-bar/issues/15))
- **Fix: 1% shown as 100%** — the API always reports 0–100 ([#13](https://github.com/Harsh1210/claude-usage-bar/issues/13)); also fixed 29% / 57% / 58% displaying one point low
- **No more "Usage OK"** — always shows the real percentage (`S: 0%` for an empty window), and says "not signed in" when there are no credentials ([#16](https://github.com/Harsh1210/claude-usage-bar/issues/16))
- **Per-limit progress bar** — new `progressBar` setting: `both` / `session` / `weekly` / `none` ([#9](https://github.com/Harsh1210/claude-usage-bar/issues/9))
- **Active model + context size** in the status bar, e.g. `Opus 5.5 · Ctx 80K` ([#10](https://github.com/Harsh1210/claude-usage-bar/issues/10), [#12](https://github.com/Harsh1210/claude-usage-bar/issues/12))
- **Fix: intercept crash** — reading Claude Code's usage response threw `Cannot read properties of undefined (reading 'req')` in the extension host

### 0.3.5
- Package hygiene — exclude `.agents/` and `.kiro/` from the published `.vsix`

### 0.3.4
- **Persist display mode** — switching display mode via the Command Palette now saves to settings, so it survives VS Code restarts

### 0.3.3
- **Days in weekly countdown** — reset timer shows `4d 6h` instead of `102h 38m`
- **Switch Display Mode command** — cycle session/weekly/both from `Cmd+Shift+P` without opening settings

### 0.3.2
- **Background poll** — fetches fresh data every 5 minutes with `Retry-After` backoff on 429s
- **Click to refresh** — clicking the status bar immediately fetches fresh data
- **Auto-reset expired limits** — usage resets to 0% when the session timer expires
- **Security fixes** — hardened keychain access, response handling, and backoff logic
- Handles both 0–1 and 0–100 utilization scales, and ISO / epoch `resets_at` timestamps

### 0.3.1
- **`diagnostics_channel` intercept** — passively reads Claude Code's own API responses, zero extra calls
- **Bootstrap fetch on activation** — fresh data immediately on reload
- **Format normalization** — handles both 0–1 and 0–100 utilization scales, ISO and epoch timestamps
- **Display mode setting** — choose session, weekly, or both
- Clears stale cache when bootstrap gets rate-limited

### 0.2.0
- Reverse-engineered from Claude Code CLI — matched the official implementation
- Fixed utilization / timestamp parsing
- Removed self-managed token refresh (Claude Code handles it)
- Added retry with exponential backoff for 5xx errors
- Stale state fallback and persisted state across reloads

### 0.1.0
- Initial release

---

## Contributing

```bash
git clone https://github.com/Harsh1210/claude-usage-bar
cd claude-usage-bar
npm install
npm run compile
```

**Development (watch mode):**
```bash
npm run watch
# Press F5 in VS Code to launch an Extension Development Host
```

**Package a `.vsix`:**
```bash
npx @vscode/vsce package
```

Issues and PRs welcome — see the [issue tracker](https://github.com/Harsh1210/claude-usage-bar/issues).

---

## License

MIT — see [LICENSE](LICENSE).

---

<div align="center">

**Keywords:** vscode extension · claude code · anthropic · rate limit · status bar · usage tracking · session limit · weekly limit · diagnostics_channel · typescript · ai developer tools

</div>
