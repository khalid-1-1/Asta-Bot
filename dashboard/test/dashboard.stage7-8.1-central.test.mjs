/**
 * dashboard/test/dashboard.stage7-8.1-central.test.mjs
 * -----------------------------------------------------------------------
 * Stage 7-8.1 - Central Dashboard Migration. Real end-to-end path, nothing
 * about the dashboard/supervisor path is mocked:
 *
 *   HTTP client -> REAL dashboard/server.js (central mode, ONE instance)
 *     -> REAL in-process Supervisor client -> REAL AccountManager
 *     -> DASH_QUERY / DASH_REPLY over REAL forked processes
 *     -> scripts/__fixtures__/fake-worker.mjs (stands in for main.js - no
 *        Baileys / network in the sandbox; it answers DASH_QUERY through the
 *        REAL core/account/dashboardRpc.js handler)
 *
 * Covers the 15 items of the Stage 7-8.1 checklist (numbers in the labels).
 * Dashboard state goes to a throw-away DASHBOARD_DATA_DIR, never dashboard/data.
 *
 * Run: node dashboard/test/dashboard.stage7-8.1-central.test.mjs
 */
import fs from "fs";
import os from "os";
import net from "net";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..", "..");

// ---- environment (must be set BEFORE the imports below) -----------------
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "asta-central-"));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-central-data-"));

