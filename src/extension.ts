import * as vscode from "vscode";
import * as http from "http";
import * as https from "https";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as diagnostics_channel from "diagnostics_channel";
import { execFileSync } from "child_process";

/**
 * Claude Usage Bar v0.4.2
 *
 * How it works:
 * Asks /api/oauth/usage for the usage limits at startup, about every 5 minutes
 * and on click, with Claude Code's OAuth token. No messages are sent to Claude.
 *
 * Also uses Node.js diagnostics_channel to read the reply when Claude Code
 * calls the same endpoint in this extension-host process.
 *
 * Also watches ~/.claude/usage-bar-data.json for statusLine data from
 * terminal Claude sessions.
 */

interface RateLimitInfo {
  fiveHour?: { utilization: number; resetsAt?: number };
  sevenDay?: { utilization: number; resetsAt?: number };
  sevenDaySonnet?: { utilization: number; resetsAt?: number };
  extraUsage?: {
    isEnabled: boolean;
    monthlyLimit?: number;
    usedCredits?: number;
    utilization?: number;
  };
}

const DATA_FILE = path.join(os.homedir(), ".claude", "usage-bar-data.json");

let rateLimitBarItem: vscode.StatusBarItem;
let fileWatcher: fs.FSWatcher | undefined;
let displayRefreshInterval: ReturnType<typeof setInterval> | undefined;
let pollInterval: ReturnType<typeof setTimeout> | undefined;
let cachedRateLimit: RateLimitInfo = {};
// Epoch ms of the reading in cachedRateLimit; undefined means there is none yet.
let lastUpdated: number | undefined;
// Why the last check failed; a function when the wording changes as time passes.
let lastFailure: string | (() => string) | undefined;
let extensionContext: vscode.ExtensionContext;
let activeDisplayMode: string = "session";
let outputChannel: vscode.OutputChannel;
// Track requests to /api/oauth/usage so we can tap their responses
const pendingUsageRequests = new WeakSet<http.ClientRequest>();

// Stored references required for diagnostics_channel.unsubscribe to work.
// unsubscribe() matches by function identity — passing a new lambda is a no-op
// and leaves stale handlers accumulating across extension reloads.
let dcRequestHandler: ((msg: unknown) => void) | undefined;
let dcResponseHandler: ((msg: unknown) => void) | undefined;

