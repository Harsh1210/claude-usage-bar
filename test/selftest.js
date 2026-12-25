// Self-check: runs the real out/extension.js against a stubbed `vscode`, a fake
// api.anthropic.com, a temp HOME and a Linux platform. Run with `npm test`.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const { EventEmitter } = require("events");

// Isolated HOME + Linux, so the real macOS keychain is never read (#11 path).
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cub-test-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
Object.defineProperty(process, "platform", { value: "linux" });

// Fake usage API: returns `apiBody` with `apiStatus`, records the Authorization header.
let apiBody = "{}";
let apiStatus = 200;
let apiHeaders = {};
let apiCalls = 0;
// "error" / "timeout": the request fails instead of replying.
// "drop" / "stall": the reply is cut off after some data, by a disconnect or by the timeout.
let apiFault;
let lastAuth;
require("https").request = (opts, cb) => {
  lastAuth = opts.headers.Authorization;
  apiCalls++;
  const req = new EventEmitter();
  // Like Node: destroying a request with no reply yet emits "error".
  req.destroy = (err) => req.emit("error", err || new Error("socket hang up"));
  // Node announces every request and reply on diagnostics_channel, the extension's own included.
  req.path = opts.path;
  req.getHeader = () => opts.hostname;
  const announce = (name, message) => require("diagnostics_channel").channel(name).publish(message);
  req.end = () => {
    announce("http.client.request.start", { request: req });
    if (apiFault === "timeout") return req.emit("timeout");
    if (apiFault === "error") return req.emit("error", new Error("getaddrinfo ENOTFOUND"));
    const res = new EventEmitter();
    res.statusCode = apiStatus;
    res.headers = apiHeaders;
    res.complete = false;
    announce("http.client.response.finish", { request: req, response: res });
    cb(res);
    res.emit("data", apiBody);
    if (apiFault === "stall") req.emit("timeout");
    if (apiFault !== "drop" && apiFault !== "stall") {
      res.complete = true;
      res.emit("end");
    } else {
      res.emit("aborted");
    }
    res.emit("close"); // Node 18, 20 and 26 all close an incomplete reply without "end"
  };
  return req;
};

// Minimal vscode API stub.
const config = { displayMode: "both" };
const items = [];
const commands = {};
const logs = [];
const vscodeStub = {
  StatusBarAlignment: { Left: 1, Right: 2 },
  ConfigurationTarget: { Global: 1 },
  ThemeColor: class { constructor(id) { this.id = id; } },
  window: {
    createOutputChannel: () => ({ appendLine: (l) => logs.push(l), dispose() {} }),
    createStatusBarItem: () => {
      const item = { text: "", visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
      items.push(item);
      return item;
    },
    setStatusBarMessage: () => {},
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: "/tmp/demo-proj" } }],
    getConfiguration: () => ({
      get: (k, d) => (k in config ? config[k] : d),
      inspect: (k) => ({ globalValue: config[k] }),
      update: async (k, v) => { config[k] = v; },
    }),
  },
  commands: { registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; } },
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  return request === "vscode" ? vscodeStub : origLoad.call(this, request, ...rest);
};

// Claude Code transcripts for /tmp/demo-proj (#10, #12).
const transcripts = path.join(HOME, ".claude", "projects", "-tmp-demo-proj");
fs.mkdirSync(transcripts, { recursive: true });
const turn = (model, usage, extra = {}) => JSON.stringify({ type: "assistant", message: { model, usage }, ...extra });
const ctx80k = { input_tokens: 2, cache_creation_input_tokens: 13232, cache_read_input_tokens: 66545, output_tokens: 50 };
fs.writeFileSync(path.join(transcripts, "older.jsonl"), turn("claude-sonnet-4-5", ctx80k) + "\n");
fs.utimesSync(path.join(transcripts, "older.jsonl"), new Date(2020, 0, 1), new Date(2020, 0, 1));
const current = path.join(transcripts, "current.jsonl");
fs.writeFileSync(current, [
  '{"type":"user","message":{"role":"user","content":"hi"}}',
  turn("claude-opus-5-5", ctx80k),
  turn("claude-haiku-4-5-20251001", { input_tokens: 9 }, { isSidechain: true }), // subagent — ignored
  turn("<synthetic>", { input_tokens: 0 }), // API-error placeholder — ignored
].join("\n") + "\n");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const refresh = () => commands["claudeUsageBar.refresh"]();
const BAR = /[●○]{10}/;
const NO_DATA = /Claude's reply had no usage data\./;

