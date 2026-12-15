import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(here, rel), "utf8");

let passed = 0;
let failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);

function makeEnv({ fetchImpl, pathname = "/plugins", hidden = false } = {}) {
  const intervals = [];
  const listeners = {};
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, { id, textContent: "", style: {}, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } });
    return elements.get(id);
  };
  const doc = {
    hidden,
    body: { _html: "", set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; } },
    getElementById: (id) => el(id),
    querySelectorAll: (sel) => (sel === "[data-uptime-live]" ? [...elements.values()].filter((e) => e.live) : []),
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  };
  const location = { pathname, search: "", href: "" };
  const win = { location, AstaI18n: { extend() {}, get: () => "ar", t: (k) => k }, scrollY: 0, scrollTo() {}, addEventListener() {} };
  const ctx = {
    window: win, document: doc, location, console, setTimeout, clearTimeout,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: fetchImpl,
    URLSearchParams, encodeURIComponent, Promise, Date, Math, Number, String, JSON, Array, Object, Error, requestAnimationFrame: (f) => f(),
    t: (k) => k,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const src = read("public/app.js") + "\nthis.__exports = { requireAuth, fmtUptime, tickUptime, pollWhileVisible, applyStatusToShell, startShellPoll, getUptimeBase: () => uptimeBase };";
  vm.runInContext(src, ctx, { filename: "app.js" });
  return { ctx, doc, location, intervals, listeners, el, api: ctx.__exports };
}

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const ME = { username: "khaled", role: "owner", roleLabel: "Owner", csrfToken: "c", permissions: [] };

test("the Stage 10 label is gone from the sidebar and nothing else was removed from it", () => {
  const app = read("public/app.js");
  assert.ok(!app.includes("Stage 10</div>") && !app.includes("sidebar-foot"));
  assert.ok(app.includes('<div class="sidebar-scroll">${navHtml}</div>'));
});

test("auth check: a network error or a server error is retried and never sends the user to the login page (the old 'back to the first tab' bounce)", async () => {
  let calls = 0;
  const env = makeEnv({ fetchImpl: async () => { calls++; if (calls < 3) throw new Error("network down"); return json(200, ME); } });
  const me = await env.api.requireAuth();
  assert.strictEqual(me.username, "khaled");
  assert.strictEqual(calls, 3);
  assert.strictEqual(env.location.href, "", "no redirect happened");

  let c2 = 0;
  const env2 = makeEnv({ fetchImpl: async () => { c2++; return c2 < 2 ? json(500, { error: "boom" }) : json(200, ME); } });
  assert.strictEqual((await env2.api.requireAuth()).role, "owner");
  assert.strictEqual(env2.location.href, "");
});

test("auth check: when the server stays unreachable the page shows a retry box and still does not redirect", async () => {
  const env = makeEnv({ fetchImpl: async () => { throw new Error("down"); } });
  await assert.rejects(() => env.api.requireAuth());
  assert.strictEqual(env.location.href, "");
  assert.ok(env.doc.body.innerHTML.includes("authRetryBtn") && env.doc.body.innerHTML.includes("authCheckFailed"));
});

test("auth check: a real 401 goes to the login page and remembers the page you were on", async () => {
  const env = makeEnv({ pathname: "/plugins", fetchImpl: async () => json(401, { error: "no" }) });
  await assert.rejects(() => env.api.requireAuth(), /Unauthorized/);
  assert.strictEqual(env.location.href, "/login?next=%2Fplugins");
  const home = makeEnv({ pathname: "/", fetchImpl: async () => json(401, {}) });
  await assert.rejects(() => home.api.requireAuth());
  assert.strictEqual(home.location.href, "/login");
});

test("auth check: pending users are still sent to the account page", async () => {
  const env = makeEnv({ pathname: "/plugins", fetchImpl: async () => json(200, { ...ME, role: "pending" }) });
  await assert.rejects(() => env.api.requireAuth(), /Pending approval/);
  assert.strictEqual(env.location.href, "/account");
});