export function activate(context: vscode.ExtensionContext) {
  extensionContext = context;
  outputChannel = vscode.window.createOutputChannel("Claude Usage Bar");
  context.subscriptions.push(outputChannel);

  log("Extension activating (v0.4.2 — diagnostics_channel intercept)");

  // Initialize display mode from config (in-memory only after this point)
  activeDisplayMode = vscode.workspace
    .getConfiguration("claudeUsageBar")
    .get<string>("displayMode", "session");

  // Restore the last reading; drop the finished text that older versions saved
  const saved = context.globalState.get<{ rateLimit: RateLimitInfo; at: number }>("lastReading");
  cachedRateLimit = saved?.rateLimit ?? {};
  lastUpdated = saved?.at;
  context.globalState.update("lastGoodText", undefined);
  context.globalState.update("lastGoodTooltip", undefined);

  rateLimitBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    52
  );
  rateLimitBarItem.command = "claudeUsageBar.refreshRateLimit";
  context.subscriptions.push(rateLimitBarItem);

  // Show the waiting message, then the saved reading over it if there is one
  rateLimitBarItem.text = "$(pulse) Waiting for Claude...";
  rateLimitBarItem.tooltip =
    "Claude Usage Bar\n──────────────────────\nChecking your usage…";
  resetExpiredLimits();
  updateDisplay();
  rateLimitBarItem.show();

  sessionInfoItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    51
  );
  context.subscriptions.push(sessionInfoItem);
  updateSessionInfo();

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeUsageBar.refresh", () => fetchUsage()),
    vscode.commands.registerCommand("claudeUsageBar.showDetails", () => fetchUsage()),
    vscode.commands.registerCommand("claudeUsageBar.refreshRateLimit", () => fetchUsage()),
    vscode.commands.registerCommand("claudeUsageBar.switchDisplayMode", () => {
      activeDisplayMode = activeDisplayMode === "session" ? "weekly" : activeDisplayMode === "weekly" ? "both" : "session";
      vscode.workspace.getConfiguration("claudeUsageBar").update("displayMode", activeDisplayMode, vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage(`Claude Usage Bar: showing ${activeDisplayMode}`, 3000);
      updateDisplay();
    })
  );

  // 1. Check usage now
  fetchUsage();

  // 2. Also read Claude Code's own usage replies, when this process sees them
  installDiagnosticsIntercept();

  // 3. Check again about every 5 minutes
  startBackgroundPoll();

  // 4. Watch statusLine data file (for terminal Claude sessions)
  startFileWatcher();

  // 5. Refresh countdown timers every 30s and reset expired limits to 0
  displayRefreshInterval = setInterval(() => {
    resetExpiredLimits();
    updateDisplay();
    updateSessionInfo();
  }, 30_000);

  context.subscriptions.push({
    dispose: () => {
      uninstallDiagnosticsIntercept();
      if (fileWatcher) {
        fileWatcher.close();
        fileWatcher = undefined;
      }
      sessionWatcher?.close();
      sessionWatcher = undefined;
      if (displayRefreshInterval) clearInterval(displayRefreshInterval);
      if (pollInterval) clearTimeout(pollInterval);
    },
  });

  log("Ready — listening for Claude Code usage API responses via diagnostics_channel");
}

function log(msg: string) {
  const ts = new Date().toISOString().slice(11, 19);
  outputChannel.appendLine(`[${ts}] ${msg}`);
}

// ── Usage Check (startup, clicks and the background poll) ────────

const KEYCHAIN_SERVICE = "Claude Code-credentials";
const ANTHROPIC_BETA = "oauth-2025-04-20";

function readOAuthToken(): string | undefined {
  if (process.platform === "darwin") {
    try {
      const username =
        process.env.USER || os.userInfo().username || "claude-user";
      // execFileSync bypasses the shell entirely — no interpolation of $() or backticks.
      // Using execSync with a template string would allow command injection if USER
      // contains shell metacharacters (e.g. set via a malicious .envrc).
      const raw = execFileSync(
        "security",
        ["find-generic-password", "-a", username, "-w", "-s", KEYCHAIN_SERVICE],
        { encoding: "utf-8", timeout: 5000 }
      ).trim();
      const token = JSON.parse(raw)?.claudeAiOauth?.accessToken;
      if (token) return token;
    } catch {
      // fall through to the credentials file
    }
  }
  // Linux/Windows (and remote hosts): Claude Code stores the same JSON in a file (#11)
  try {
    const credsPath = path.join(os.homedir(), ".claude", ".credentials.json");
    return JSON.parse(fs.readFileSync(credsPath, "utf-8"))?.claudeAiOauth?.accessToken;
  } catch {
    return undefined;
  }
}

let backoffUntil = 0; // epoch ms; not saved, so the first check after startup always runs

function rateLimitedReason(): string {
  const left = (backoffUntil - Date.now()) / 1000;
  return `Claude is limiting usage checks. Trying again ${left < 60 ? "soon" : `in ${formatDuration(left)}`}.`;
}