async function freePort() {
    return new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const USERNAME = "central-admin";
const PASSWORD = "Central-Pass-123!";

Object.assign(process.env, {
    DASHBOARD_ENABLED: "true",
    DASHBOARD_HOST: "127.0.0.1",
    DASHBOARD_PORT: String(PORT),
    DASHBOARD_DATA_DIR: dataDir,
    DASHBOARD_ADMIN_USER: USERNAME,
    DASHBOARD_ADMIN_PASSWORD: PASSWORD,
    DASHBOARD_ACTION_RATE_MAX: "500",
    DASHBOARD_WORKER_TIMEOUT_MS: "1500",
    NODE_ENV: "production",
    FAKE_WORKER_CONNECT: "1",
    FAKE_WORKER_PAIRING_WAIT: "acc_a,acc_bb",
    FAKE_WORKER_DASH_HANG: "acc_hang",
    FAKE_WORKER_CRASH_ON_QUERY: "acc_crash",
    FAKE_WORKER_DASH_ERROR: "acc_err",
});
delete process.env.SUPERVISOR_SOCKET_PATH;

const { AccountManager } = await import("../../core/account/AccountManager.js");
const { ControlServer } = await import("../../core/account/ControlServer.js");
const { CentralDashboard } = await import("../../core/CentralDashboard.js");
const { createSupervisorClient } = await import("../lib/supervisor-client.js");
const serverModule = await import("../server.js");

const results = [];
function record(name, pass, notes = "") {
    results.push({ name, pass });
    console.log(`${pass ? "PASS" : "FAIL"} - ${name}${notes ? " :: " + notes : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 10000, step = 100) {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (await fn()) return true; } catch (e) { /* keep polling */ } await sleep(step); }
    return false;
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }
function portOpen(port) {
    return new Promise((resolve) => {
        const s = net.connect({ port, host: "127.0.0.1" });
        s.once("connect", () => { s.destroy(); resolve(true); });
        s.once("error", () => resolve(false));
    });
}

// After a Dashboard restart the client's pooled keep-alive socket points at the
// old (closed) server; browsers transparently retry that, so do the same here.
async function fetchRetry(url, init) {
    try { return await fetch(url, init); } catch (e) { await sleep(150); return fetch(url, init); }
}
async function http(method, pathname, { cookie, csrf, body } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers["X-CSRF-Token"] = csrf;
    const res = await fetchRetry(`${BASE}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = null;
    const text = await res.text();
    try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
    return { status: res.status, data, text, res };
}
async function login(username, password) {
    const res = await fetchRetry(`${BASE}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
    const data = await res.json();
    return { status: res.status, cookie: (res.headers.get("set-cookie") || "").split(";")[0], csrf: data.csrfToken, data };
}

const fakeWorker = path.join(ROOT, "scripts", "__fixtures__", "fake-worker.mjs");
const manager = new AccountManager({ projectRoot: tmpRoot, workerEntry: fakeWorker, stopTimeoutMs: 1500, maxRestartAttempts: 5 });
const central = new CentralDashboard({
    accountManager: manager,
    logger: { info() {}, warn() {}, error(m) { console.log("  [central error]", m); }, success() {} },
    restartDelayMs: 100,
});

async function main() {
    await manager.init();
    const IDS = ["acc_a", "acc_bb", "acc_ccc", "acc_crash", "acc_hang", "acc_err"];
    for (const id of IDS) await manager.createAccount(id);

    // Start order matches index.js: the ONE Dashboard first, then Workers.
    const started = await central.start();
    record("[1] Central Dashboard starts and binds the ONE configured port", started.started === true && started.port === PORT, JSON.stringify(started));
    for (const id of IDS) await manager.startAccount(id);
    const up = (id) => ["connected", "pairing"].includes(manager.getAccount(id).worker?.status);
    const allUp = await waitFor(() => IDS.every(up), 15000);
    record("Workers boot (all six connected)", allUp);

    // [1b] starting twice never creates a second server
    const again = await central.start();
    const sameServer = serverModule.startDashboard(null, { supervisor: central.client }) === central._server;
    record("[1] Dashboard starts ONCE - a second start() / startDashboard() reuses the same server", again.started && again.port === PORT && sameServer);

    // [2] no per-worker dashboards
    const otherPorts = [];
    for (let p = PORT + 1; p <= PORT + 8; p++) if (await portOpen(p)) otherPorts.push(p);
    record("[2] Six running accounts create NO extra dashboard ports", otherPorts.length === 0, otherPorts.join(","));
    const st = await (async () => { const s = await login(USERNAME, PASSWORD); return s; })();
    record("Login works on the central Dashboard", st.status === 200 && !!st.cookie && !!st.csrf);
    const auth = { cookie: st.cookie, csrf: st.csrf };

    const mode = await http("GET", "/api/status?account=acc_a", auth);
    record("Workers report they are supervised (ASTA_WORKER_MODE=supervised)", mode.data.status?.workerMode === "supervised");

    // [3] list multiple accounts
    {
        const r = await http("GET", "/api/accounts", auth);
        const ids = (r.data.accounts || []).map((a) => a.accountId);
        const a = (r.data.accounts || []).find((x) => x.accountId === "acc_a");
        record("[3] GET /api/accounts lists every account with a safe summary", r.status === 200 && IDS.every((i) => ids.includes(i)) && ["connected", "pairing"].includes(a?.summary?.connectionStatus) && a?.summary?.health && !("pid" in (a.worker || {})), `count=${ids.length}`);
        record("Account list contains no auth/session/secret fields", !/auth|creds|noise|secret|session/i.test(JSON.stringify(r.data).replace(/sessionTtl/g, "")));
    }

    // [4] [5] query A and B
    {
        const a = await http("GET", "/api/stats?account=acc_a", auth);
        const b = await http("GET", "/api/stats?account=acc_bb", auth);
        record("[4] Dashboard queries Worker A (its own data comes back)", a.status === 200 && a.data.stats?.accountId === "acc_a" && a.data.stats.totalCommands === 50);
        record("[5] Dashboard queries Worker B (different data, not A's)", b.status === 200 && b.data.stats?.accountId === "acc_bb" && b.data.stats.totalCommands === 60);
        const pa = await http("GET", "/api/plugins?account=acc_a", auth);
        const pb = await http("GET", "/api/plugins?account=acc_bb", auth);
        record("Plugin lists are per account", pa.data.plugins?.[0]?.command === "cmd_acc_a" && pb.data.plugins?.[0]?.command === "cmd_acc_bb");
        const dis = await http("POST", "/api/plugins/disable?account=acc_a", { ...auth, body: { plugin: "cmd_acc_a" } });
        const pa2 = await http("GET", "/api/plugins?account=acc_a", auth);
        const pb2 = await http("GET", "/api/plugins?account=acc_bb", auth);
        record("Disabling a plugin on A does not touch B", dis.status === 200 && pa2.data.plugins[0].disabled === true && pb2.data.plugins[0].disabled === false);
    }

    // mutation without an account when several exist
    {
        const r = await http("POST", "/api/plugins/disable", { ...auth, body: { plugin: "cmd_acc_a" } });
        record("Mutations require an explicit account when several exist (400)", r.status === 400 && /account is required/.test(r.data.error));
    }

    // [7] pairing isolation
    {
        const before = await http("GET", "/api/accounts", auth);
        const pairA = await http("POST", "/api/accounts/acc_a/pair", { ...auth, body: { phoneNumber: "201000000001" } });
        await sleep(400);
        const after = await http("GET", "/api/accounts", auth);
        const A = after.data.accounts.find((x) => x.accountId === "acc_a");
        const B = after.data.accounts.find((x) => x.accountId === "acc_bb");
        const wasWaiting = before.data.accounts.find((x) => x.accountId === "acc_bb")?.worker?.pairing?.state === "waiting";
        record("[7] Pairing is account-specific: A gets its own code, B stays untouched", pairA.status === 200 && A.worker.pairing.code === "CODE-acc_a" && wasWaiting && B.worker.pairing.state === "waiting" && !B.worker.pairing.code, `A=${A.worker.pairing.state} B=${B.worker.pairing.state}`);
    }

    // logs: isolation + redaction (§17)
    {
        for (const [id, marker] of [["acc_a", "secretA-line"], ["acc_bb", "secretB-line"]]) {
            fs.writeFileSync(path.join(tmpRoot, "accounts", id, "data", "History.txt"), `[2026-09-19T10:00:00.000Z] CMD: ${marker} password=hunter2 token: abcdef123456\n`);
        }
        const la = await http("GET", "/api/logs?account=acc_a", auth);
        const lb = await http("GET", "/api/logs?account=acc_bb", auth);
        record("[10] Logs are per account (A never sees B's lines)", la.status === 200 && la.text.includes("secretA-line") && !la.text.includes("secretB-line") && lb.text.includes("secretB-line") && !lb.text.includes("secretA-line"));
        record("Logs never expose secrets (password/token values redacted)", !la.text.includes("hunter2") && !la.text.includes("abcdef123456") && la.text.includes("[redacted]"));
        record("No absolute filesystem path in log/API responses", !la.text.includes(tmpRoot));
    }

    // [9] authorization + [10] IDOR
    {
        const noSession = await http("GET", "/api/stats?account=acc_a");
        record("[9] No session -> 401", noSession.status === 401);
        const noCsrf = await http("POST", "/api/plugins/disable?account=acc_a", { cookie: auth.cookie, body: { plugin: "cmd_acc_a" } });
        record("[9] Mutation without CSRF token -> 403", noCsrf.status === 403);
        await fetch(`${BASE}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "pending-user", password: "Pending-Pass-123!" }) });
        const pend = await login("pending-user", "Pending-Pass-123!");
        const p1 = await http("GET", "/api/stats?account=acc_a", { cookie: pend.cookie, csrf: pend.csrf });
        const p2 = await http("GET", "/api/status?account=acc_a", { cookie: pend.cookie, csrf: pend.csrf });
        const p3 = await http("GET", "/api/accounts", { cookie: pend.cookie, csrf: pend.csrf });
        const p4 = await http("POST", "/api/accounts/acc_a/restart", { cookie: pend.cookie, csrf: pend.csrf });
        record("[9] A role without permissions cannot read/modify any account (403 on stats/status/accounts/restart)", [p1, p2, p3, p4].every((r) => r.status === 403), [p1, p2, p3, p4].map((r) => r.status).join(","));

        const trav = await http("GET", "/api/logs?account=../../etc/passwd", auth);
        const trav2 = await http("GET", "/api/logs?account=%2e%2e%2f%2e%2e%2fetc", auth);
        const unknown = await http("GET", "/api/stats?account=acc_nope", auth);
        record("[10] IDOR/path traversal: malformed account id -> 400, unknown id -> 404 (no filesystem access)", trav.status === 400 && trav2.status === 400 && unknown.status === 404 && !unknown.text.includes(tmpRoot), `${trav.status}/${trav2.status}/${unknown.status}`);
        const badRoute = await http("GET", "/api/accounts/..%2f..%2fetc/status", auth);
        record("[10] Traversal in the /api/accounts/:id route is rejected", badRoute.status === 400 || badRoute.status === 404);

        // backup ownership
        const bk = await http("POST", "/api/backups?account=acc_a", { ...auth, body: { name: "central-test" } });
        const bkId = bk.data.manifest?.id;
        const cross = await http("POST", "/api/backups/restore?account=acc_bb", { ...auth, body: { id: bkId } });
        const own = await http("POST", "/api/backups/restore?account=acc_a", { ...auth, body: { id: bkId } });
        record("[10] A backup taken from account A cannot be restored onto account B (400); onto A it works", bk.status === 200 && !!bkId && cross.status === 400 && /different account/.test(cross.data.error) && own.status === 200, `${bk.status}/${cross.status}/${own.status}`);
    }

    // errors are safe (§18)
    {
        const e = await http("GET", "/api/stats?account=acc_err", auth);
        record("[§18] A Worker-side error is returned as a generic 5xx without path or stack", e.status >= 500 && !e.text.includes("/home/secret") && !e.text.includes("ENOENT") && !e.text.includes("at "), `${e.status} ${e.data.error}`);
        const off = await http("POST", "/api/accounts/acc_err/stop", auth);
        await waitFor(() => manager.getAccount("acc_err").worker?.status === "offline", 8000);
        const offline = await http("GET", "/api/stats?account=acc_err", auth);
        const offStatus = await http("GET", "/api/status?account=acc_err", auth);
        record("[§18] Offline account -> clear 409 \"Account offline\"; /api/status shows offline as a state (200)", offline.status === 409 && offline.data.error === "Account offline" && offStatus.status === 200 && offStatus.data.status.online === false, `${off.status}/${offline.status}/${offStatus.status}`);
        const logsOffline = await http("GET", "/api/logs?account=acc_err", auth);
        record("Logs of an offline account are still readable", logsOffline.status === 200);
    }

    // [11] timeout
    {
        const t0 = Date.now();
        const hang = await http("GET", "/api/stats?account=acc_hang", auth);
        const dt = Date.now() - t0;
        const stillAlive = await http("GET", "/api/stats?account=acc_a", auth);
        record("[11] A Worker that never answers -> 504 within the timeout, never hangs", hang.status === 504 && hang.data.error === "Request timeout" && dt < 4000, `${hang.status} in ${dt}ms`);
        record("[11] ...and the Dashboard + other accounts keep serving", stillAlive.status === 200);
        const hs = await http("GET", "/api/status?account=acc_hang", auth);
        record("[11] /api/status for the hung account degrades to offline instead of erroring", hs.status === 200 && hs.data.status.online === false);
    }

    // [6] worker failure isolation
    {
        const pidsBefore = Object.fromEntries(["acc_a", "acc_bb", "acc_ccc"].map((id) => [id, manager.getAccount(id).worker.pid]));
        const crashPid = manager.getAccount("acc_crash").worker.pid;
        const c = await http("GET", "/api/stats?account=acc_crash", auth);
        record("[6] Worker crash mid-request -> clean 503 \"Worker unavailable\" (Dashboard survives)", c.status === 503 && c.data.error === "Worker unavailable", `${c.status} ${c.data.error}`);
        const b = await http("GET", "/api/stats?account=acc_bb", auth);
        const cc = await http("GET", "/api/stats?account=acc_ccc", auth);
        const health = await fetch(`${BASE}/system/health`);
        const restarted = await waitFor(() => { const w = manager.getAccount("acc_crash").worker; return w.pid && w.pid !== crashPid && alive(w.pid); }, 12000);
        const pidsAfter = Object.fromEntries(["acc_a", "acc_bb", "acc_ccc"].map((id) => [id, manager.getAccount(id).worker.pid]));
        record("[6] Worker A crash does NOT affect Worker B/C or the Dashboard", b.status === 200 && cc.status === 200 && health.status === 200 && JSON.stringify(pidsBefore) === JSON.stringify(pidsAfter));
        record("[6] Supervisor restarts ONLY the crashed Worker", restarted && manager.getAccount("acc_crash").worker.restartCount >= 1 && manager.getAccount("acc_bb").worker.restartCount === 0);
    }

    // notifications from workers
    {
        const rl = await http("POST", "/api/plugins/reload?account=acc_ccc", { ...auth, body: {} });
        await sleep(300);
        const n = await http("GET", "/api/notifications", auth);
        record("Worker notifications (DASH_NOTIFY) reach the ONE central queue, tagged with the account", rl.status === 200 && (n.data.items || []).some((i) => i.text.includes("[acc_ccc]") && i.text.includes("fake reload done")));
    }

    // [12] supervisor communication - dashboard actions + socket op parity
    {
        const restart = await http("POST", "/api/system/restart?account=acc_bb", auth);
        const oldPid = manager.getAccount("acc_ccc").worker.pid;
        record("[12] /api/system/restart is a Supervisor action (200)", restart.status === 200 && restart.data.accountId === "acc_bb");
        const back = await waitFor(() => ["connected", "pairing"].includes(manager.getAccount("acc_bb").worker?.status) && manager.getAccount("acc_bb").worker.pid !== undefined, 12000);
        record("[12] ...and only that account's Worker restarted", back && manager.getAccount("acc_ccc").worker.pid === oldPid);
        const ctl = new ControlServer({ accountManager: manager, socketPath: path.join(tmpRoot, "database", "supervisor.sock") });
        await ctl.start();
        const sock = createSupervisorClient({ socketPath: ctl.socketPath });
        const viaSocket = await sock.queryWorker("acc_a", "getStats");
        const viaProc = await central.client.queryWorker("acc_a", "getStats");
        const badMethod = await sock.queryWorker("acc_a", "getPlugins").then(() => null, (e) => e);
        record("[12] Socket control layer and in-process client share one query path (same result)", viaSocket.accountId === "acc_a" && JSON.stringify(viaSocket) === JSON.stringify(viaProc));
        record("[12] A method outside the allow-list is refused (getPlugins / arbitrary names)", badMethod && badMethod.code === "BAD_REQUEST");
        await ctl.stop();
    }

    // [8] deletion
    {
        const created = await http("POST", "/api/accounts", { ...auth, body: { accountId: "acc_del" } });
        const dir = path.join(tmpRoot, "accounts", "acc_del");
        const start = await http("POST", "/api/accounts/acc_del/start", auth);
        await waitFor(() => manager.getAccount("acc_del").worker?.status === "connected", 8000);
        const delPid = manager.getAccount("acc_del").worker.pid;
        const del = await http("DELETE", "/api/accounts/acc_del", auth);
        const list = await http("GET", "/api/accounts", auth);
        const gone = await http("GET", "/api/stats?account=acc_del", auth);
        const other = await http("GET", "/api/stats?account=acc_a", auth);
        record("[8] Delete: worker stopped first, data removed, registry updated, others untouched", created.status === 201 && start.status === 200 && del.status === 200 && !alive(delPid) && !fs.existsSync(dir) && !list.data.accounts.some((a) => a.accountId === "acc_del") && gone.status === 404 && other.status === 200);
        const reg = JSON.parse(fs.readFileSync(path.join(tmpRoot, "database", "accounts.json"), "utf8"));
        record("[8] Registry stays valid JSON and no longer lists the deleted account", !JSON.stringify(reg).includes("acc_del"));
    }

    // [13] central dashboard restart
    {
        const pids = Object.fromEntries(["acc_a", "acc_bb", "acc_ccc"].map((id) => [id, manager.getAccount(id).worker.pid]));
        const r = await central.restart();
        const relog = await login(USERNAME, PASSWORD);
        const s = await http("GET", "/api/stats?account=acc_a", { cookie: relog.cookie, csrf: relog.csrf });
        const same = Object.entries(pids).every(([id, pid]) => manager.getAccount(id).worker.pid === pid);
        record("[13] Central Dashboard restarts in place; Workers are untouched; queries work again", r.started && r.port === PORT && s.status === 200 && same);
    }

    // [15] VPS configuration
    {
        const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
        const svc = read("deploy/asta-bot.service");
        const caddy = read("deploy/Caddyfile.example");
        const nginx = read("deploy/nginx.conf.example");
        const eco = read("ecosystem.config.cjs");
        const envEx = read(".env.example");
        const noAndroid = [svc, caddy, nginx, eco, envEx].every((t) => !t.includes("/storage/emulated/0"));
        const proxyPorts = [...(caddy + nginx).matchAll(/127\.0\.0\.1:(\d+)/g)].map((m) => m[1]);
        record("[15] Deployment files use no Android paths; proxies point at ONE dashboard port", noAndroid && proxyPorts.length > 0 && new Set(proxyPorts).size === 1, [...new Set(proxyPorts)].join(","));
        record("[15] systemd unit runs ONE process (index.js) with NODE_ENV=production", /ExecStart=.*index\.js/.test(svc) && /NODE_ENV=production/.test(svc));
        const ecoApps = (eco.match(/name:\s*['"]/g) || []).length;
        record("[15] PM2 config starts a single app (Supervisor -> Dashboard -> Workers)", ecoApps === 1 && /index\.js/.test(eco) && /NODE_ENV:\s*'production'/.test(eco));
        const { loadConfig } = await import("../lib/config.js");
        record("[15] Dashboard host/port come from config (env), default host is loopback", loadConfig().port === PORT && loadConfig().host === "127.0.0.1");
    }

    // [14] graceful shutdown
    {
        const pids = manager.listAccounts().filter((a) => a.worker?.pid).map((a) => a.worker.pid);
        await central.stop();
        const dashDown = !(await portOpen(PORT));
        await manager.stopAll();
        await sleep(300);
        const allDead = pids.every((pid) => !alive(pid));
        record("[14] Shutdown: Dashboard stops accepting connections, then every Worker exits", dashDown && allDead && !central.isRunning(), `pids=${pids.length}`);
    }
}

let fatal = null;
try { await main(); } catch (e) { fatal = e; console.log("FATAL:", e?.stack || e); }
try { await central.stop(); await manager.stopAll(); } catch (e) { /* cleanup */ }
const failed = results.filter((r) => !r.pass).length + (fatal ? 1 : 0);
console.log(`\n${results.length - results.filter((r) => !r.pass).length}/${results.length} passed${fatal ? " (aborted by an exception)" : ""}.`);
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
process.exit(failed ? 1 : 0);