/** Another caller in this process asks for usage and gets `body` back. */
async function interceptReply(body) {
  const http = require("http");
  const server = http.createServer((q, r) => r.end(body));
  await new Promise((r) => server.listen(0, r));
  await new Promise((resolve, reject) => {
    const req = http.request({ port: server.address().port, path: "/api/oauth/usage", headers: { host: "api.anthropic.com" } }, (res) => res.on("data", () => {})); // like axios
    req.on("close", resolve);
    req.on("error", reject);
    req.end();
  });
  server.close();
}

// Restarts the extension (fresh module) with the given globalState, returns its usage item.
let ctx;
function freshStart(state) {
  ctx?.subscriptions.forEach((d) => d.dispose());
  ctx = { subscriptions: [], globalState: { get: (k) => state[k], update: async (k, v) => { state[k] = v; } } };
  delete require.cache[require.resolve("../out/extension.js")];
  const first = items.length;
  require("../out/extension.js").activate(ctx);
  return items[first];
}

async function main() {
  freshStart({});
  const [usage, session] = items;
  const seg = (label) => usage.text.split("  ").find((p) => p.includes(label));

  // #15 / #16 — no credentials: say so, and never fall back to "Usage OK".
  assert.match(usage.text, /not signed in/, "#15: missing creds should say not signed in");
  for (let i = 0; i < 3; i++) commands["claudeUsageBar.switchDisplayMode"](); // redraws, back to "both"
  assert.match(usage.text, /not signed in/, "#16: redraw without data must not show Usage OK");

  // #11 — token comes from ~/.claude/.credentials.json off macOS.
  fs.writeFileSync(path.join(HOME, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok-linux" } }));
  const future = new Date(Date.now() + 3 * 3600e3).toISOString();
  apiBody = JSON.stringify({ five_hour: { utilization: 1.0, resets_at: future }, seven_day: { utilization: 29.0, resets_at: future } });
  refresh();
  assert.equal(lastAuth, "Bearer tok-linux", "#11: token from credentials file");

  // #13 — API 1.0 means 1%, not 100%; and 29.0 must not float-floor to 28%.
  assert.match(seg("S:"), / 1% /, `#13: expected 1%, got "${usage.text}"`);
  assert.doesNotMatch(usage.text, /100%/);
  assert.match(seg("W:"), / 29% /, `expected 29%, got "${usage.text}"`);

  // Plans without a 5-hour limit (five_hour: null) show weekly only, in every display mode.
  const withSession = apiBody;
  apiBody = JSON.stringify({ five_hour: null, seven_day: { utilization: 19.0, resets_at: future } });
  for (const mode of ["both", "session", "weekly"]) {
    while (config.displayMode !== mode) commands["claudeUsageBar.switchDisplayMode"]();
    refresh();
    assert.match(usage.text, /W: .* 19% /, `${mode}: expected weekly, got "${usage.text}"`);
    assert.doesNotMatch(usage.text + usage.tooltip, /S:|5h/, `${mode}: no 5-hour limit`);
  }

  // Plans that still have it: session mode shows the session only.
  apiBody = withSession;
  while (config.displayMode !== "session") commands["claudeUsageBar.switchDisplayMode"]();
  refresh();
  assert.match(seg("S:"), / 1% /);
  assert.doesNotMatch(usage.text, /W:/);

  // Session mode, no 5-hour window: weekly drives the colour; utilization: null counts as none.
  apiBody = JSON.stringify({ five_hour: null, seven_day: { utilization: 95.0 } });
  refresh();
  assert.equal(usage.backgroundColor?.id, "statusBarItem.errorBackground");
  apiBody = JSON.stringify({ five_hour: { utilization: null }, seven_day: { utilization: 19.0 } });
  refresh();
  assert.match(usage.text, /W: .* 19%/);
  assert.doesNotMatch(usage.text, /S:/);
  config.progressBar = "session"; refresh();
  assert.match(usage.text, /W: 19%/);
  assert.doesNotMatch(usage.text, BAR);
  delete config.progressBar; apiBody = withSession;
  while (config.displayMode !== "both") commands["claudeUsageBar.switchDisplayMode"]();

  // A 200 without usage data keeps the last reading and says why.
  apiBody = JSON.stringify({ five_hour: null, seven_day: { utilization: 29.0, resets_at: future } });
  refresh();
  assert.match(usage.tooltip, /Last updated just now/);
  for (const bad of ['{"error":{}}', "null", '"x"', "<html>"]) {
    apiBody = bad;
    refresh();
    assert.match(usage.text, / 29% /, `${bad}: number must stay, got "${usage.text}"`);
    assert.match(usage.tooltip, NO_DATA, bad);
  }

  // A reply that reports no limits says so — no invented 0%, no leftover colour.
  apiBody = JSON.stringify({ five_hour: null, seven_day: { utilization: 95.0 } });
  refresh();
  assert.doesNotMatch(usage.tooltip, NO_DATA, "a good reply clears the failure");
  apiBody = JSON.stringify({ five_hour: null, seven_day: null });
  refresh();
  assert.equal(usage.text, "$(pulse) Claude: no limits reported");
  assert.equal(usage.backgroundColor, undefined);
  assert.match(usage.tooltip, /Last updated just now/);

  // Weekly mode falls back to session; session mode falls back to weekly.
  while (config.displayMode !== "weekly") commands["claudeUsageBar.switchDisplayMode"]();
  apiBody = JSON.stringify({ five_hour: { utilization: 1.0 }, seven_day: null });
  refresh();
  assert.match(usage.text, /S: .* 1%/);
  assert.doesNotMatch(usage.text, /W:/);
  while (config.displayMode !== "session") commands["claudeUsageBar.switchDisplayMode"]();
  apiBody = JSON.stringify({ seven_day: { utilization: 19.0 } });
  refresh();
  assert.match(usage.text, /W: .* 19%/);
  while (config.displayMode !== "both") commands["claudeUsageBar.switchDisplayMode"]();

  // Unreported or non-numeric percentages are never shown as 0% or NaN.
  apiBody = JSON.stringify({ five_hour: { utilization: "?" }, seven_day: { utilization: 19.0 }, extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 3 } });
  refresh();
  assert.match(usage.tooltip, /Extra usage: +\$3\/\$50$/m);
  assert.doesNotMatch(usage.text + usage.tooltip, /NaN|\b0%|S:/);
  // Non-numeric extra usage: drop the line, or just the percentage; the number stays.
  const extra = (bad) => JSON.stringify({ seven_day: { utilization: 19.0 }, extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 3, utilization: 6.0, ...bad } });
  for (const bad of [{ used_credits: "3" }, { monthly_limit: "50" }]) {
    apiBody = extra(bad);
    assert.doesNotThrow(refresh, JSON.stringify(bad));
    assert.match(usage.text, /W: .* 19%/);
    assert.doesNotMatch(usage.tooltip, /Extra usage|NaN|no usage data/, JSON.stringify(bad));
  }
  for (const utilization of ["?", "50"]) {
    apiBody = extra({ utilization });
    refresh();
    assert.match(usage.tooltip, /Extra usage: +\$3\/\$50$/m, `utilization ${utilization}`);
  }
  apiBody = withSession; refresh();

  // #9 — progress bar per limit.
  assert.match(seg("S:"), BAR); assert.match(seg("W:"), BAR); // default "both"
  config.progressBar = "session"; refresh();
  assert.match(seg("S:"), BAR); assert.doesNotMatch(seg("W:"), BAR);
  config.progressBar = "weekly"; refresh();
  assert.doesNotMatch(seg("S:"), BAR); assert.match(seg("W:"), BAR);
  delete config.progressBar; config.showProgressBar = false; refresh();
  assert.doesNotMatch(usage.text, BAR, "legacy showProgressBar=false still hides bars");
  config.progressBar = "weekly"; refresh();
  assert.match(seg("W:"), BAR, "explicit progressBar wins over legacy toggle");

  // A failed check keeps the last number and says why.
  apiBody = JSON.stringify({ five_hour: null, seven_day: { utilization: 29.0, resets_at: future } });
  refresh();
  const EXPIRED = /Sign-in expired: use Claude Code to refresh\./;
  for (const [status, reason] of [[401, EXPIRED], [403, EXPIRED], [503, /Usage check failed \(HTTP 503\)\./]]) {
    apiStatus = status;
    refresh();
    assert.match(usage.text, / 29% /, `${status}: number must stay, got "${usage.text}"`);
    assert.match(usage.tooltip, reason, String(status));
  }
  apiStatus = 200;
  // The cut-off data says 77%, so it would show if it were ever used.
  const cutOff = JSON.stringify({ seven_day: { utilization: 77.0, resets_at: future } });
  const goodBody = apiBody;
  for (const fault of ["error", "timeout", "drop", "stall"]) {
    refresh(); // clears the previous reason
    assert.doesNotMatch(usage.tooltip, /reach/, `${fault}: a whole reply records nothing`);
    apiFault = fault;
    apiBody = cutOff;
    const before = logs.length;
    assert.doesNotThrow(refresh, fault);
    assert.equal(logs.slice(before).filter((l) => l.includes("Usage check:") && !l.includes("fetching")).length, 1, `${fault}: one failure`);
    assert.match(usage.text, / 29% /, fault);
    assert.match(usage.tooltip, /Couldn't reach Claude\./, fault);
    apiFault = undefined;
    apiBody = goodBody;
  }

  // A 429 starts a wait that also holds back clicks; its countdown is current whenever drawn.
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  const redraw = () => { for (let i = 0; i < 3; i++) commands["claudeUsageBar.switchDisplayMode"](); };
  apiStatus = 429;
  apiHeaders = { "retry-after": "600" };
  refresh();
  assert.match(usage.text, / 29% /);
  assert.match(usage.tooltip, /Claude is limiting usage checks\. Trying again in 10m\./);
  apiStatus = 200;
  apiHeaders = {};
  const sent = apiCalls;
  for (const id of ["refresh", "showDetails", "refreshRateLimit"]) commands[`claudeUsageBar.${id}`]();
  assert.equal(apiCalls, sent, "nothing is sent during the wait");
  offset = 300e3;
  redraw();
  assert.match(usage.tooltip, /Trying again in 5m\./);
  offset = 600e3; // under a minute left
  redraw();
  assert.match(usage.tooltip, /Claude is limiting usage checks\. Trying again soon\./);
  offset = 700e3; // over, and nothing has been checked since
  redraw();
  assert.match(usage.tooltip, /Claude is limiting usage checks\. Trying again soon\./);
  refresh();
  assert.equal(apiCalls, sent + 1);
  assert.doesNotMatch(usage.tooltip, /limiting|expired|failed|reach/);

  // Signed out mid-session: the number stays.
  const credsFile = path.join(HOME, ".claude", ".credentials.json");
  const creds = fs.readFileSync(credsFile);
  fs.unlinkSync(credsFile);
  refresh();
  assert.match(usage.text, / 29% /);
  assert.match(usage.tooltip, /Not signed in to Claude Code on this machine\./);
  fs.writeFileSync(credsFile, creds);
  apiBody = withSession; refresh();
  Date.now = realNow; // only now: by the real clock the wait is still running

  // diagnostics_channel intercept on a real HTTP round-trip: parses the body AND
  // leaves Node's own 'end' handler working (it threw when called without `this`).
  await interceptReply(JSON.stringify({ five_hour: { utilization: 42.0 } }));
  assert.match(seg("S:"), / 42%/, `intercept: expected 42%, got "${usage.text}"`);

  // #10 / #12 — model + context from the newest transcript, sidechain/synthetic skipped.
  assert.ok(session.visible);
  assert.equal(session.text, "$(hubot) Opus 5.5 · Ctx 80K");

  // ...and it follows the transcript live (fs.watch + 1s debounce).
  fs.appendFileSync(current, turn("claude-haiku-4-5-20251001", { input_tokens: 5, cache_read_input_tokens: 150000 }) + "\n");
  await sleep(2500);
  assert.equal(session.text, "$(hubot) Haiku 4.5 · Ctx 150K");

  config.showSessionInfo = false;
  fs.appendFileSync(current, turn("claude-opus-5-5", ctx80k) + "\n");
  await sleep(2500);
  assert.equal(session.visible, false, "showSessionInfo=false hides the item");

  // Restart: the saved reading is redrawn with its age, and a failed check leaves it alone.
  const HOUR = 3600e3;
  const saved = (resetsAt) => ({ lastReading: { rateLimit: { sevenDay: { utilization: 0.29, resetsAt: resetsAt / 1000 } }, at: Date.now() - 2 * HOUR } });
  apiStatus = 503;
  let item = freshStart(saved(Date.now() + 3 * HOUR));
  assert.match(item.text, /W: .* 29% /);
  assert.match(item.tooltip, /Last updated 2h 0m ago/);
  assert.match(item.tooltip, /Usage check failed \(HTTP 503\)\./);

  // ...past its reset time it shows 0%.
  item = freshStart(saved(Date.now() - HOUR));
  assert.match(item.text, /W: .* 0%/);

  // Bad extra usage already in saved state must not break startup.
  const savedExtra = (bad) => {
    const state = saved(Date.now() + 3 * HOUR);
    state.lastReading.rateLimit.extraUsage = { isEnabled: true, monthlyLimit: 50, usedCredits: 3, utilization: 0.06, ...bad };
    return state;
  };
  assert.doesNotThrow(() => { item = freshStart(savedExtra({ usedCredits: "3" })); });
  assert.match(item.text, /W: .* 29% /);
  assert.doesNotMatch(item.tooltip, /Extra usage/);
  item = freshStart(savedExtra({ utilization: "?" }));
  assert.match(item.tooltip, /Extra usage: +\$3\/\$50$/m);

  // No reading: waiting, with the reason. Text saved by older versions is dropped.
  const old = { lastGoodText: "$(pulse) W: 0%", lastGoodTooltip: "old" };
  item = freshStart(old);
  assert.equal(item.text, "$(pulse) Waiting for Claude...");
  assert.match(item.tooltip, /Usage check failed \(HTTP 503\)\./);
  assert.equal(old.lastGoodText, undefined);
  assert.equal(old.lastGoodTooltip, undefined);

  // No reading and rate-limited: the countdown still moves. An unreadable Retry-After means 10 minutes.
  apiStatus = 429;
  apiHeaders = { "retry-after": "Wed, 01 Apr 2026 00:00:00 GMT" };
  item = freshStart({});
  assert.equal(item.text, "$(pulse) Waiting for Claude...");
  assert.match(item.tooltip, /Claude is limiting usage checks\. Trying again in 10m\./);
  Date.now = () => realNow() + 300e3;
  refresh();
  assert.match(item.tooltip, /Trying again in 5m\./);
  Date.now = realNow;
  apiHeaders = {};

  // "Not signed in" gives way to the reason once a later check fails differently.
  fs.unlinkSync(credsFile);
  item = freshStart({});
  assert.match(item.text, /not signed in/);
  fs.writeFileSync(credsFile, creds);
  apiStatus = 503;
  refresh();
  assert.equal(item.text, "$(pulse) Waiting for Claude...");
  assert.match(item.tooltip, /Usage check failed \(HTTP 503\)\./);

  // The terminal data file counts as a reading, dated by its own timestamp.
  const dataFile = path.join(HOME, ".claude", "usage-bar-data.json");
  fs.writeFileSync(dataFile, JSON.stringify({ timestamp: Date.now() / 1000 - 3600, rate_limits: { seven_day: { used_percentage: 10 } } }));
  const fromFile = {};
  item = freshStart(fromFile);
  assert.match(item.text, /W: .* 10%/);
  assert.match(item.tooltip, /Last updated 1h 0m ago/);
  assert.ok(fromFile.lastReading, "reading is saved");
  fs.unlinkSync(dataFile);

  // Signed out with an earlier reading: keep showing it.
  fs.unlinkSync(path.join(HOME, ".claude", ".credentials.json"));
  item = freshStart(saved(Date.now() + 3 * HOUR));
  assert.match(item.text, /W: .* 29% /);

  // Terminal file: only windows with a finite percentage and a reset still ahead count.
  const now = () => Date.now() / 1000;
  const week = { used_percentage: 40, resets_at: now() + 3 * 3600 };
  const fromData = (rate_limits, state = {}, timestamp = now()) => {
    fs.writeFileSync(dataFile, JSON.stringify({ timestamp, rate_limits }));
    return freshStart(state);
  };
  for (const five_hour of [{ used_percentage: null }, {}, { used_percentage: "12" }]) {
    item = fromData({ five_hour, seven_day: week });
    assert.match(item.text, /W: .* 40% /, JSON.stringify(five_hour));
    assert.doesNotMatch(item.text + item.tooltip, /S:|5h|NaN/, JSON.stringify(five_hour));
  }
  const expired = { used_percentage: 93, resets_at: now() - 60 };
  item = fromData({ five_hour: expired, seven_day: week });
  assert.match(item.text, /W: .* 40% /);
  assert.doesNotMatch(item.text, /93%|S:/);
  // Neither window usable: nothing changes.
  for (const limits of [{ five_hour: expired, seven_day: {} }, null]) {
    const state = {};
    item = fromData(limits, state);
    assert.match(item.text, /not signed in/, JSON.stringify(limits));
    assert.equal(state.lastReading, undefined);
  }
  // ...including an earlier reading, its age and the failure reason.
  const unchanged = () => {
    assert.match(item.text, / 29% /);
    assert.match(item.tooltip, /Last updated 2h 0m ago/);
    assert.match(item.tooltip, /Not signed in/);
  };
  item = fromData({ five_hour: expired }, saved(Date.now() + 3 * HOUR));
  unchanged();
  // A usable window updates only itself.
  item = fromData({ five_hour: { used_percentage: 12 } }, saved(Date.now() + 3 * HOUR));
  assert.match(item.text, /S: 12% .*W: .* 29% /);
  // A file older than the reading is ignored, and so is one with the same time.
  item = fromData({ seven_day: week }, saved(Date.now() + 3 * HOUR), now() - 3 * 3600);
  unchanged();
  const same = saved(Date.now() + 3 * HOUR);
  item = fromData({ seven_day: week }, same, same.lastReading.at / 1000);
  unchanged();
  // A limit carried over from the earlier reading keeps that reading's age.
  const both = () => {
    const state = saved(Date.now() + 3 * HOUR);
    state.lastReading.rateLimit.fiveHour = { utilization: 0.9, resetsAt: now() + 3600 };
    return state;
  };
  item = fromData({ seven_day: week }, both());
  assert.match(item.text, /S: 90% .*W: .* 40% /);
  assert.match(item.tooltip, /Last updated 2h 0m ago/);
  assert.doesNotMatch(item.tooltip, /Not signed in/, "an applied file still clears the reason");
  item = fromData({ five_hour: { used_percentage: 12 }, seven_day: week }, both());
  assert.match(item.tooltip, /Last updated just now/);
  // A time in the future counts as now, so it can't block the next file.
  const ahead = {};
  fromData({ seven_day: week }, ahead, now() + 3600);
  Date.now = () => realNow() + 60e3;
  item = fromData({ seven_day: { used_percentage: 50 } }, ahead);
  assert.match(item.text, /W: .* 50%/);
  Date.now = realNow;
  fs.unlinkSync(dataFile);

  // Past 100% the bar is full and the number is the real one, on the reply and after a restart.
  fs.writeFileSync(credsFile, creds);
  apiStatus = 200;
  apiBody = JSON.stringify({ seven_day: { utilization: 120.0, resets_at: future } });
  const over = {};
  assert.doesNotThrow(() => { item = freshStart(over); }, "120% reply");
  assert.match(item.text, /W: ●{10} 120% /);
  apiStatus = 503;
  assert.doesNotThrow(() => { item = freshStart(over); }, "restart with a saved 120%");
  assert.match(item.text, /W: ●{10} 120% /);

  // Another caller's unreadable reply (say, compressed) says nothing about our check.
  apiStatus = 200;
  apiBody = JSON.stringify({ seven_day: { utilization: 29.0, resets_at: future } });
  refresh();
  for (const bad of ["\u001f\u008b not text", '{"error":{}}']) {
    await interceptReply(bad);
    assert.match(item.text, / 29% /, bad);
    assert.doesNotMatch(item.tooltip, NO_DATA, `intercepted ${bad}`);
  }
  // The own check is intercepted too, and still records its own bad reply.
  const seen = logs.length;
  apiBody = "<html>";
  refresh();
  assert.ok(logs.slice(seen).some((l) => l.includes("Usage API response: 200")), "own check is intercepted");
  assert.match(item.tooltip, NO_DATA);

  // A click during a rate-limit wait says why, even after a newer reading cleared the reason.
  apiStatus = 429;
  apiHeaders = { "retry-after": "600" };
  refresh();
  await interceptReply(JSON.stringify({ seven_day: { utilization: 31.0, resets_at: future } }));
  assert.doesNotMatch(item.tooltip, /limiting/);
  const asked = apiCalls;
  refresh();
  assert.equal(apiCalls, asked, "nothing is sent during the wait");
  assert.match(item.text, / 31% /);
  assert.match(item.tooltip, /Claude is limiting usage checks\. Trying again in 10m\./);
  apiStatus = 200;
  apiHeaders = {};

  // Limits reported but none with a readable percentage: not a reading.
  apiBody = JSON.stringify({ seven_day: { utilization: 29.0, resets_at: future } });
  item = freshStart({});
  apiBody = '{"five_hour":{"utilization":"12"},"seven_day":{"used":3}}';
  refresh();
  assert.match(item.text, / 29% /, `unreadable limits: number must stay, got "${item.text}"`);
  assert.match(item.tooltip, NO_DATA);

  // A terminal session can re-stamp an old number: within one window usage only rises.
  const reset = Math.floor(now()) + 3 * 3600;
  apiStatus = 200;
  apiBody = JSON.stringify({ seven_day: { utilization: 11.0, resets_at: new Date(reset * 1000).toISOString() } });
  fs.rmSync(dataFile, { force: true });
  const api = {};
  freshStart(api);
  apiStatus = 503;
  const terminal = (used_percentage, resets_at) => {
    const state = { lastReading: { ...api.lastReading, at: Date.now() - 2 * HOUR } };
    return fromData({ seven_day: { used_percentage, resets_at } }, state);
  };
  item = terminal(2, reset + 30);
  assert.match(item.text, /W: .* 11% /, `outdated file: got "${item.text}"`);
  assert.match(item.tooltip, /Last updated 2h 0m ago/);
  assert.match(item.tooltip, /Usage check failed \(HTTP 503\)\./);
  assert.match(terminal(12, reset).text, /W: .* 12% /);
  assert.match(terminal(2, reset + 7 * 86400).text, /W: .* 2% /, "a new week starts low");
  fs.unlinkSync(dataFile);

  ctx.subscriptions.forEach((d) => d.dispose());
  console.log("selftest: all checks passed");
  process.exit(0);
}

main().catch((err) => {
  console.error(err.message);
  console.error("--- extension log ---\n" + logs.join("\n"));
  process.exit(1);
});