function fetchUsage(): void {
  if (Date.now() < backoffUntil) {
    log("Usage check: waiting out a rate limit, not sending");
    recordFailure(rateLimitedReason); // a newer reading may have cleared it
    return;
  }

  const token = readOAuthToken();
  if (!token) {
    log("Usage check: no Claude Code credentials found (keychain or ~/.claude/.credentials.json), skipping");
    if (lastUpdated !== undefined) {
      recordFailure("Not signed in to Claude Code on this machine.");
    } else {
      // Say so instead of a misleading "Usage OK" (#15).
      lastFailure = undefined;
      rateLimitBarItem.text = "$(warning) Claude: not signed in";
      rateLimitBarItem.tooltip =
        "Claude Usage Bar\n──────────────────────\nNo Claude Code credentials found on this machine.\nSign in to Claude Code here, then click to refresh.";
    }
    return;
  }

  log("Usage check: fetching usage data...");

  const options: https.RequestOptions = {
    hostname: "api.anthropic.com",
    path: "/api/oauth/usage",
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "anthropic-beta": ANTHROPIC_BETA,
    },
    timeout: 5000,
  };

  // A request can fail in several ways at once (timeout + cut-off reply): record one
  let failed = false;
  const unreachable = (why: string) => {
    if (failed) return;
    failed = true;
    log(`Usage check: network error (${why})`);
    recordFailure("Couldn't reach Claude.");
  };

  const req = https.request(options, (res) => {
    // A reply cut off mid-body never emits "end", only "close" with complete=false
    res.on("close", () => { if (!res.complete) unreachable("reply cut off"); });
    let body = "";
    res.on("data", (chunk) => { if (body.length < MAX_RESPONSE_BYTES) body += chunk; });
    res.on("end", () => {
      if (res.statusCode === 200) {
        log("Usage check: got usage data");
        if (!processUsageResponse(body)) recordFailure(NO_USAGE_DATA);
      } else if (res.statusCode === 429) {
        // parseInt returns NaN for date-string Retry-After values ("Wed, 01 Apr ..."),
        // and Date.now() + NaN = NaN makes the backoff condition never true. Fall back to 10 min.
        const retryAfterParsed = parseInt(res.headers["retry-after"] as string ?? "", 10);
        const retryAfter = Number.isFinite(retryAfterParsed) ? retryAfterParsed : 600;
        backoffUntil = Date.now() + (retryAfter + 30) * 1000;
        log(`Usage check: 429, backing off ${Math.ceil(retryAfter / 60)} min`);
        recordFailure(rateLimitedReason);
      } else {
        log(`Usage check: HTTP ${res.statusCode}`);
        recordFailure(res.statusCode === 401 || res.statusCode === 403
          ? "Sign-in expired: use Claude Code to refresh."
          : `Usage check failed (HTTP ${res.statusCode}).`);
      }
    });
  });
  req.on("error", (err) => unreachable(err.message));
  // The "error" handler reports it
  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.end();
}

// ── Background Poll ──────────────────────────────────────────────

const POLL_MS = 5 * 60 * 1000; // 5 minutes

function startBackgroundPoll() {
  const scheduleNext = () => {
    // Add up to 1 min jitter to avoid sync with Claude Code's own polling
    const jitter = Math.floor(Math.random() * 60_000);
    pollInterval = setTimeout(() => {
      fetchUsage();
      scheduleNext();
    }, POLL_MS + jitter);
  };
  scheduleNext();
}

// ── Reset Expired Limits ─────────────────────────────────────────

function resetExpiredLimits() {
  const now = Date.now() / 1000;
  if (cachedRateLimit.fiveHour?.resetsAt && now >= cachedRateLimit.fiveHour.resetsAt) {
    log("Session limit expired — resetting to 0%");
    cachedRateLimit.fiveHour = { utilization: 0, resetsAt: undefined };
  }
  if (cachedRateLimit.sevenDay?.resetsAt && now >= cachedRateLimit.sevenDay.resetsAt) {
    log("Weekly limit expired — resetting to 0%");
    cachedRateLimit.sevenDay = { utilization: 0, resetsAt: undefined };
  }
  if (cachedRateLimit.sevenDaySonnet?.resetsAt && now >= cachedRateLimit.sevenDaySonnet.resetsAt) {
    log("Sonnet weekly limit expired — resetting to 0%");
    cachedRateLimit.sevenDaySonnet = { utilization: 0, resetsAt: undefined };
  }
}

