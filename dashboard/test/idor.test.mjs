import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { startDashboard, stopDashboard } from "../server.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_FILE = path.join(dir, "..", "data", "admin.json");
const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { username: "idoradmin", password: "Idor-Admin-123!" };

process.env.DASHBOARD_ENABLED = "true";
process.env.DASHBOARD_HOST = "127.0.0.1";
process.env.DASHBOARD_PORT = String(PORT);
process.env.DASHBOARD_ADMIN_USER = ADMIN.username;
process.env.DASHBOARD_ADMIN_PASSWORD = ADMIN.password;

let failed = 0;
const check = (name, ok, note = "") => {
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"} - ${name}${note ? " :: " + note : ""}`);
};

async function login(creds) {
    const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(creds) });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, cookie: (res.headers.get("set-cookie") || "").split(";")[0], csrf: body.csrfToken };
}

const call = (s, method, url, body) =>
    fetch(`${BASE}${url}`, {
        method,
        headers: { "Content-Type": "application/json", Cookie: s?.cookie || "", "X-CSRF-Token": s?.csrf || "" },
        body: body ? JSON.stringify(body) : undefined,
    });

const PROTECTED = [
    ["GET", "/api/users"], ["POST", "/api/users", { username: "x1x1x1", password: "Aa-123456789!", role: "admin" }],
    ["POST", "/api/users/role", { username: "idoradmin", role: "user" }], ["POST", "/api/users/disable", { username: "idoradmin", disabled: true }],
    ["POST", "/api/users/reset-password", { username: "idoradmin", newPassword: "Hacked-Pass-123!" }],
    ["GET", "/api/dev/security-code"], ["POST", "/api/dev/security-code/rotate"],
    ["GET", "/api/backups"], ["POST", "/api/backups"], ["GET", "/api/audit"], ["GET", "/api/accounts"], ["POST", "/api/accounts"],
    ["POST", "/api/bot/restart"], ["POST", "/api/plugins/reload"],
];

async function run() {
    fs.rmSync(ADMIN_FILE, { force: true });
    startDashboard({
        getPlugins: () => ({}), reloadAllPlugins: async () => {}, getBotStatus: () => ({ online: true }),
        getStats: () => ({}), getHistoryPath: () => path.join(dir, "none.txt"),
    });
    await new Promise((r) => setTimeout(r, 300));

    const admin = await login(ADMIN);
    check("admin login works", admin.status === 200 && Boolean(admin.csrf));
    for (const [username, role] of [["viewonly", "viewer"], ["mgrtest", "manager"]]) {
        const res = await call(admin, "POST", "/api/users", { username, password: "Strong-Pass-123!", role });
        check(`admin creates ${role}`, res.status === 200, String(res.status));
    }

    for (const who of ["viewonly", "mgrtest"]) {
        const s = await login({ username: who, password: "Strong-Pass-123!" });
        for (const [method, url, body] of PROTECTED) {
            if (method === "GET" && who === "viewonly") continue;
            if (who === "mgrtest" && ["/api/users/role", "/api/users/reset-password", "/api/users/disable", "/api/users", "/api/audit", "/api/accounts", "/api/plugins/reload"].includes(url)) continue;
            const res = await call(s, method, url, body);
            check(`${who} cannot ${method} ${url}`, res.status === 401 || res.status === 403 || res.status === 404, String(res.status));
        }
        const noCsrf = await call({ cookie: s.cookie }, "POST", "/api/users/reset-password", { username: "idoradmin", newPassword: "Hacked-Pass-123!" });
        check(`${who} write without CSRF is rejected`, noCsrf.status === 403 || noCsrf.status === 401, String(noCsrf.status));
    }

    const anon = await call(null, "GET", "/api/users");
    check("anonymous is rejected", anon.status === 401);
    const stillAdmin = await login(ADMIN);
    check("admin password unchanged after attempts", stillAdmin.status === 200);

    stopDashboard();
    process.exit(failed ? 1 : 0);
}

run();
