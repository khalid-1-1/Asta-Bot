/**
 * dashboard/test/dashboard.stage4-accounts.test.mjs
 * -----------------------------------------------------------------------
 * Stage 4 - exercises the full path: real Dashboard HTTP server -> real
 * dashboard/lib/supervisor-client.js -> real Unix socket ->
 * core/account/ControlServer.js -> a real AccountManager (forking the
 * fake-worker.mjs fixture, not the real main.js, for the same
 * no-Baileys/no-network reason core/account/AccountManager.selftest.mjs
 * does). Nothing here is mocked except the Dashboard's own bot context
 * (getPlugins/getStats/etc.) - the account-management path is entirely
 * real processes and a real socket.
 *
 * Run with: node dashboard/test/dashboard.stage4-accounts.test.mjs
 */

import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8801;
const BASE = `http://127.0.0.1:${PORT}`;
const USERNAME = "stage4admin";
const PASSWORD = "Stage4-Pass-123!";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "asta-dash-accounts-"));
// Must match ControlServer's own default (<projectRoot>/database/supervisor.sock) -
// see core/account/ControlServer.js - since the test constructs one without overriding socketPath.
const socketPath = path.join(tmpRoot, "database", "supervisor.sock");

process.env.DASHBOARD_ENABLED = "true";
process.env.DASHBOARD_HOST = "127.0.0.1";
process.env.DASHBOARD_PORT = String(PORT);
process.env.DASHBOARD_ADMIN_USER = USERNAME;
process.env.DASHBOARD_ADMIN_PASSWORD = PASSWORD;
process.env.SUPERVISOR_SOCKET_PATH = socketPath; // read by dashboard/server.js at import time - must be set before the import below

const { startDashboard, stopDashboard } = await import("../server.js");
const { AccountManager } = await import("../../core/account/AccountManager.js");
const { ControlServer } = await import("../../core/account/ControlServer.js");

const results = [];
function record(name, pass, notes = "") {
    results.push({ name, pass, notes });
    console.log(`${pass ? "PASS" : "FAIL"} - ${name}${notes ? " :: " + notes : ""}`);
}

function getCookie(res) {
    const raw = res.headers.get("set-cookie");
    return raw ? raw.split(";")[0] : null;
}

function buildMockContext() {
    return {
        getPlugins: () => ({}),
        reloadAllPlugins: async () => {},
        getBotStatus: () => ({
            accountId: "default",
            online: true,
            uptimeSeconds: 10,
            startTime: new Date().toISOString(),
            nodeVersion: process.version,
            memoryUsageBytes: process.memoryUsage().rss,
            cpuUserMs: 1,
            pluginCount: 0,
            commandCount: 0,
        }),
        getStats: () => ({ totalCommands: 0, totalErrors: 0, topCommands: [], commandUsage: {}, knownUsers: 0, knownChats: 0 }),
        getHistoryPath: () => path.join(tmpRoot, "History.txt"),
    };
}

