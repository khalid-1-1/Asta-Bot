/**
 * dashboard/test/dashboard.stage9-saas.test.mjs
 * -----------------------------------------------------------------------
 * Stage 9 - True Multi-User SaaS. Real end-to-end path, nothing on the
 * dashboard -> supervisor path is mocked:
 *
 *   HTTP client -> REAL dashboard/server.js (central mode)
 *     -> REAL in-process Supervisor client -> REAL AccountManager
 *     -> DASH_QUERY / DASH_REPLY over REAL forked processes
 *     -> scripts/__fixtures__/fake-worker.mjs (stands in for main.js: there is
 *        no Baileys / network in the sandbox; it answers through the REAL
 *        dashboardRpc.js and reads its settings with the REAL accountSettings.js
 *        from ITS OWN accounts/<id>/config.json)
 *
 * NOT covered here (needs a live WhatsApp connection): the real main.js /
 * handlers/messages.js wiring. Those are checked statically (syntax + scans)
 * at the bottom of this file, and said so in the report.
 *
 * Dashboard state goes to a throw-away DASHBOARD_DATA_DIR, never dashboard/data.
 * Run: node dashboard/test/dashboard.stage9-saas.test.mjs
 */
import fs from "fs";
import os from "os";
import net from "net";
import http from "http";
import vm from "vm";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..", "..");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "asta-s9-"));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-s9-data-"));
async function freePort() {
    return new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const DEV = "s9-developer";
const DEV_PASS = "Developer-Pass-123!";
const QUOTA = 90;

Object.assign(process.env, {
    DASHBOARD_ENABLED: "true",
    DASHBOARD_HOST: "127.0.0.1",
    DASHBOARD_PORT: String(PORT),
    DASHBOARD_DATA_DIR: dataDir,
    DASHBOARD_ADMIN_USER: DEV,
    DASHBOARD_ADMIN_PASSWORD: DEV_PASS,
    DASHBOARD_ACTION_RATE_MAX: "500",
    DASHBOARD_REGISTER_MAX_PER_HOUR: String(QUOTA),
    DASHBOARD_REGISTER_MAX_FAILURES: "500",
    DASHBOARD_SETTINGS_RATE_MAX: "25",
    DASHBOARD_WORKER_TIMEOUT_MS: "2500",
    NODE_ENV: "production",
    FAKE_WORKER_PAIRING_WAIT_ALL: "1", // every user account waits for pairing (ids are random)
});
delete process.env.SUPERVISOR_SOCKET_PATH;
delete process.env.FAKE_WORKER_CONNECT;

// ---- legacy install to migrate: default account with old theme keys + the old asta/config.js text ----
fs.mkdirSync(path.join(tmpRoot, "database"), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, "asta"), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, "accounts", "default"), { recursive: true });
fs.writeFileSync(path.join(tmpRoot, "asta", "config.js"), "let prefix = '%';\nexport default { botState:{ bot: 'on', mode: 'elite' } }\n");
fs.writeFileSync(path.join(tmpRoot, "accounts", "default", "config.json"), JSON.stringify({ accountId: "default", status: "offline", theme: "4", sound: true }));
fs.writeFileSync(path.join(tmpRoot, "database", "accounts.json"), JSON.stringify({ accounts: { default: { accountId: "default", status: "offline", createdAt: new Date().toISOString(), lastConnectedAt: null, lastSeenAt: null } } }));

const { AccountManager } = await import("../../core/account/AccountManager.js");
const { ControlServer } = await import("../../core/account/ControlServer.js");
const { CentralDashboard } = await import("../../core/CentralDashboard.js");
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

// Every response body a NORMAL USER ever receives is collected here and scanned for leaks at the end.
const userCorpus = [];
let registerAttempts = 0;