test("login page: after signing in you go back to the page you came from, but only to a safe local path of your own area", () => {
  const login = read("public/login.html");
  const m = login.match(/var home = data\.home \|\| "\/";\n\s+var next = [^\n]+\n\s+var safe = ([^\n]+);/);
  assert.ok(m, "next handling present");
  const decide = new Function("home", "next", `var safe = ${m[1]}; return safe ? next : home;`);
  assert.strictEqual(decide("/", "/plugins"), "/plugins");
  assert.strictEqual(decide("/", "/developers"), "/developers");
  assert.strictEqual(decide("/", null), "/");
  assert.strictEqual(decide("/", "//evil.com"), "/");
  assert.strictEqual(decide("/", "https://evil.com"), "/");
  assert.strictEqual(decide("/", "/login"), "/");
  assert.strictEqual(decide("/", "/my/bot"), "/", "an operator is never sent to the user area");
  assert.strictEqual(decide("/my", "/my/bot"), "/my/bot");
  assert.strictEqual(decide("/my", "/plugins"), "/my", "a user is never sent to operator pages");
  assert.strictEqual(decide("/", "/a?x=1"), "/", "no query strings or odd characters");
  assert.strictEqual(decide("/", "/a\\evil"), "/");
});

test("uptime: formatting always shows seconds, including for days", () => {
  const { api } = makeEnv({ fetchImpl: async () => json(200, ME) });
  assert.strictEqual(api.fmtUptime(65), "1m 5s");
  assert.strictEqual(api.fmtUptime(3725), "1h 2m 5s");
  assert.strictEqual(api.fmtUptime(2 * 86400 + 3 * 3600 + 4 * 60 + 9), "2d 3h 4m 9s");
  assert.strictEqual(api.fmtUptime(null), "-");
});

test("uptime ticks every second between server updates, and the server value only corrects it", () => {
  const env = makeEnv({ fetchImpl: async () => json(200, ME) });
  const realNow = Date.now;
  let now = 1_000_000;
  env.ctx.Date = class extends Date { static now() { return now; } };
  const dot = env.el("statusDot"); dot.className = "";
  env.el("statusText"); const top = env.el("uptimeText"); env.el("connText"); env.el("offlineBanner").querySelector = () => ({ textContent: "" }); env.el("offlineBanner").dataset = {};
  const card = { textContent: "", live: true };
  env.doc.querySelectorAll = (sel) => (sel === "[data-uptime-live]" ? [card] : []);
  env.api.applyStatusToShell({ online: true, uptimeSeconds: 100 }, { connectionStatus: "connected" });
  assert.strictEqual(top.textContent, "1m 40s");
  now += 1000;
  env.api.tickUptime();
  assert.strictEqual(top.textContent, "1m 41s");
  assert.strictEqual(card.textContent, "1m 41s", "the overview card ticks too");
  now += 3000;
  env.api.tickUptime();
  assert.strictEqual(top.textContent, "1m 44s");
  env.api.applyStatusToShell({ online: true, uptimeSeconds: 104 }, null);
  assert.strictEqual(top.textContent, "1m 44s", "a server update that agrees causes no visible jump");
  now += 5000;
  env.api.applyStatusToShell({ online: false, uptimeSeconds: 0 }, null);
  now += 5000;
  env.api.tickUptime();
  assert.strictEqual(top.textContent, "0m 0s", "an offline bot does not keep counting");
  Date.now = realNow;
});

test("polling: the shell polls every 5s and ticks every 1s, both only while the tab is visible; the slow pages poll only while visible too", () => {
  const env = makeEnv({ fetchImpl: async () => json(200, ME) });
  let polled = 0;
  const timer = env.api.pollWhileVisible(() => { polled++; }, 15000);
  assert.ok(timer);
  const fn = env.intervals.at(-1).fn;
  fn();
  assert.strictEqual(polled, 1);
  env.doc.hidden = true;
  fn(); fn();
  assert.strictEqual(polled, 1, "nothing runs while the tab is hidden");
  env.doc.hidden = false;
  env.listeners.visibilitychange.forEach((l) => l());
  assert.strictEqual(polled, 2, "coming back to the tab refreshes immediately");
  for (const page of ["index", "statistics", "alerts", "accounts"]) {
    const html = read(`public/${page}.html`);
    assert.ok(html.includes("pollWhileVisible("), page);
    assert.ok(!/pollTimer = setInterval\(/.test(html), `${page} no longer polls in the background`);
  }
  const app = read("public/app.js");
  assert.ok(app.includes("shellPollTimer = pollWhileVisible(pollShell, 5000)") && app.includes("setInterval(() => { if (!document.hidden) tickUptime(); }, 1000)"));
});

test("overview page: the uptime card is the live one", () => {
  const html = read("public/index.html");
  assert.ok(html.includes("data-uptime-live"));
});

for (const [name, fn] of queue) {
  try {
    await fn();
    passed++;
    console.log(`PASS - ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL - ${name}: ${e?.stack || e}`);
  }
}
console.log(`\nshell self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