// ── Diagnostics Channel Intercept ────────────────────────────────
// Node.js fires 'http.client.request.start' for EVERY outbound HTTP request,
// regardless of which library initiated it (axios, follow-redirects, fetch, etc.)

function installDiagnosticsIntercept() {
  // Guard: do not register duplicate handlers on extension reload
  if (dcRequestHandler || dcResponseHandler) {
    uninstallDiagnosticsIntercept();
  }

  try {
    // 'http.client.request.start' fires when a request is sent
    // The message contains { request: http.ClientRequest }
    dcRequestHandler = (message: unknown) => {
      try {
        const msg = message as { request: http.ClientRequest };
        const req = msg.request;
        if (!req) return;

        // Check if this request is to the usage endpoint
        const reqPath = (req as any).path as string | undefined;
        const reqHost = (req as any).getHeader?.("host") as string | undefined;

        // Require an explicit anthropic.com host — the original code also accepted
        // undefined host, which would match any request whose headers weren't set
        // yet, including requests from unrelated extensions.
        const isUsageCall =
          reqPath?.includes("/api/oauth/usage") &&
          reqHost?.includes("anthropic.com");

        if (isUsageCall) {
          log(`Detected usage API request: ${reqPath}`);
          pendingUsageRequests.add(req);
        }
      } catch {
        // Never break other extensions
      }
    };

    // 'http.client.response.finish' fires when a response is fully received
    // The message contains { request, response }
    dcResponseHandler = (message: unknown) => {
      try {
        const msg = message as {
          request: http.ClientRequest;
          response: http.IncomingMessage;
        };
        if (!pendingUsageRequests.has(msg.request)) return;
        pendingUsageRequests.delete(msg.request);

        const res = msg.response;
        log(`Usage API response: ${res.statusCode}`);

        if (res.statusCode === 200) {
          tapResponseBody(res);
        }
      } catch {
        // Never break other extensions
      }
    };

    diagnostics_channel.subscribe("http.client.request.start", dcRequestHandler);
    diagnostics_channel.subscribe("http.client.response.finish", dcResponseHandler);

    log("diagnostics_channel subscriptions installed");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`Failed to install diagnostics_channel: ${msg}`);
    log("Falling back to file watcher only");
  }
}

function uninstallDiagnosticsIntercept() {
  try {
    if (dcRequestHandler) {
      diagnostics_channel.unsubscribe("http.client.request.start", dcRequestHandler);
      dcRequestHandler = undefined;
    }
    if (dcResponseHandler) {
      diagnostics_channel.unsubscribe("http.client.response.finish", dcResponseHandler);
      dcResponseHandler = undefined;
    }
  } catch {
    // ignore cleanup errors
  }
}

// Guard against an unexpectedly large response body (CDN error, MITM) consuming
// unbounded memory. The real usage response is ~200 bytes.
const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MB hard cap

function tapResponseBody(res: http.IncomingMessage) {
  let body = "";
  let parsed = false; // a response has several 'end' listeners — parse it once
  const origOn = res.on.bind(res);

  res.on = function (
    event: string,
    listener: (...args: any[]) => void
  ): http.IncomingMessage {
    if (event === "data") {
      const wrapped = (chunk: Buffer | string) => {
        if (body.length < MAX_RESPONSE_BYTES) {
          body += chunk.toString();
        }
        listener.call(res, chunk);
      };
      return origOn.call(res, event, wrapped) as http.IncomingMessage;
    }
    if (event === "end") {
      const wrapped = (...args: unknown[]) => {
        try {
          if (body && !parsed) {
            parsed = true;
            // Another caller's reply may be unreadable here (compressed), so it
            // never records a failure: the own check does that itself
            if (!processUsageResponse(body)) log("Intercepted reply had no usage data, ignored");
          }
        } catch {
          // never break Claude Code
        }
        // Keep `this` — Node's own 'end' handler (responseOnEnd) reads this.req and
        // threw "Cannot read properties of undefined (reading 'req')" when called bare.
        listener.apply(res, args);
      };
      return origOn.call(res, event, wrapped) as http.IncomingMessage;
    }
    return origOn.call(res, event, listener) as http.IncomingMessage;
  };
}