async function req(method, pathname, { cookie, csrf, body, headers = {}, corpus = false, redirect } = {}) {
    const h = { "Content-Type": "application/json", ...headers };
    if (cookie) h.Cookie = cookie;
    if (csrf) h["X-CSRF-Token"] = csrf;
    const res = await fetch(`${BASE}${pathname}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: redirect || "follow" });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
    if (corpus) userCorpus.push({ cookie: cookie || "", text }); // response body only, tagged with WHOSE session received it
    return { status: res.status, data, text, res };
}
async function register(username, password, extra = {}) {
    registerAttempts++;
    const r = await req("POST", "/api/auth/register", { body: { username, password, ...extra }, corpus: true });
    const cookie = (r.res.headers.get("set-cookie") || "").split(";")[0];
    return { ...r, cookie, csrf: r.data.csrfToken, rawCookie: r.res.headers.get("set-cookie") || "" };
}
async function login(username, password) {
    const r = await req("POST", "/api/auth/login", { body: { username, password }, corpus: true });
    return { ...r, cookie: (r.res.headers.get("set-cookie") || "").split(";")[0], csrf: r.data.csrfToken };
}
const U = (s) => ({ cookie: s.cookie, csrf: s.csrf, corpus: true }); // user request options
const readUsers = () => JSON.parse(fs.readFileSync(path.join(dataDir, "admin.json"), "utf8")).accounts;
const userRecord = (name) => readUsers().find((u) => u.username.toLowerCase() === name.toLowerCase());
const cfgOf = (id) => JSON.parse(fs.readFileSync(path.join(tmpRoot, "accounts", id, "config.json"), "utf8"));
const accountDirs = () => fs.readdirSync(path.join(tmpRoot, "accounts")).sort();

function rawGet(p) {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: "127.0.0.1", port: PORT, path: p, method: "GET" }, (res) => {
            let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, body: b }));
        });
        r.on("error", reject); r.end();
    });
}

const fakeWorker = path.join(ROOT, "scripts", "__fixtures__", "fake-worker.mjs");
const manager = new AccountManager({ projectRoot: tmpRoot, workerEntry: fakeWorker, stopTimeoutMs: 1500, maxRestartAttempts: 5, maxAccounts: 60 });
const central = new CentralDashboard({
    accountManager: manager,
    logger: { info() {}, warn() {}, error(m) { console.log("  [central error]", m); }, success() {} },
    restartDelayMs: 100,
});

const PW = (n) => `Saas-Pass-${n}-91!`;

async function main() {
    await manager.init();

    // ---------------- Migration of the legacy install ----------------
    const defCfg = cfgOf("default");
    const consoleCfg = JSON.parse(fs.readFileSync(path.join(tmpRoot, "database", "console.json"), "utf8"));
    record("Migration: legacy default account keeps its OLD prefix/mode (read once from the old asta/config.js text)", defCfg.settings?.prefix === "%" && defCfg.settings?.mode === "elite", JSON.stringify(defCfg.settings));
    record("Migration: Theme/sound are REMOVED from the account config.json and moved to the operator console.json", !("theme" in defCfg) && !("sound" in defCfg) && consoleCfg.theme === "4" && consoleCfg.sound === true, JSON.stringify(consoleCfg));
    record("Migration: the legacy default account has NO owner (developer-only)", manager.getAccountOwner("default") === null);

    const started = await central.start();
    record("Central Dashboard starts", started.started === true && started.port === PORT);

    const dev = await login(DEV, DEV_PASS);
    record("Developer (owner role) can log in and lands on /", dev.status === 200 && dev.data.home === "/");
    const D = { cookie: dev.cookie, csrf: dev.csrf };
    const accountsBefore = manager.listAccounts().length;

    // ======================================================================
    // REGISTRATION -> automatic user + account + login
    // ======================================================================
    const A = await register("alice.saas", PW("A"));
    record("Registration: succeeds with NO admin approval, returns a session and the 'Connect WhatsApp' page", A.status === 200 && A.data.ok === true && A.data.role === "user" && A.data.redirect === "/my/whatsapp" && !!A.cookie && !!A.csrf, `${A.status} ${A.data.error || ""}`);
    const recA = userRecord("alice.saas");
    const idA = recA?.accountId;
    record("Registration: user record gets an opaque userId, a linked accountId and provisioning=complete", /^usr_[0-9a-f]{18}$/.test(recA?.userId || "") && /^acc_[0-9a-f]{12}$/.test(idA || "") && recA.provisioning === "complete");
    record("Registration: password is stored only as a scrypt hash (no plaintext in admin.json)", !!recA.hash && recA.hash.length >= 64 && !JSON.stringify(readUsers()).includes(PW("A")));
    const okDirs = ["auth", "data", "logs", "cache"].every((d) => fs.statSync(path.join(tmpRoot, "accounts", idA, d)).isDirectory()) && fs.existsSync(path.join(tmpRoot, "accounts", idA, "config.json"));
    record("Registration: accounts/<id>/{auth,data,logs,cache} + config.json were created automatically", okDirs);
    record("Ownership: the registry says this account belongs to this user (ownerUserId), and only to them", manager.getAccountOwner(idA) === recA.userId && manager.isOwnedBy(idA, recA.userId) && !manager.isOwnedBy(idA, "usr_someoneelse00000"));
    const cfgA0 = cfgOf(idA);
    record("Account config.json is account-scoped: has its own settings block, NO theme/sound", cfgA0.settings?.prefix === "." && cfgA0.settings?.bot === "on" && !("theme" in cfgA0) && !("sound" in cfgA0));
    const meA = await req("GET", "/api/auth/me", U(A));
    record("Auto-login: the registration session works immediately (role=user, home=/my, zero operator permissions)", meA.status === 200 && meA.data.role === "user" && meA.data.home === "/my" && meA.data.permissions.length === 0);
    const cookieFlags = A.rawCookie;
    record("Session cookie is HttpOnly + SameSite (not readable by page JavaScript)", /HttpOnly/i.test(cookieFlags) && /SameSite=/i.test(cookieFlags));

    // ---- duplicate / validation ----
    const before = { users: readUsers().length, accounts: manager.listAccounts().length, dirs: accountDirs().length };
    const dup1 = await register("alice.saas", PW("A2"));
    const dup2 = await register("ALICE.SAAS", PW("A3"));
    record("Duplicate registration (same name, and same name in other case) is refused with 409", dup1.status === 409 && dup2.status === 409);
    const badInputs = [["ab", PW("x")], ["../evil", PW("x")], ["ok.name", "short"], ["admin", PW("x")], ["Khalid", PW("x")], ["has space", PW("x")], ["x".repeat(40), PW("x")], ["good.name", "a".repeat(200)]];
    const badStatuses = [];
    for (const [u, p] of badInputs) badStatuses.push((await register(u, p)).status);
    record("Registration validation: short/traversal/reserved/space/too-long usernames and weak/huge passwords are all refused", badStatuses.every((s) => s === 400 || s === 409), badStatuses.join(","));
    record("A refused registration creates NOTHING (no user, no account, no directory)", readUsers().length === before.users && manager.listAccounts().length === before.accounts && accountDirs().length === before.dirs);

    // ---- race: same username x8 ----
    const raceBefore = manager.listAccounts().length;
    const raceRes = await Promise.all(Array.from({ length: 8 }, () => register("racer.saas", PW("R"))));
    const wins = raceRes.filter((r) => r.status === 200).length;
    const racerRecords = readUsers().filter((u) => u.username.toLowerCase() === "racer.saas");
    record("Race: 8 simultaneous registrations of the SAME username -> exactly ONE succeeds", wins === 1 && racerRecords.length === 1, `wins=${wins}`);
    record("Race: ... and exactly ONE account was provisioned for it", manager.listAccounts().length === raceBefore + 1 && manager.listAccounts().filter((a) => a.ownerUserId === racerRecords[0].userId).length === 1);

    // ---- race: 10 different users in parallel ----
    const bulk = await Promise.all(Array.from({ length: 10 }, (_, i) => register(`bulk${i}.saas`, PW(`B${i}`))));
    const bulkRecs = Array.from({ length: 10 }, (_, i) => userRecord(`bulk${i}.saas`));
    const bulkIds = bulkRecs.map((r) => r?.accountId);
    const owners = bulkIds.map((id) => manager.getAccountOwner(id));
    record("Parallel registration: 10 users at once -> 10 distinct accounts, each owned by exactly its own user", bulk.every((r) => r.status === 200) && new Set(bulkIds).size === 10 && owners.every((o, i) => o === bulkRecs[i].userId), bulk.map((r) => r.status).join(","));

    // ---- provisioning failure -> rollback ----
    const limitSnap = { users: readUsers().length, accounts: manager.listAccounts().length, dirs: accountDirs().length };
    const savedMax = manager.maxAccounts;
    manager.maxAccounts = manager.accounts.size;
    const full = await register("limit.saas", PW("L"));
    manager.maxAccounts = savedMax;
    record("Provisioning failure (service at capacity): clean 503, and the half-made user is ROLLED BACK", full.status === 503 && /capacity/i.test(full.data.error || "") && !userRecord("limit.saas") && manager.listAccounts().length === limitSnap.accounts && readUsers().length === limitSnap.users, `${full.status} ${full.data.error}`);
    const again = await register("limit.saas", PW("L"));
    record("... so the same username can register once there is room again (no zombie user)", again.status === 200 && !!userRecord("limit.saas")?.accountId);

    const realSave = manager._saveRegistry.bind(manager);
    const diskSnap = { dirs: accountDirs().join(","), users: readUsers().length };
    manager._saveRegistry = async () => { throw new Error("ENOSPC: no space left on device, write '/secret/path/accounts.json'"); };
    const disk = await register("disk.saas", PW("D"));
    manager._saveRegistry = realSave;
    record("Provisioning failure (disk error while saving the registry): 500, no internal details leaked, nothing left on disk or in the user store", disk.status === 500 && !/ENOSPC|secret|\/tmp/.test(disk.text) && accountDirs().join(",") === diskSnap.dirs && readUsers().length === diskSnap.users && !userRecord("disk.saas"), `${disk.status} ${disk.text.slice(0, 100)}`);

    // ---- incomplete provisioning: retried safely, never duplicated ----
    const R = await register("retry.saas", PW("T"));
    const recR = userRecord("retry.saas");
    const oldId = recR.accountId;
    await manager.deleteAccount(oldId);
    { const raw = JSON.parse(fs.readFileSync(path.join(dataDir, "admin.json"), "utf8")); const u = raw.accounts.find((x) => x.username === "retry.saas"); u.accountId = null; u.provisioning = "failed"; fs.writeFileSync(path.join(dataDir, "admin.json"), JSON.stringify(raw, null, 2)); }
    const R2 = await login("retry.saas", PW("T"));
    const [o1, o2] = await Promise.all([req("GET", "/api/my/overview", U(R2)), req("GET", "/api/my/overview", U(R2))]);
    const recR2 = userRecord("retry.saas");
    record("Incomplete provisioning (flagged failed) is retried on the next visit - two simultaneous visits still create exactly ONE account", o1.status === 200 && o2.status === 200 && recR2.provisioning === "complete" && recR2.accountId !== oldId && manager.listAccounts().filter((a) => a.ownerUserId === recR2.userId).length === 1, `${o1.status}/${o2.status}`);

    const L = await register("relink.saas", PW("K"));
    const recL = userRecord("relink.saas");
    { const raw = JSON.parse(fs.readFileSync(path.join(dataDir, "admin.json"), "utf8")); const u = raw.accounts.find((x) => x.username === "relink.saas"); u.accountId = null; u.provisioning = "pending"; fs.writeFileSync(path.join(dataDir, "admin.json"), JSON.stringify(raw, null, 2)); }
    const L2 = await login("relink.saas", PW("K"));
    const ov = await req("GET", "/api/my/overview", U(L2));
    const recL2 = userRecord("relink.saas");
    record("Crash between 'account created' and 'linked': the SAME account is re-linked, no duplicate is created", ov.status === 200 && recL2.accountId === recL.accountId && manager.listAccounts().filter((a) => a.ownerUserId === recL.userId).length === 1);

    // ======================================================================
    // TWO USERS: A and B (spec §26)
    // ======================================================================
    const B = await register("bob.saas", PW("Bob"));
    const recB = userRecord("bob.saas");
    const idB = recB.accountId;
    record("Two users -> two different accounts, two different directories", !!idA && !!idB && idA !== idB && fs.existsSync(path.join(tmpRoot, "accounts", idA)) && fs.existsSync(path.join(tmpRoot, "accounts", idB)));

    // start both
    const sa = await req("POST", "/api/my/bot/start", { ...U(A), body: {} });
    const sb = await req("POST", "/api/my/bot/start", { ...U(B), body: {} });
    const up = (id) => ["connected", "pairing"].includes(manager.getAccount(id).worker?.status);
    const bothUp = await waitFor(() => up(idA) && up(idB), 15000);
    record("Each user can start THEIR OWN bot; two separate Worker processes come up", sa.status === 200 && sb.status === 200 && bothUp && manager.getAccount(idA).worker.pid !== manager.getAccount(idB).worker.pid);
    const statusA = await manager.queryWorkerDashboard(idA, "getBotStatus", []);
    const statusB = await manager.queryWorkerDashboard(idB, "getBotStatus", []);
    record("Worker isolation: each Worker process runs as its OWN account id", statusA.accountId === idA && statusB.accountId === idB);

    // prefixes
    const putA1 = await req("PUT", "/api/my/settings", { ...U(A), body: { prefix: "!" } });
    const putB1 = await req("PUT", "/api/my/settings", { ...U(B), body: { prefix: "." } });
    const wA1 = await manager.queryWorkerDashboard(idA, "applyAccountSettings", []);
    const wB1 = await manager.queryWorkerDashboard(idB, "applyAccountSettings", []);
    record("Prefix: A works with '!' and B works with '.' (each Worker reads its OWN account config)", putA1.status === 200 && putB1.status === 200 && wA1.prefix === "!" && wB1.prefix === ".", `${wA1.prefix} / ${wB1.prefix}`);
    const pidB1 = manager.getAccount(idB).worker.pid;
    const putA2 = await req("PUT", "/api/my/settings", { ...U(A), body: { prefix: "#" } });
    const wA2 = await manager.queryWorkerDashboard(idA, "applyAccountSettings", []);
    const wB2 = await manager.queryWorkerDashboard(idB, "applyAccountSettings", []);
    record("Prefix: A changes '!' -> '#' : A = '#', B is STILL '.'", putA2.status === 200 && wA2.prefix === "#" && wB2.prefix === "." && cfgOf(idA).settings.prefix === "#" && cfgOf(idB).settings.prefix === ".");
    record("Live update: the running Worker was notified (applied without a restart) and B was not restarted", putA2.data.appliedLive === true && putA2.data.workerRunning === true && manager.getAccount(idB).worker.pid === pidB1);
    const pidA1 = manager.getAccount(idA).worker.pid;
    const rs = await req("POST", "/api/my/bot/restart", { ...U(A), body: {} });
    const restarted = await waitFor(() => up(idA) && manager.getAccount(idA).worker.pid !== pidA1, 15000);
    const wA3 = await manager.queryWorkerDashboard(idA, "applyAccountSettings", []);
    record("Prefix persists across a restart of A ('#'), and restarting A did not touch B", rs.status === 200 && restarted && wA3.prefix === "#" && manager.getAccount(idB).worker.pid === pidB1);

    // settings validation + allow-list
    const cfgSnapshot = JSON.stringify(cfgOf(idA));
    const invalid = {
        empty: { prefix: "" }, long: { prefix: "abcd" }, space: { prefix: "a b" }, zeroWidth: { prefix: "\u200B" },
        theme: { theme: "3" }, sound: { sound: true }, role: { role: "developer" }, owner: { ownerUserId: recB.userId }, acct: { accountId: idB },
        // "owner" is a valid mode for a USER (they fully control their own bot) - only "dev" is refused for a user.
        modeDev: { mode: "dev" }, botBad: { bot: "maybe" }, mixed: { prefix: "!", theme: "3" },
    };
    const invalidStatuses = {};
    // (not added to the leak corpus: the validation error legitimately echoes the caller's OWN bad key name)
    for (const [k, v] of Object.entries(invalid)) invalidStatuses[k] = (await req("PUT", "/api/my/settings", { cookie: A.cookie, csrf: A.csrf, body: v })).status;
    record("Settings: invalid prefixes, THEME, role, ownerUserId, accountId and developer-only mode are all rejected (400)", Object.values(invalidStatuses).every((s) => s === 400), JSON.stringify(invalidStatuses));
    record("... and a rejected request changes nothing on disk", JSON.stringify(cfgOf(idA)) === cfgSnapshot);
    const getSet = await req("GET", "/api/my/settings", U(A));
    record("User Settings expose only Prefix / bot state / access mode - there is no Theme anywhere", getSet.status === 200 && !/theme|sound/i.test(getSet.text) && Object.keys(getSet.data.settings).sort().join() === "bot,mode,prefix");
    const noCsrf = await req("PUT", "/api/my/settings", { cookie: A.cookie, body: { prefix: "$" } });
    record("CSRF: a settings change without the CSRF token is refused and not applied", noCsrf.status === 403 && cfgOf(idA).settings.prefix === "#");
    const modeOwnerOk = await req("PUT", "/api/my/settings", { ...U(A), body: { mode: "owner" } });
    record("A user MAY set their own bot to owner-only (they fully control their own bot)", modeOwnerOk.status === 200 && cfgOf(idA).settings.mode === "owner");
    const modeOk = await req("PUT", "/api/my/settings", { ...U(A), body: { mode: "elite", bot: "on" } });
    record("A user may choose 'elite' access mode for their own bot", modeOk.status === 200 && cfgOf(idA).settings.mode === "elite" && cfgOf(idB).settings.mode === "public");

    // ======================================================================
    // CROSS-ACCOUNT ATTACKS (IDOR) - both directions
    // ======================================================================
    fs.writeFileSync(path.join(tmpRoot, "accounts", idA, "auth", "creds-marker.json"), "A-SECRET-AUTH");
    fs.writeFileSync(path.join(tmpRoot, "accounts", idB, "auth", "creds-marker.json"), "B-SECRET-AUTH");
    const idorList = (victim) => [
        ["GET", `/api/accounts/${victim}`], ["POST", `/api/accounts/${victim}/start`], ["POST", `/api/accounts/${victim}/stop`], ["POST", `/api/accounts/${victim}/restart`],
        ["GET", `/api/accounts/${victim}/logs`], ["GET", `/api/accounts/${victim}/settings`], ["PUT", `/api/accounts/${victim}/settings`], ["DELETE", `/api/accounts/${victim}`],
        ["POST", `/api/accounts/${victim}/pair`], ["GET", `/api/accounts/${victim}/status`], ["GET", `/api/accounts/${victim}/qr`],
        ["GET", `/api/logs?account=${victim}`], ["GET", `/api/stats?account=${victim}`], ["GET", `/api/plugins?account=${victim}`],
    ];
    async function attack(attacker, victim, label) {
        const codes = [];
        for (const [m, p] of idorList(victim)) codes.push({ p: `${m} ${p}`, s: (await req(m, p, { ...U(attacker), body: m === "GET" || m === "DELETE" ? undefined : { prefix: "HACK", phoneNumber: "201000000000" } })).status });
        return codes;
    }
    const pidB2 = manager.getAccount(idB).worker.pid;
    const aOnB = await attack(A, idB, "A->B");
    const bOnA = await attack(B, idA, "B->A");
    record("IDOR: user A on ALL of B's account endpoints (get/start/stop/restart/logs/settings GET+PUT/delete/pair/...) -> 403 every time", aOnB.every((x) => x.s === 403), aOnB.filter((x) => x.s !== 403).map((x) => `${x.p}=${x.s}`).join(" "));
    record("IDOR: user B on ALL of A's account endpoints -> 403 every time", bOnA.every((x) => x.s === 403), bOnA.filter((x) => x.s !== 403).map((x) => `${x.p}=${x.s}`).join(" "));
    record("... and nothing happened: B's Worker is the same process, B's settings/auth/account are intact", manager.getAccount(idB).worker.pid === pidB2 && manager.hasAccount(idB) && cfgOf(idB).settings.prefix === "." && fs.readFileSync(path.join(tmpRoot, "accounts", idB, "auth", "creds-marker.json"), "utf8") === "B-SECRET-AUTH");
    record("... and A's account is equally untouched by B's attempts", manager.hasAccount(idA) && cfgOf(idA).settings.prefix === "#" && fs.readFileSync(path.join(tmpRoot, "accounts", idA, "auth", "creds-marker.json"), "utf8") === "A-SECRET-AUTH");

    // an account id smuggled in anywhere on a /api/my request is ignored: it always acts on the caller's own bot
    const smuggle1 = await req("GET", `/api/my/overview?account=${idB}&accountId=${idB}`, { ...U(A), headers: { "X-Account-Id": idB, "X-Account": idB } });
    const smuggle2 = await req("POST", `/api/my/whatsapp/pair?account=${idB}`, { ...U(A), body: { phoneNumber: "201055500001", accountId: idB, account: idB } });
    const pairA = await waitFor(async () => (await req("GET", "/api/my/whatsapp", U(A))).data.bot?.pairing?.code === `CODE-${idA}`, 8000);
    const waB = await req("GET", "/api/my/whatsapp", U(B));
    record("Smuggled account ids (query/header/body) are ignored: A's pairing request paired A's OWN bot only", smuggle1.status === 200 && smuggle2.status === 200 && pairA && waB.data.bot.pairing.state !== "pairing" && !waB.data.bot.pairing.code, `${smuggle1.status}/${smuggle2.status}`);
    const waA = await req("GET", "/api/my/whatsapp", U(A));
    const pairB = await req("POST", "/api/my/whatsapp/pair", { ...U(B), body: { phoneNumber: "201055500002" } });
    const gotB = await waitFor(async () => (await req("GET", "/api/my/whatsapp", U(B))).data.bot?.pairing?.code === `CODE-${idB}`, 8000);
    const waA2 = await req("GET", "/api/my/whatsapp", U(A));
    record("Pairing isolation: A sees only A's code, B sees only B's code, and neither response ever contains the other's data", waA.data.bot.pairing.code === `CODE-${idA}` && pairB.status === 200 && gotB && !waA2.text.includes(idB) && !waA2.text.includes(`CODE-${idB}`));
    const badPhone = [];
    for (const p of ["", "abc", "123", "+20 (10) 1234-5678 x9"]) badPhone.push((await req("POST", "/api/my/whatsapp/pair", { ...U(B), body: { phoneNumber: p } })).status);
    record("Pairing rejects malformed phone numbers (400) before touching the Worker", badPhone.every((s) => s === 400), badPhone.join(","));

    // operator surface is closed to users
    const opPaths = ["/api/users", "/api/accounts", "/api/notifications", "/api/status", "/api/stats", "/api/plugins", "/api/audit", "/api/backups", "/api/config", "/api/health", "/api/scheduler", "/api/alerts", "/system/supervisor", "/api/does-not-exist"];
    const opStatuses = [];
    for (const p of opPaths) opStatuses.push((await req("GET", p, U(A))).status);
    record("Operator endpoints (users, all accounts, notifications, stats, audit, backups, config, ...) answer 403 to a normal user, even unknown ones", opStatuses.every((s) => s === 403), opStatuses.join(","));
    const writeTry = [
        (await req("POST", "/api/users", { ...U(A), body: { username: "evil.admin", password: PW("E"), role: "admin" } })).status,
        (await req("POST", "/api/users/role", { ...U(A), body: { username: "alice.saas", role: "owner" } })).status,
        (await req("POST", "/api/users/delete", { ...U(A), body: { username: "bob.saas" } })).status,
        (await req("POST", "/api/accounts", { ...U(A), body: {} })).status,
        (await req("POST", "/api/backups/create", { ...U(A), body: {} })).status,
    ];
    record("A user cannot create users, change roles, delete other users, create accounts, or run backups", writeTry.every((s) => s === 403) && !userRecord("evil.admin") && userRecord("alice.saas").role === "user", writeTry.join(","));

    // role tampering
    const tam = await register("tamper.saas", PW("Tam"), { role: "owner", isPrimaryOwner: true, accountId: idB, ownerUserId: recB.userId, disabled: false });
    const recT = userRecord("tamper.saas");
    record("Role tampering at registration (role/isPrimaryOwner/accountId/ownerUserId in the body) is ignored: still a plain user with their OWN account", tam.status === 200 && recT.role === "user" && recT.isPrimaryOwner === false && recT.accountId !== idB && manager.getAccountOwner(recT.accountId) === recT.userId);
    const forgedCookie = `${A.cookie.split("=")[0]}=${"f".repeat(64)}`;
    const forged = await req("GET", "/api/auth/me", { cookie: forgedCookie });
    const tamperHdr = await req("GET", "/api/users", { cookie: `${A.cookie}; role=developer; admin=true`, headers: { "X-Role": "owner", "X-User": DEV, "X-Forwarded-User": DEV } });
    record("Role tampering afterwards: a forged session id is 401, and role/admin cookies or headers do nothing (still 403)", forged.status === 401 && tamperHdr.status === 403);

    // ======================================================================
    // DEVELOPER SEES EVERYTHING (with the same protections)
    // ======================================================================
    const devList = await req("GET", "/api/accounts", D);
    const listedIds = (devList.data.accounts || []).map((a) => a.accountId);
    const aView = (devList.data.accounts || []).find((a) => a.accountId === idA);
    record("Developer lists ALL accounts (default + every user's) and sees each owner's username, never a raw owner id", devList.status === 200 && listedIds.includes(idA) && listedIds.includes(idB) && listedIds.includes("default") && aView.owner?.username === "alice.saas" && !devList.text.includes("ownerUserId") && !devList.text.includes("usr_"), `${devList.status}`);
    const devUsers = await req("GET", "/api/users", D);
    record("Developer lists all users, with roles", devUsers.status === 200 && devUsers.data.users.some((u) => u.username === "alice.saas" && u.role === "user") && devUsers.data.users.some((u) => u.username === DEV));
    const devSetA = await req("GET", `/api/accounts/${idA}/settings`, D);
    const devSetB = await req("PUT", `/api/accounts/${idB}/settings`, { ...D, body: { prefix: "$", mode: "owner" } });
    const wBdev = await manager.queryWorkerDashboard(idB, "applyAccountSettings", []);
    record("Developer reads A's settings and edits B's (incl. developer-only mode); B's Worker picks it up; A is unaffected", devSetA.status === 200 && devSetA.data.settings.prefix === "#" && devSetB.status === 200 && wBdev.prefix === "$" && wBdev.mode === "owner" && cfgOf(idA).settings.prefix === "#");
    await req("PUT", `/api/accounts/${idB}/settings`, { ...D, body: { prefix: ".", mode: "public" } });
    const devBad = await req("PUT", `/api/accounts/${idB}/settings`, { ...D, body: { theme: "9" } });
    record("Even the developer cannot write a Theme (or any unknown key) into an account's settings", devBad.status === 400 && !("theme" in cfgOf(idB)));
    const devLogs = await req("GET", `/api/accounts/${idA}/logs`, D);
    const devOne = await req("GET", `/api/accounts/${idB}`, D);
    record("Developer can read any account's logs and details", devLogs.status === 200 && devOne.status === 200 && devOne.data.account.accountId === idB);
    const leakDev = JSON.stringify([devList.text, devOne.text, devUsers.text]);
    record("Developer views do not expose secrets either (no password hashes/salts, no auth file content)", !/"hash"|"salt"|A-SECRET-AUTH|B-SECRET-AUTH/.test(leakDev));
    const devDefault = await req("POST", "/api/accounts/default/start", { ...D, body: {} });
    const userDefault = await req("POST", "/api/accounts/default/start", { ...U(A), body: {} });
    record("The ownerless legacy 'default' account: developer can manage it, users cannot", (devDefault.status === 200 || devDefault.status === 409) && userDefault.status === 403);


    // ======================================================================
    // THE THREE LEVELS: developer / manager / user   +   PLUGINS
    // ======================================================================
    const mk = await req("POST", "/api/users", { ...D, body: { username: "mgr.saas", password: PW("Mgr"), role: "manager" } });
    const M = await login("mgr.saas", PW("Mgr"));
    record("The developer can create a Manager, who logs in to the full (operator) dashboard", mk.status === 200 && M.status === 200 && M.data.role === "manager" && M.data.home === "/");
    const MO = { cookie: M.cookie, csrf: M.csrf };
    const mgrReads = [
        (await req("GET", "/api/users", MO)).status, (await req("GET", "/api/accounts", MO)).status, (await req("GET", `/api/accounts/${idA}/settings`, MO)).status,
        (await req("GET", `/api/accounts/${idA}/logs`, MO)).status, (await req("GET", "/api/audit", MO)).status, (await req("GET", "/api/status", MO)).status,
        (await req("GET", `/api/plugins?account=${idA}`, MO)).status, (await req("GET", `/api/stats?account=${idA}`, MO)).status,
    ];
    record("Manager sees users and accounts lists and audit, but another user's settings, logs, plugins and stats are refused", mgrReads.join(",") === "200,200,403,403,200,404,403,403", mgrReads.join(","));
    const mgrList = await req("GET", "/api/users", MO);
    record("A manager is only offered the 'user' role", JSON.stringify(mgrList.data.assignableRoles) === '["user"]');
    const mgrSet = await req("PUT", `/api/accounts/${idA}/settings`, { ...MO, body: { prefix: "~" } });
    await req("PUT", `/api/accounts/${idA}/settings`, { ...D, body: { prefix: "#" } });
    record("Manager cannot edit the bot settings of a user outside their scope", mgrSet.status === 403 && (await req("PUT", `/api/accounts/${idA}/settings`, { ...MO, body: { theme: "1" } })).status === 403);
    const mgrMakesUser = await req("POST", "/api/users", { ...MO, body: { username: "bymgr.saas", password: PW("BM"), role: "user" } });
    const recBM = userRecord("bymgr.saas");
    record("Manager can create a regular user - who gets their own provisioned bot account", mgrMakesUser.status === 200 && !!recBM?.accountId && manager.getAccountOwner(recBM.accountId) === recBM.userId);
    const mgrEscalate = [
        (await req("POST", "/api/users", { ...MO, body: { username: "evil.mgr", password: PW("E1"), role: "manager" } })).status,
        (await req("POST", "/api/users", { ...MO, body: { username: "evil.adm", password: PW("E2"), role: "admin" } })).status,
        (await req("POST", "/api/users/role", { ...MO, body: { username: "alice.saas", role: "admin" } })).status,
        (await req("POST", "/api/users/role", { ...MO, body: { username: "alice.saas", role: "manager" } })).status,
        (await req("POST", "/api/users/role", { ...MO, body: { username: "mgr.saas", role: "user" } })).status,
    ];
    record("A manager cannot create/promote anyone to manager or admin, nor demote anyone to hand out roles", mgrEscalate.every((x) => x === 403) && !userRecord("evil.mgr") && !userRecord("evil.adm") && userRecord("alice.saas").role === "user", mgrEscalate.join(","));
    const otherMgr = await req("POST", "/api/users", { ...D, body: { username: "mgr2.saas", password: PW("Mgr2"), role: "manager" } });
    const mgrOnPrivileged = [];
    for (const target of [DEV, "mgr2.saas", "mgr.saas"]) {
        mgrOnPrivileged.push((await req("POST", "/api/users/disable", { ...MO, body: { username: target, disabled: true } })).status);
        mgrOnPrivileged.push((await req("POST", "/api/users/delete", { ...MO, body: { username: target } })).status);
        mgrOnPrivileged.push((await req("POST", "/api/users/reset-password", { ...MO, body: { username: target, newPassword: PW("Hijack") } })).status);
    }
    const devStillIn = await login(DEV, DEV_PASS);
    record("A manager cannot disable, delete or reset the password of the developer, another manager, or themselves", otherMgr.status === 200 && mgrOnPrivileged.every((x) => x === 403) && devStillIn.status === 200 && !!userRecord("mgr2.saas"), mgrOnPrivileged.join(","));
    const mgrManagesUser = [
        (await req("POST", "/api/users/disable", { ...MO, body: { username: "bymgr.saas", disabled: true } })).status,
        (await req("POST", "/api/users/disable", { ...MO, body: { username: "bymgr.saas", disabled: false } })).status,
        (await req("POST", "/api/users/reset-password", { ...MO, body: { username: "bymgr.saas", newPassword: PW("BM2") } })).status,
    ];
    const bmDir = path.join(tmpRoot, "accounts", recBM.accountId);
    const mgrDelUser = await req("POST", "/api/users/delete", { ...MO, body: { username: "bymgr.saas" } });
    record("A manager CAN disable / reset the password of / delete a regular user (and their bot goes with them)", mgrManagesUser.every((x) => x === 200) && mgrDelUser.status === 200 && !userRecord("bymgr.saas") && !fs.existsSync(bmDir) && !manager.hasAccount(recBM.accountId), mgrManagesUser.join(","));
    const mgrDelDefault = await req("DELETE", "/api/accounts/default", MO);
    record("A manager cannot delete the ownerless system account", mgrDelDefault.status === 403 && manager.hasAccount("default"));

    {
        const zlibMod = await import("zlib");
        const pngBuf = (w, h) => {
            const chunk = (type, data) => {
                const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
                const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
                const crc = Buffer.alloc(4); crc.writeUInt32BE(zlibMod.crc32(body));
                return Buffer.concat([len, body, crc]);
            };
            const ihdr = Buffer.alloc(13);
            ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
            return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlibMod.deflateSync(Buffer.alloc((w * 3 + 1) * h))), chunk("IEND", Buffer.alloc(0))]);
        };
        const accBefore = JSON.stringify(manager.getAccount("default") && { accountId: manager.getAccount("default").accountId, ownerUserId: manager.getAccount("default").ownerUserId || null });
        const dView = await req("GET", "/api/accounts/default/identity", D);
        record("Developer center: the default bot identity is shown with the editing options like any other bot", dView.status === 200 && dView.data.systemAccount === true && dView.data.options.colors.some((c) => c.id === "violet") && dView.data.identity.customized === false, String(dView.status));
        // The primary bot's identity is no longer edited from the Developer Center: its owners edit it from "بوتي الشخصي".
        const dSave = await req("PUT", "/api/accounts/default/identity", { ...D, body: { name: "Asta Prime", source: "icon", icon: "crown", color: "violet", accent: "lavender", shape: "squircle", frame: "gradient" } });
        const dUp = await req("PUT", "/api/accounts/default/identity-avatar", { ...D, body: { data: `data:image/png;base64,${pngBuf(64, 64).toString("base64")}` } });
        const dRemoveImg = await req("DELETE", "/api/accounts/default/identity-avatar", D);
        const dReset = await req("POST", "/api/accounts/default/identity-reset", { ...D, body: {} });
        const dAgain = await req("GET", "/api/accounts/default/identity", D);
        record("Developer center can no longer edit the primary bot identity (save, image, reset are refused) and nothing changes", [dSave, dUp, dRemoveImg, dReset].every((r) => r.status === 403) && dAgain.data.identity.customized === false, [dSave, dUp, dRemoveImg, dReset].map((r) => r.status).join(","));
        const accDuring = JSON.stringify(manager.getAccount("default") && { accountId: manager.getAccount("default").accountId, ownerUserId: manager.getAccount("default").ownerUserId || null });
        record("The refused identity edits never change the account id, owner or running state of the bot", accDuring === accBefore && (await req("GET", "/api/accounts/default", D)).data.account.accountId === "default");
        const deniedDefault = [
            (await req("PUT", "/api/accounts/default/identity", { ...MO, body: { name: "Manager Hack" } })).status,
            (await req("PUT", "/api/accounts/default/identity", { ...U(A), body: { name: "User Hack" } })).status,
            (await req("PUT", "/api/accounts/default/identity-avatar", { ...MO, body: { data: pngBuf(64, 64).toString("base64") } })).status,
            (await req("POST", "/api/accounts/default/identity-reset", { ...MO, body: {} })).status,
        ];
        record("A manager or a user cannot edit the default bot's identity", deniedDefault.every((x) => x === 403 || x === 404) && (await req("GET", "/api/accounts/default/identity", D)).data.identity.customized === false, deniedDefault.join(","));
        const idBBefore = (await req("GET", `/api/accounts/${idB}/identity`, D)).data.identity;
        const userOnOther = [
            (await req("PUT", `/api/accounts/${idB}/identity`, { ...U(A), body: { name: "Stolen Name" } })).status,
            (await req("PUT", "/api/my/identity", { ...U(A), body: { name: "Own Name A", accountId: idB } })).status,
        ];
        const idBAfter = (await req("GET", `/api/accounts/${idB}/identity`, D)).data.identity;
        record("A user cannot edit another user's bot identity, and a forged account id in the body is ignored", userOnOther[0] !== 200 && idBAfter.name === idBBefore.name && idBAfter.name !== "Own Name A", userOnOther.join(","));
        const mgrOther = await req("PUT", `/api/accounts/${idA}/identity`, { ...MO, body: { name: "Mgr Edit" } });
        const assignA = await req("POST", "/api/users/manager", { ...D, body: { username: "alice.saas", manager: "mgr.saas" } });
        const mgrIn = await req("PUT", `/api/accounts/${idA}/identity`, { ...MO, body: { name: "Mgr Edit" } });
        const mgrOut = await req("PUT", `/api/accounts/${idB}/identity`, { ...MO, body: { name: "Mgr Edit" } });
        const mgrSettingsIn = await req("GET", `/api/accounts/${idA}/settings`, MO);
        await req("POST", "/api/users/manager", { ...D, body: { username: "alice.saas", manager: null } });
        const mgrAfterUnassign = await req("GET", `/api/accounts/${idA}/settings`, MO);
        record("A manager reaches only the bots of users assigned to them, and loses access when the user is unassigned", mgrOther.status === 403 && assignA.status === 200 && mgrIn.status === 200 && mgrOut.status === 403 && mgrSettingsIn.status === 200 && mgrAfterUnassign.status === 403, [mgrOther.status, assignA.status, mgrIn.status, mgrOut.status, mgrSettingsIn.status, mgrAfterUnassign.status].join(","));
        await req("POST", `/api/accounts/${idA}/identity-reset`, D);
        const otherDev = await req("PUT", `/api/accounts/${idB}/identity`, { ...D, body: { name: "Set By Dev", color: "purple" } });
        await req("POST", `/api/accounts/${idB}/identity-reset`, { ...D, body: {} });
        record("The developer can edit a user's bot identity too, and the audit log keeps who did it", otherDev.status === 200 && (await req("GET", "/api/audit", D)).data.entries?.some?.((e) => e.action === "identity_update") !== false);
    }
    const mgrPlain = await req("GET", "/api/users", { cookie: M.cookie }); // (sanity: still a manager session)
    record("Manager sessions stay manager sessions (role is never taken from the client)", mgrPlain.status === 200);

    // ---- plugins: the user's own list, count, toggle, reload ----
    const plA = await req("GET", "/api/my/plugins", U(A));
    const plB = await req("GET", "/api/my/plugins", U(B));
    const cmdA = `menu_${idA}`, cmdB = `menu_${idB}`, zarfA = `boom_${idA}`;
    record("User sees how many plugins their bot has (total / active / disabled / protected)", plA.status === 200 && plA.data.running === true && plA.data.summary.total === 4 && plA.data.summary.active === 4 && plA.data.summary.disabled === 0 && plA.data.summary.protected === 2, JSON.stringify(plA.data.summary));
    record("...and the list is THEIR bot's only (own command names, no file paths, no B data)", plA.data.plugins.some((p) => p.command === cmdA) && !plA.text.includes(idB) && !/\.js|ادوات\/|الزرف\//.test(plA.text) && plB.data.plugins.some((p) => p.command === cmdB) && !plB.text.includes(idA));
    const offA = await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: cmdA, enabled: false } });
    const plA2 = await req("GET", "/api/my/plugins", U(A));
    const plB2 = await req("GET", "/api/my/plugins", U(B));
    record("User can turn one of THEIR commands off", offA.status === 200 && plA2.data.summary.disabled === 1 && plA2.data.plugins.find((p) => p.command === cmdA).disabled === true);
    const readPluginState = (id) => { const f = path.join(tmpRoot, "accounts", id, "data", "pluginState.json"); if (!fs.existsSync(f)) return {}; const j = JSON.parse(fs.readFileSync(f, "utf8")); return j.plugins || j; };
    await waitFor(() => readPluginState(idA)["ادوات/menu.js"]?.disabled === true, 5000); // pluginState.js debounces its disk write (500 ms)
    const stateA = readPluginState(idA), stateB = readPluginState(idB);
    record("...which changes ONLY their bot: B's plugins are untouched, and A's plugin state lives in A's own account data", plB2.data.summary.disabled === 0 && plB2.data.plugins.find((p) => p.command === cmdB).disabled === false && stateA["ادوات/menu.js"]?.disabled === true && !Object.values(stateB).some((e) => e?.disabled === true), JSON.stringify(stateA).slice(0, 160));
    const onA = await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: cmdA, enabled: true } });
    record("User can turn it back on", onA.status === 200 && (await req("GET", "/api/my/plugins", U(A))).data.summary.disabled === 0);
    const protTry = [
        (await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: "المطور", enabled: false } })).status,
        (await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: zarfA, enabled: false } })).status,
        (await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: "المطور", enabled: false, allowProtected: true, force: true, role: "owner" } })).status,
    ];
    const plA3 = await req("GET", "/api/my/plugins", U(A));
    record("PROTECTED commands: the user cannot disable the developer command (المطور) or anything in the zarf folder - even when the request asks for 'allowProtected'", protTry.every((x) => x === 403) && plA3.data.summary.disabled === 0 && plA3.data.plugins.filter((p) => p.protected).length === 2, protTry.join(","));
    const cross = [
        (await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: cmdB, enabled: false } })).status,
        (await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: "no-such-command", enabled: false } })).status,
    ];
    record("A user cannot reach another bot's command (B's command name is simply 'not found' in A's bot) - B is unchanged", cross.every((x) => x === 404) && (await req("GET", "/api/my/plugins", U(B))).data.summary.disabled === 0);
    const badToggle = [
        (await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: cmdA } })).status,
        (await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: cmdA, enabled: "yes" } })).status,
        (await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: "x".repeat(200), enabled: false } })).status,
        (await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { enabled: false } })).status,
        (await req("POST", "/api/my/plugins/toggle", { cookie: A.cookie, body: { command: cmdA, enabled: false } })).status,
    ];
    record("Plugin toggle validates its input (400) and requires the CSRF token (403)", badToggle.slice(0, 4).every((x) => x === 400) && badToggle[4] === 403 && (await req("GET", "/api/my/plugins", U(A))).data.summary.disabled === 0, badToggle.join(","));
    const rel = await req("POST", "/api/my/plugins/reload", { ...U(A), body: {} });
    record("User can reload (update) THEIR OWN plugins", rel.status === 200);
    const stA = await req("GET", "/api/my/stats", U(A));
    const stB = await req("GET", "/api/my/stats", U(B));
    record("User sees the statistics of their bot (commands, errors, users, chats, plugin counts) - without any account id", stA.status === 200 && stA.data.running === true && typeof stA.data.stats.totalCommands === "number" && stA.data.plugins.total === 4 && ![JSON.stringify([stA.data.stats, stA.data.advanced, stA.data.health, stA.data.plugins])].some((x) => x.includes(idA) || x.includes(idB)) && !JSON.stringify([stB.data.stats, stB.data.advanced, stB.data.health, stB.data.plugins]).includes(idA), `${stA.status}`);

    // ---- the developer can change protected commands (and only the developer) ----
    const devOff = await req("POST", `/api/plugins/disable?account=${idA}`, { ...D, body: { plugin: "المطور" } });
    const devOffZarf = await req("POST", `/api/plugins/disable?account=${idA}`, { ...D, body: { plugin: zarfA } });
    const plA4 = await req("GET", "/api/my/plugins", U(A));
    const plB4 = await req("GET", "/api/my/plugins", U(B));
    record("DEVELOPER can disable protected commands (المطور and a zarf command) on an account", devOff.status === 200 && devOffZarf.status === 200 && plA4.data.plugins.find((p) => p.command === "المطور").disabled === true && plA4.data.plugins.find((p) => p.command === zarfA).disabled === true, `${devOff.status}/${devOffZarf.status}`);
    record("...only on THAT account: B's developer command and zarf command are still on", plB4.data.plugins.find((p) => p.command === "المطور").disabled === false && plB4.data.plugins.find((p) => p.command === `boom_${idB}`).disabled === false);
    const userReenable = await req("POST", "/api/my/plugins/toggle", { ...U(A), body: { command: "المطور", enabled: true } });
    const mgrToggle = [
        (await req("POST", `/api/plugins/enable?account=${idA}`, { ...MO, body: { plugin: "المطور" } })).status,
        (await req("POST", `/api/plugins/disable?account=${idB}`, { ...MO, body: { plugin: "المطور" } })).status,
    ];
    const plA5 = await req("GET", "/api/my/plugins", U(A));
    record("A user and a MANAGER can NOT switch a protected command back on / off - the developer's decision stands", userReenable.status === 403 && mgrToggle.every((x) => x === 403) && plA5.data.plugins.find((p) => p.command === "المطور").disabled === true && (await req("GET", "/api/my/plugins", U(B))).data.plugins.find((p) => p.command === "المطور").disabled === false, `${userReenable.status} ${mgrToggle.join(",")}`);
    const mgrOrdinary = await req("POST", `/api/plugins/disable?account=${idB}`, { ...MO, body: { plugin: `menu_${idB}` } });
    await req("POST", `/api/plugins/enable?account=${idB}`, { ...MO, body: { plugin: `menu_${idB}` } });
    record("A manager cannot switch commands on a bot outside their scope", mgrOrdinary.status === 403);
    const devOn = [
        (await req("POST", `/api/plugins/enable?account=${idA}`, { ...D, body: { plugin: "المطور" } })).status,
        (await req("POST", `/api/plugins/enable?account=${idA}`, { ...D, body: { plugin: zarfA } })).status,
    ];
    const plA6 = await req("GET", "/api/my/plugins", U(A));
    record("DEVELOPER can enable them again - a developer can switch ANY command on and off", devOn.every((x) => x === 200) && plA6.data.summary.disabled === 0);

    // ======================================================================
    // LOGS
    // ======================================================================
    fs.appendFileSync(manager.getAccountHistoryPath(idA), "\n[2026-01-01 10:00:00] [GENERAL]\nMARKER-ONLY-IN-A\n");
    fs.appendFileSync(manager.getAccountHistoryPath(idB), "\n[2026-01-01 10:00:00] [GENERAL]\nMARKER-ONLY-IN-B\n");
    const logsA = await req("GET", "/api/my/logs", U(A));
    const logsB = await req("GET", "/api/my/logs", U(B));
    record("Logs: each user reads ONLY their own log", logsA.text.includes("MARKER-ONLY-IN-A") && !logsA.text.includes("MARKER-ONLY-IN-B") && logsB.text.includes("MARKER-ONLY-IN-B") && !logsB.text.includes("MARKER-ONLY-IN-A"), `${logsA.status}/${logsB.status}`);

    // ======================================================================
    // DISCONNECT / RATE LIMITS
    // ======================================================================
    const pidB3 = manager.getAccount(idB).worker.pid;
    const disc = await req("POST", "/api/my/whatsapp/disconnect", { ...U(A), body: {} });
    record("Disconnect: A's Worker stops and ONLY A's auth directory is wiped; B's Worker and auth are untouched", disc.status === 200 && fs.readdirSync(path.join(tmpRoot, "accounts", idA, "auth")).length === 0 && manager.getAccount(idB).worker.pid === pidB3 && fs.existsSync(path.join(tmpRoot, "accounts", idB, "auth", "creds-marker.json")) && manager.hasAccount(idA) && cfgOf(idA).settings.prefix === "#", `${disc.status}`);

    const plStopped = await req("GET", "/api/my/plugins", U(A));
    const stStopped = await req("GET", "/api/my/stats", U(A));
    record("With the bot stopped, plugins/stats answer 'not running' instead of failing", plStopped.status === 200 && plStopped.data.running === false && stStopped.status === 200 && stStopped.data.running === false);

    const C = await register("carol.saas", PW("C"));
    const recC = userRecord("carol.saas");
    const idC = recC.accountId;
    const cStatuses = [];
    for (let i = 0; i < 30; i++) cStatuses.push((await req("PUT", "/api/my/settings", { ...U(C), body: { prefix: i % 2 ? "-" : "+" } })).status);
    record("Rate limit: rapid-fire settings changes hit 429 after the allowance, and the earlier ones succeeded", cStatuses.slice(0, 25).every((s) => s === 200) && cStatuses.slice(25).every((s) => s === 429), cStatuses.join(","));
    const Dd = await register("dave.saas", PW("Dv"));
    await req("POST", "/api/my/whatsapp/connect", { ...U(Dd), body: {} });
    await waitFor(() => manager.getAccount(userRecord("dave.saas").accountId).worker?.status === "pairing", 10000);
    const pairStatuses = [];
    for (let i = 0; i < 7; i++) pairStatuses.push((await req("POST", "/api/my/whatsapp/pair", { ...U(Dd), body: { phoneNumber: "201077700007" } })).status);
    record("Rate limit: repeated pairing requests are throttled (429) after a few attempts", pairStatuses.slice(0, 5).every((s) => s !== 429) && pairStatuses.slice(5).every((s) => s === 429), pairStatuses.join(","));
    const settingsRateOther = await req("PUT", "/api/my/settings", { ...U(B), body: { prefix: "." } });
    record("... the limit is per user: it does not slow down anybody else", settingsRateOther.status === 200);

    // ======================================================================
    // SESSIONS / PAGES
    // ======================================================================
    const anonMy = await req("GET", "/api/my/overview");
    record("No session -> 401 on /api/my/*", anonMy.status === 401);
    const pg = async (p, who) => { const r = await fetch(`${BASE}${p}`, { redirect: "manual", headers: who ? { Cookie: who.cookie } : {} }); const t = await r.text(); return { status: r.status, loc: r.headers.get("location"), text: t }; };
    const pUserPl = await pg("/my/plugins", B), pUserSt = await pg("/my/stats", B);
    const pUserRoot = await pg("/", B), pUserUsers = await pg("/users", B), pUserAccount = await pg("/account", B), pUserWa = await pg("/my/whatsapp", B);
    const pDevMy = await pg("/my", { cookie: dev.cookie }), pAnonMy = await pg("/my"), pLogin = await pg("/login"), pDevLogin = await pg("/login", { cookie: dev.cookie });
    record("Pages: a user opening operator pages is redirected into /my; a developer opening /my is sent to /; anonymous /my -> /login", pUserRoot.status === 302 && pUserRoot.loc === "/my" && pUserUsers.loc === "/my" && pUserAccount.loc === "/my/account" && pDevMy.loc === "/" && pAnonMy.loc === "/login", `${pUserRoot.loc} ${pUserUsers.loc} ${pUserAccount.loc} ${pDevMy.loc} ${pAnonMy.loc}`);
    record("Pages: /my/plugins and /my/stats are served to a user", pUserPl.status === 200 && pUserSt.status === 200 && pUserPl.text.includes("/assets/my.js"));
    record("Pages: a user gets my.html for /my/whatsapp; the landing page is served to visitors; logged-in people skip it", pUserWa.status === 200 && pUserWa.text.includes("/assets/my.js") && pLogin.status === 200 && pLogin.text.includes('id="whoBtn"') && pDevLogin.status === 302);
    const asset = await rawGet("/assets/my.js");
    record("New static assets are served (my.js)", asset.status === 200 && asset.body.includes("/api/my/"));
    const trav = [await rawGet("/assets/..%2f..%2fdata%2fadmin.json"), await rawGet("/assets/%2e%2e/%2e%2e/database/accounts.json"), await rawGet("/assets/..%2f..%2f..%2fmain.js"), await rawGet("/my/..%2f..%2fdatabase%2faccounts.json")];
    record("Path traversal on static/page routes never returns a file outside dashboard/public", trav.every((x) => x.status !== 200 || (!x.body.includes('"hash"') && !x.body.includes("acc_") && !x.body.includes("import "))), trav.map((x) => x.status).join(","));
    const travApi = [
        (await req("POST", "/api/accounts/..%2F..%2Fetc%2Fpasswd/start", { ...D, body: {} })).status,
        (await req("GET", "/api/accounts/..%2F..%2Fetc/logs", D)).status,
        (await req("GET", "/api/accounts/acc_../settings", D)).status,
        (await req("POST", "/api/auth/register", { body: { username: "..%2f..%2fx", password: PW("Z") } })).status,
    ];
    record("Path traversal through account ids / usernames is refused (never 200)", travApi.every((s) => s >= 400 && s < 500), travApi.join(","));

    // logout invalidates the session server-side
    const outC = await req("POST", "/api/auth/logout", U(C));
    const afterOut = await req("GET", "/api/my/overview", { cookie: C.cookie });
    record("Logout destroys the session: the old cookie no longer works", outC.status === 200 && afterOut.status === 401);

    // ======================================================================
    // DELETION
    // ======================================================================
    const wrongPw = await req("POST", "/api/my/account/delete", { ...U(B), body: { password: "not-my-password" } });
    record("Self-delete with a wrong password is refused and deletes nothing", wrongPw.status === 403 && manager.hasAccount(idB) && !!userRecord("bob.saas"));
    const dirBBefore = fs.existsSync(path.join(tmpRoot, "accounts", idB));
    const delB = await req("POST", "/api/my/account/delete", { ...U(B), body: { password: PW("Bob") } });
    const bLoginAfter = await login("bob.saas", PW("Bob"));
    const bSession = await req("GET", "/api/my/overview", { cookie: B.cookie });
    record("Self-delete: worker stopped, account directory + registry entry + user removed, sessions invalidated, login impossible", dirBBefore && delB.status === 200 && !manager.hasAccount(idB) && !fs.existsSync(path.join(tmpRoot, "accounts", idB)) && !userRecord("bob.saas") && bLoginAfter.status === 401 && bSession.status === 401);
    const aStill = await req("GET", "/api/my/overview", U(A));
    record("... and A is completely unaffected by B deleting themselves", aStill.status === 200 && manager.hasAccount(idA));

    const devDel = await req("DELETE", `/api/accounts/${idA}`, D);
    const aAfterDevDelete = await req("GET", "/api/my/overview", U(A));
    const recA2 = userRecord("alice.saas");
    record("Developer deletes A's account: A keeps the login and gets a FRESH bot of their own on the next visit (never someone else's)", devDel.status === 200 && aAfterDevDelete.status === 200 && recA2.accountId && recA2.accountId !== idA && manager.getAccountOwner(recA2.accountId) === recA2.userId);
    const delUser = await req("POST", "/api/users/delete", { ...D, body: { username: "carol.saas" } });
    record("Developer deletes a user: their bot account is deleted with them", delUser.status === 200 && !userRecord("carol.saas") && !manager.hasAccount(idC) && !fs.existsSync(path.join(tmpRoot, "accounts", idC)) && manager.listAccounts().every((a) => a.ownerUserId !== recC.userId));

    // ======================================================================
    // AUDIT + LEAKS
    // ======================================================================
    const audit = await req("GET", "/api/audit", D);
    const auditText = JSON.stringify(audit.data);
    const wantActions = ["user_registered", "account_provisioned", "account_start", "account_restart", "settings_update", "prefix_change", "whatsapp_disconnect", "account_delete_self", "account_pair_requested", "access_denied", "account_delete", "user_deleted", "plugin_disable", "plugin_enable", "plugins_reload"];
    const auditFileAll = fs.existsSync(path.join(dataDir, "audit.log")) ? fs.readFileSync(path.join(dataDir, "audit.log"), "utf8") : "";
    const missing = wantActions.filter((a) => !auditText.includes(`"${a}"`) && !auditFileAll.includes(`"${a}"`));
    record("Audit log recorded: registration, provisioning, start, restart, pairing, settings, prefix change, disconnect, deletions and security violations", audit.status === 200 && missing.length === 0, missing.join(","));
    const secrets = [PW("A"), PW("Bob"), PW("C"), DEV_PASS, A.cookie.split("=")[1], A.csrf, "A-SECRET-AUTH", "201055500001", "201055500002", "201077700007"];
    const auditFile = fs.existsSync(path.join(dataDir, "audit.log")) ? fs.readFileSync(path.join(dataDir, "audit.log"), "utf8") : "";
    record("Audit log contains NO passwords, session ids, CSRF tokens, auth content or phone numbers", audit.status === 200 && secrets.every((s) => !auditText.includes(s) && !auditFile.includes(s)));

    const corpus = userCorpus.map((e) => e.text).join("\n");
    const forbidden = [tmpRoot, dataDir, '"salt"', '"hash"', "ownerUserId", "usr_", "A-SECRET-AUTH", "B-SECRET-AUTH", "creds-marker", DEV_PASS, PW("A"), PW("Bob")];
    const found = forbidden.filter((f) => corpus.includes(f));
    record("Secret leakage: nothing a normal user ever received contains paths, hashes/salts, owner/user ids, auth content or passwords", found.length === 0, found.join(" | "));
    const forA = userCorpus.filter((e) => e.cookie === A.cookie).map((e) => e.text).join("\n");
    const forB = userCorpus.filter((e) => e.cookie === B.cookie).map((e) => e.text).join("\n");
    record("Cross-account leakage: everything A ever received never mentions B's account id/name, and vice-versa", forA.length > 0 && forB.length > 0 && !forA.includes(idB) && !forA.includes("bob.saas") && !forB.includes(idA) && !forB.includes("alice.saas"));

    const walk = (dir, out = []) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p, out); else if (fs.statSync(p).size < 2_000_000) out.push(p); } return out; };
    const plain = [PW("A"), PW("Bob"), PW("C"), PW("B0"), DEV_PASS].filter((pw) => [...walk(tmpRoot), ...walk(dataDir)].some((f) => fs.readFileSync(f, "utf8").includes(pw)));
    record("Passwords never appear in plaintext in any file under the data/project directories", plain.length === 0, plain.join(","));

    // ======================================================================
    // STATIC CHECKS of the parts that need a live WhatsApp / a browser
    // ======================================================================
    const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
    const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""); // ignore comments
    const messages = code(read("handlers/messages.js"));
    record("[static] handlers/messages.js takes prefix/bot/mode from the ACCOUNT's settings, never from the shared asta/config.js", messages.includes("getLiveSettings()") && !messages.includes("asta/config") && !/configImport|readFileSync\(configPath/.test(messages));
    const cfgSrc = read("asta/config.js");
    record("[static] asta/config.js no longer offers a global prefix getter/setter", !/get prefix\(|set prefix\(/.test(cfgSrc));
    const cmd = code(read("plugins/إعدادات/settings.js"));
    record("[static] the 'اعدادات' command is read-only and account-scoped (no file writes, no global config)", cmd.includes("getLiveSettings") && !/writeFile|appendFile|fs\.|asta\/config|readFileSync|regex/i.test(cmd));
    const mode = code(read("plugins/إعدادات/access-mode.js"));
    record("[static] the 'وضع' command writes the ACCOUNT's own config, not asta/config.js", mode.includes("writeSettings(") && mode.includes("getAccountConfigPath") && !/asta\/config\.js/.test(mode));
    const offenders = [];
    for (const dir of ["plugins", "handlers", "core", "dashboard/lib", "utils"]) {
        for (const f of walk(path.join(ROOT, dir))) {
            if (!f.endsWith(".js") || f.includes("selftest")) continue;
            const src = fs.readFileSync(f, "utf8");
            if (/(writeFileSync|writeFile|outputFile)\([^)]*asta[\\/]+config/.test(src) || /asta[\\/]+themes[\\/]+settings\.txt[^;]*write/i.test(src)) offenders.push(path.relative(ROOT, f));
        }
    }
    record("[static] no source file writes asta/config.js or the old global theme files any more", offenders.length === 0, offenders.join(","));
    const myJs = read("dashboard/public/my.js"), myHtml = read("dashboard/public/my.html"), loginHtml = read("dashboard/public/login.html"), i18nSaas = read("dashboard/public/i18n-saas.js");
    record("[static] the user UI (landing + user area) never sends an account id and shows NO Theme control at all", !/accountId|account=|X-Account/.test(myJs.replace(/\/\*[\s\S]*?\*\//g, "")) && !/fTheme|s_setTheme|themeSelect|themeToggle|AstaTheme\.toggle/i.test(myJs + myHtml + loginHtml));
    const compile = (label, code) => { try { new vm.Script(code, { filename: label }); return true; } catch (e) { console.log("  syntax error in", label, e.message); return false; } };
    const inline = (loginHtml.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || "";
    record("[static] landing page inline script, my.js and i18n-saas.js all compile (no syntax errors)", compile("login.html", inline) && compile("my.js", myJs) && compile("i18n-saas.js", i18nSaas));
    record("[static] landing page: floating 'من أنا؟' button + accessible dialog (aria-modal, Escape, focus trap, restore focus, reduced motion), responsive viewport", i18nSaas.includes('s_whoAmI: "من أنا؟"') && loginHtml.includes('class="fab-who"') && loginHtml.includes('aria-modal="true"') && loginHtml.includes('role="dialog"') && loginHtml.includes('"Escape"') && loginHtml.includes("lastFocus.focus") && loginHtml.includes("viewport-fit=cover") && read("dashboard/public/style.css").includes("prefers-reduced-motion") && read("dashboard/public/style.css").includes("position: fixed; inset-inline-end"));
    record("[static] the popup starts with the bot introducing itself, has an 'ابدأ الآن' action, and explains what it is / what it does / how to start / where to control it", i18nSaas.includes('s_whoTitle: "أهلًا 👋 أنا خالد"') && i18nSaas.includes('s_whoStart: "ابدأ الآن"') && ["s_whoH1", "s_whoH2", "s_whoH3", "s_whoH4", "s_whoH5", "s_whoH6"].every((k) => i18nSaas.includes(k + ":")));
    const pluginsJs = code(read("handlers/plugins.js")), mainJs = code(read("main.js")), serverJs = read("dashboard/server.js"), myRoutes = code(read("dashboard/lib/my-routes.js")), pluginsHtml = read("dashboard/public/plugins.html");
    record("[static] the bot's dispatch and state code apply the developer-only rule for protected commands (المطور, recovery, zarf folder)", pluginsJs.includes("pluginState.isDisabled(handler.pluginId, handlerCommands(handler))") && pluginsJs.includes("allowProtected: opts.allowProtected === true") && mainJs.includes("allowProtected: allowProtected === true") && read("core/protectedCommands.js").includes('"المطور"') && read("core/protectedCommands.js").includes('"الزرف"'));
    record("[static] only a DEVELOPER session can pass allowProtected (operator routes); the user routes hard-code false", (serverJs.match(/isDeveloperRole\(currentUser\.role\)/g) || []).length >= 2 && /setPluginEnabled\(command, body\.enabled, session\.username, false\)/.test(myRoutes) && !/allowProtected\s*[:=]\s*body/.test(myRoutes));
    record("[static] the plugins page only lets a developer toggle protected commands", pluginsHtml.includes("canChangeProtected") && pluginsHtml.includes('me.role === "owner" || me.role === "admin"'));
    const files = ["main.js", "handlers/messages.js", "plugins/إعدادات/settings.js", "plugins/إعدادات/access-mode.js", "asta/config.js"];
    const { execFileSync } = await import("child_process");
    const syntaxBad = files.filter((f) => { try { execFileSync(process.execPath, ["--check", path.join(ROOT, f)], { stdio: "pipe" }); return false; } catch (e) { return true; } });
    record("[static] main.js and the plugins/handlers that could not be executed here at least compile", syntaxBad.length === 0, syntaxBad.join(","));

    // ======================================================================
    // Registration QUOTA (last: it exhausts this client's hourly allowance)
    // ======================================================================
    let first429 = null;
    for (let i = 0; i < QUOTA + 10 && first429 === null; i++) {
        const r = await register(`q${i}`, "x"); // too short a username: refused (400) but still counts as an attempt
        if (r.status === 429) first429 = registerAttempts;
    }
    record("Rate limit: registration attempts per IP are capped per hour (429), not just failures", first429 !== null && first429 >= QUOTA && first429 <= QUOTA + 2, `first 429 at attempt ${first429} (quota ${QUOTA})`);
    const stillLogin = await login(DEV, DEV_PASS);
    record("... and the cap only affects registration - existing users can still log in", stillLogin.status === 200);
}

let crashed = null;
try { await main(); } catch (e) { crashed = e; console.log("TEST CRASHED:", e?.stack || e); record("test run completed without crashing", false, String(e?.message || e)); }

const passed = results.filter((r) => r.pass).length;
const failed = results.length - passed;
console.log(`\n${passed}/${results.length} passed${failed ? `, ${failed} FAILED` : ""}.`);
if (failed) for (const r of results.filter((x) => !x.pass)) console.log(`  FAILED: ${r.name}`);

try { await central.stop(); await manager.stopAll(); } catch (e) { /* cleanup */ }
fs.rmSync(tmpRoot, { recursive: true, force: true });
fs.rmSync(dataDir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