async function run() {
    fs.writeFileSync(path.join(tmpRoot, "History.txt"), "");

    startDashboard(buildMockContext());
    await new Promise((r) => setTimeout(r, 200));

    // 1. Before any Supervisor is running, /api/accounts should fail cleanly (503), never a stack trace / 500.
    {
        const loginRes = await fetch(`${BASE}/api/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
        });
        const loginData = await loginRes.json();
        const cookie = getCookie(loginRes);
        const csrfToken = loginData.csrfToken;
        record("Login works", loginRes.status === 200 && !!cookie && !!csrfToken);

        const res = await fetch(`${BASE}/api/accounts`, { headers: { Cookie: cookie } });
        record("GET /api/accounts fails with 503 (not 500) when the Supervisor isn't running yet", res.status === 503, `got ${res.status}`);

        // Stash for reuse below.
        globalThis.__cookie = cookie;
        globalThis.__csrf = csrfToken;
    }

    // 2. GET /accounts (the page itself) is served regardless of the Supervisor's state.
    {
        const res = await fetch(`${BASE}/accounts`, { headers: { Cookie: globalThis.__cookie } });
        const html = await res.text();
        record("GET /accounts serves the Accounts page", res.status === 200 && html.includes("accountsGrid"));
    }

    // 3. Now bring up a real Supervisor (AccountManager + ControlServer) on the same socket path.
    const fakeWorker = path.join(__dirname, "..", "..", "scripts", "__fixtures__", "fake-worker.mjs");
    const manager = new AccountManager({ projectRoot: tmpRoot, workerEntry: fakeWorker, stopTimeoutMs: 1500 });
    await manager.init();
    const control = new ControlServer({ accountManager: manager });
    await control.start();

    {
        const res = await fetch(`${BASE}/api/accounts`, { headers: { Cookie: globalThis.__cookie } });
        const data = await res.json();
        record("GET /api/accounts succeeds once the Supervisor is up, and includes the auto-created default account",
            res.status === 200 && data.accounts.some((a) => a.accountId === "default"));
    }

    // 4. Create an account through the Dashboard API.
    let createdId = null;
    {
        const res = await fetch(`${BASE}/api/accounts`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: globalThis.__cookie, "X-CSRF-Token": globalThis.__csrf },
            body: JSON.stringify({}),
        });
        const data = await res.json();
        createdId = data.account?.accountId;
        record("POST /api/accounts creates a new account", res.status === 201 && !!createdId);
    }

    // 5. Start it through the Dashboard API, then confirm status via GET /api/accounts/:id/status.
    {
        const startRes = await fetch(`${BASE}/api/accounts/${createdId}/start`, {
            method: "POST",
            headers: { Cookie: globalThis.__cookie, "X-CSRF-Token": globalThis.__csrf },
        });
        record("POST /api/accounts/:id/start succeeds", startRes.status === 200);

        await new Promise((r) => setTimeout(r, 400));
        const statusRes = await fetch(`${BASE}/api/accounts/${createdId}/status`, { headers: { Cookie: globalThis.__cookie } });
        const statusData = await statusRes.json();
        record("GET /api/accounts/:id/status reflects the real worker (connecting, after fake-worker's READY)",
            statusRes.status === 200 && statusData.status === "connecting");
    }

    // 6. Reject a path-traversal-looking account id outright (400, never
    // reaches AccountManager). Note: a *literal* ".." in the URL gets
    // collapsed by the WHATWG URL parser (new URL(req.url, ...) in
    // server.js) before this code ever sees it - which is also safe, just
    // via a different, earlier mechanism. To actually exercise THIS
    // route's own validateAccountId-equivalent check, this uses a
    // percent-encoded traversal attempt, which the URL parser does NOT
    // collapse (it stays one literal path segment until decodeURIComponent
    // runs inside matchAccountsRoute).
    {
        const res = await fetch(`${BASE}/api/accounts/%2e%2e%2f%2e%2e%2fetc`, { headers: { Cookie: globalThis.__cookie } });
        record("GET /api/accounts/:id rejects an encoded path-traversal id with 400", res.status === 400, `got ${res.status}`);

        const literalRes = await fetch(`${BASE}/api/accounts/../../etc`, { headers: { Cookie: globalThis.__cookie } });
        record("A literal '../' in the URL never even reaches /api/accounts (collapsed by URL parsing first) - still not a 200/500",
            literalRes.status !== 200 && literalRes.status !== 500, `got ${literalRes.status}`);
    }

    // 7. Stop it, then delete it.
    {
        const stopRes = await fetch(`${BASE}/api/accounts/${createdId}/stop`, {
            method: "POST",
            headers: { Cookie: globalThis.__cookie, "X-CSRF-Token": globalThis.__csrf },
        });
        record("POST /api/accounts/:id/stop succeeds", stopRes.status === 200);

        const delRes = await fetch(`${BASE}/api/accounts/${createdId}`, {
            method: "DELETE",
            headers: { Cookie: globalThis.__cookie, "X-CSRF-Token": globalThis.__csrf },
        });
        record("DELETE /api/accounts/:id succeeds", delRes.status === 200);

        const listRes = await fetch(`${BASE}/api/accounts`, { headers: { Cookie: globalThis.__cookie } });
        const listData = await listRes.json();
        record("Deleted account no longer appears in GET /api/accounts", Array.isArray(listData.accounts) && !listData.accounts.some((a) => a.accountId === createdId));
    }

    // 8. A request with no CSRF token is rejected on a mutating account route (same protection every other mutating route already has).
    {
        const res = await fetch(`${BASE}/api/accounts`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: globalThis.__cookie },
            body: JSON.stringify({}),
        });
        record("POST /api/accounts without a CSRF token is rejected (403)", res.status === 403);
    }

    await control.stop();
    stopDashboard();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}

    const failed = results.filter((r) => !r.pass).length;
    console.log(`\n${results.length - failed}/${results.length} passed.`);
    if (failed > 0) process.exit(1);
}

run().catch((e) => {
    console.error("Test run crashed:", e);
    process.exit(1);
});