/** Parse resets_at which can be epoch seconds (number) or ISO string */
function parseResetsAt(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const ms = new Date(value).getTime();
    return isNaN(ms) ? undefined : ms / 1000;
  }
  return undefined;
}

/** API utilization is always a 0–100 percentage — e.g. 1.0 means 1%, not 100% (#13) */
function normalizeUtilization(value: number): number {
  return value / 100;
}

/** True only for a real number: a string or null from outside data never counts. */
function isNumber(value: unknown): value is number {
  return Number.isFinite(value);
}

/** Stores the reading in cachedRateLimit, taken at `at` (epoch ms), and draws it. */
function saveReading(at: number) {
  lastUpdated = at;
  lastFailure = undefined;
  extensionContext.globalState.update("lastReading", { rateLimit: cachedRateLimit, at });
  updateDisplay();
}

/** A failed check never touches the reading — it only adds the reason to the hover text. */
function recordFailure(reason: string | (() => string)) {
  lastFailure = reason;
  updateDisplay();
}

const NO_USAGE_DATA = "Claude's reply had no usage data.";

/** Saves the reading in `body`; false if it holds none. */
function processUsageResponse(body: string): boolean {
  try {
    const parsed = JSON.parse(body);
    log(`Intercepted usage data: ${body.slice(0, 200)}`);

    const isUsage = parsed !== null && typeof parsed === "object" &&
      ["five_hour", "seven_day", "seven_day_sonnet"].some((key) => key in parsed);
    if (!isUsage) return false;
    const reading: RateLimitInfo = {};

    if (Number.isFinite(parsed.five_hour?.utilization)) {
      reading.fiveHour = {
        utilization: normalizeUtilization(parsed.five_hour.utilization),
        resetsAt: parseResetsAt(parsed.five_hour.resets_at),
      };
    }
    if (Number.isFinite(parsed.seven_day?.utilization)) {
      reading.sevenDay = {
        utilization: normalizeUtilization(parsed.seven_day.utilization),
        resetsAt: parseResetsAt(parsed.seven_day.resets_at),
      };
    }
    if (Number.isFinite(parsed.seven_day_sonnet?.utilization)) {
      reading.sevenDaySonnet = {
        utilization: normalizeUtilization(parsed.seven_day_sonnet.utilization),
        resetsAt: parseResetsAt(parsed.seven_day_sonnet.resets_at),
      };
    }
    if (parsed.extra_usage) {
      reading.extraUsage = {
        isEnabled: parsed.extra_usage.is_enabled,
        monthlyLimit: parsed.extra_usage.monthly_limit,
        usedCredits: parsed.extra_usage.used_credits,
        utilization: isNumber(parsed.extra_usage.utilization)
          ? normalizeUtilization(parsed.extra_usage.utilization)
          : undefined,
      };
    }

    // Limits reported but none readable is no reading; all null means no limits
    const reported = [parsed.five_hour, parsed.seven_day, parsed.seven_day_sonnet].some((w) => w != null);
    if (reported && !reading.fiveHour && !reading.sevenDay && !reading.sevenDaySonnet) return false;
    cachedRateLimit = reading;

    saveReading(Date.now());
    return true;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`Error parsing intercepted response: ${msg}`);
    return false;
  }
}

// ── File Watcher (statusLine fallback for terminal sessions) ─────

function startFileWatcher() {
  try {
    const dir = path.dirname(DATA_FILE);
    const basename = path.basename(DATA_FILE);
    if (!fs.existsSync(dir)) return;

    fileWatcher = fs.watch(dir, (eventType, filename) => {
      if (filename === basename) {
        readDataFile();
      }
    });
    fileWatcher.on("error", () => {
      /* rely on intercept */
    });
  } catch {
    /* optional fallback */
  }

  // Also read once on startup in case file already exists
  readDataFile();
}

function readDataFile() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;

    const raw = fs.readFileSync(DATA_FILE, "utf-8");
    const parsed = JSON.parse(raw);

    // Strict type check before arithmetic: a truthy non-number (e.g. the string "now")
    // produces NaN, which makes the age check always false and bypasses the 6-hour limit.
    if (typeof parsed.timestamp !== "number") return;
    const age = Date.now() / 1000 - parsed.timestamp;
    if (age > 6 * 3600) return; // too old

    // Not newer than the current reading: applying it could only undo or re-date that
    const at = Math.min(parsed.timestamp * 1000, Date.now()); // a future time is now
    if (lastUpdated !== undefined && at <= lastUpdated) return;

    // statusLine format uses used_percentage (0-100), convert to 0-1
    let usable = false;
    let carried = false; // a limit left over from the earlier reading
    for (const [key, window] of [
      ["fiveHour", parsed.rate_limits?.five_hour],
      ["sevenDay", parsed.rate_limits?.seven_day],
    ] as const) {
      const resetsAt = parseResetsAt(window?.resets_at);
      const expired = resetsAt !== undefined && resetsAt <= Date.now() / 1000;
      // The script stamps the current time on every redraw, so an idle session can
      // rewrite an old number: within one window usage only rises
      const current = cachedRateLimit[key];
      const outdated = resetsAt !== undefined && current?.resetsAt !== undefined &&
        Math.abs(current.resetsAt - resetsAt) <= 60 && window?.used_percentage / 100 < current.utilization;
      if (!isNumber(window?.used_percentage) || expired || outdated) {
        carried ||= !!cachedRateLimit[key];
        continue;
      }
      cachedRateLimit[key] = { utilization: window.used_percentage / 100, resetsAt };
      usable = true;
    }
    if (!usable) return;

    log(`Read statusLine file data (age: ${Math.floor(age)}s)`);
    // The age covers the 5-hour and weekly limits (Sonnet and extra usage aren't
    // tracked separately), so a carried one keeps the older time
    saveReading(carried ? lastUpdated! : at);
  } catch {
    /* optional */
  }
}

// ── Session Info: active model + context size (#10, #12) ─────────
// Read from Claude Code's own session transcript — works for the VS Code panel
// and terminal sessions alike, with zero API calls.

const PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
let sessionInfoItem: vscode.StatusBarItem;
let sessionWatcher: fs.FSWatcher | undefined;
let sessionDebounce: ReturnType<typeof setTimeout> | undefined;

/** "claude-opus-5-5" → "Opus 5.5"; ids that don't fit the pattern are shown as-is. */
function prettyModel(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? "." + m[3] : ""}`;
}

/** Model + context of the last main-thread Claude reply in the newest transcript. */
function readLastTurn(dir: string): { model: string; context: number } | undefined {
  // ponytail: newest transcript wins — with parallel sessions in one folder this shows the most recently active one
  const newest = fs.readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => ({ file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)[0]?.file;
  if (!newest) return undefined;

  // Transcripts grow to many MB; the last reply is in the tail.
  const fd = fs.openSync(newest, "r");
  let tail: string;
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    tail = buf.toString("utf-8");
  } finally {
    fs.closeSync(fd);
  }

  for (const line of tail.split("\n").reverse()) {
    if (!line.includes('"assistant"')) continue;
    try {
      const entry = JSON.parse(line);
      const msg = entry.message;
      const u = msg?.usage;
      if (entry.type !== "assistant" || entry.isSidechain || !u || !msg.model || msg.model === "<synthetic>") continue;
      return {
        model: msg.model,
        context: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      };
    } catch {
      // the first line of the tail is usually cut mid-way
    }
  }
  return undefined;
}

function updateSessionInfo() {
  let turn: ReturnType<typeof readLastTurn>;
  try {
    const enabled = vscode.workspace
      .getConfiguration("claudeUsageBar")
      .get<boolean>("showSessionInfo", true);
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    // Claude Code names each project's transcript dir after its path, non-alphanumerics → "-"
    const dir = folder && path.join(PROJECTS_DIR, folder.replace(/[^a-zA-Z0-9]/g, "-"));
    if (enabled && dir && fs.existsSync(dir)) {
      if (!sessionWatcher) {
        sessionWatcher = fs.watch(dir, () => {
          clearTimeout(sessionDebounce);
          sessionDebounce = setTimeout(updateSessionInfo, 1000);
        });
        sessionWatcher.on("error", () => {});
      }
      turn = readLastTurn(dir);
    }
  } catch {
    // transcript format is internal to Claude Code — never let it break the usage bar
  }

  if (!turn) {
    sessionInfoItem.hide();
    return;
  }
  sessionInfoItem.text = `$(hubot) ${prettyModel(turn.model)} · Ctx ${Math.round(turn.context / 1000)}K`;
  sessionInfoItem.tooltip = [
    "Claude Session",
    "─".repeat(22),
    `Model:      ${turn.model}`,
    `Context:    ${turn.context.toLocaleString()} tokens`,
    "",
    "From the last Claude reply in this workspace",
  ].join("\n");
  sessionInfoItem.show();
}

// ── Display ──────────────────────────────────────────────────────

function formatTimeRemaining(epochSeconds: number): string {
  const diff = Math.floor(epochSeconds - Date.now() / 1000);
  return diff <= 0 ? "soon" : formatDuration(diff);
}

function formatDuration(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** 0–1 fraction → whole percent. The epsilon stops 0.29 * 100 = 28.999… flooring to 28. */
function toPct(utilization: number): number {
  return Math.floor(utilization * 100 + 1e-9);
}

function formatBar(utilPct: number): string {
  const barLength = 10;
  // Usage can pass 100%: the bar stops at full, the number doesn't
  const filled = Math.max(0, Math.min(barLength, Math.round((utilPct / 100) * barLength)));
  const empty = barLength - filled;
  // Circles render distinctly in the VS Code status-bar UI font on every
  // platform. The prior block chars (U+2588/U+2591) looked identical in
  // macOS SF Pro, making the bar unreadable. (#6)
  return "\u25CF".repeat(filled) + "\u25CB".repeat(empty);
}

/** Whether the given limit gets a progress bar (#9). */
function showsBar(kind: "session" | "weekly"): boolean {
  const cfg = vscode.workspace.getConfiguration("claudeUsageBar");
  const set = cfg.inspect<string>("progressBar");
  // Until progressBar is set explicitly, honour the deprecated showProgressBar toggle.
  const mode =
    set?.workspaceFolderValue ?? set?.workspaceValue ?? set?.globalValue ??
    (cfg.get<boolean>("showProgressBar", true) ? "both" : "none");
  return mode === "both" || mode === kind;
}

function formatLimitText(
  label: string,
  utilization: number,
  resetsAt: number | undefined,
  showBar: boolean
): string {
  const pct = toPct(utilization);
  const resetStr = resetsAt ? formatTimeRemaining(resetsAt) : "";
  let text = showBar
    ? `${label} ${formatBar(pct)} ${pct}%`
    : `${label} ${pct}%`;
  if (resetStr) text += ` \u00b7 ${resetStr}`;
  return text;
}

function updateDisplay() {
  const reason = typeof lastFailure === "function" ? lastFailure() : lastFailure;
  if (lastUpdated === undefined) {
    // No reading: wait with the reason, or keep the startup / "not signed in" text
    if (reason) {
      rateLimitBarItem.text = "$(pulse) Waiting for Claude...";
      rateLimitBarItem.tooltip = `Claude Usage Bar\n──────────────────────\n${reason}`;
    }
    return;
  }

  // Only reported limits are drawn; each mode falls back to the other when its own is missing.
  const sessionLimit = cachedRateLimit.fiveHour;
  const weeklyLimit = cachedRateLimit.sevenDay ?? cachedRateLimit.sevenDaySonnet;
  const showSession = sessionLimit && (activeDisplayMode !== "weekly" || !weeklyLimit);
  const showWeekly = weeklyLimit && (activeDisplayMode !== "session" || !sessionLimit);

  const parts: string[] = [];
  const pcts: number[] = [];

  if (showSession) {
    parts.push(
      formatLimitText("S:", sessionLimit.utilization, sessionLimit.resetsAt, showsBar("session"))
    );
    pcts.push(toPct(sessionLimit.utilization));
  }
  if (showWeekly) {
    parts.push(
      formatLimitText("W:", weeklyLimit.utilization, weeklyLimit.resetsAt, showsBar("weekly"))
    );
    pcts.push(toPct(weeklyLimit.utilization));
  }

  const text = parts.length ? `$(pulse) ${parts.join("  ")}` : "$(pulse) Claude: no limits reported";

  const maxPct = Math.max(...pcts); // -Infinity with no limits: no colour
  if (maxPct >= 90) {
    rateLimitBarItem.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.errorBackground"
    );
  } else if (maxPct >= 70) {
    rateLimitBarItem.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.warningBackground"
    );
  } else {
    rateLimitBarItem.backgroundColor = undefined;
  }
  rateLimitBarItem.color = undefined;

  // Tooltip
  const lines = ["Claude Rate Limit", "\u2500".repeat(22)];

  if (cachedRateLimit.fiveHour) {
    const pct = toPct(cachedRateLimit.fiveHour.utilization);
    const rst = cachedRateLimit.fiveHour.resetsAt
      ? formatTimeRemaining(cachedRateLimit.fiveHour.resetsAt)
      : "?";
    lines.push(`Session (5h):  ${pct}%  \u00b7  resets ${rst}`);
  }
  if (cachedRateLimit.sevenDay) {
    const pct = toPct(cachedRateLimit.sevenDay.utilization);
    const rst = cachedRateLimit.sevenDay.resetsAt
      ? formatTimeRemaining(cachedRateLimit.sevenDay.resetsAt)
      : "?";
    lines.push(`Weekly (7d):    ${pct}%  \u00b7  resets ${rst}`);
  }
  if (cachedRateLimit.sevenDaySonnet) {
    const pct = toPct(cachedRateLimit.sevenDaySonnet.utilization);
    const rst = cachedRateLimit.sevenDaySonnet.resetsAt
      ? formatTimeRemaining(cachedRateLimit.sevenDaySonnet.resetsAt)
      : "?";
    lines.push(`Sonnet (7d):    ${pct}%  \u00b7  resets ${rst}`);
  }
  if (cachedRateLimit.extraUsage) {
    const eu = cachedRateLimit.extraUsage;
    // Checked here as well as on parse: the saved reading is drawn without being parsed
    if (isNumber(eu.usedCredits) && isNumber(eu.monthlyLimit)) {
      lines.push(
        `Extra usage:    $${eu.usedCredits.toFixed(0)}/$${eu.monthlyLimit}` +
          (isNumber(eu.utilization) ? ` (${toPct(eu.utilization)}%)` : "")
      );
    }
  }

  const age = (Date.now() - lastUpdated) / 1000;
  lines.push("", `Last updated ${age < 60 ? "just now" : `${formatDuration(age)} ago`}`);
  if (reason) lines.push(reason);

  if (text !== rateLimitBarItem.text) log(`Status bar: ${text}`);
  rateLimitBarItem.text = text;
  rateLimitBarItem.tooltip = lines.join("\n");
  rateLimitBarItem.show();
}

export function deactivate() {
  uninstallDiagnosticsIntercept();
  if (fileWatcher) {
    fileWatcher.close();
    fileWatcher = undefined;
  }
  if (displayRefreshInterval) clearInterval(displayRefreshInterval);
}
