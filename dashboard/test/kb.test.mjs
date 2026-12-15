import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { startDashboard, stopDashboard } from "../server.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_FILE = path.join(dir, "..", "data", "admin.json");
const PORT = 8796;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { username: "kbadmin", password: "Kb-Admin-1234!" };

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
    ["POST", "/api/users/role", { username: "kbadmin", role: "user" }], ["POST", "/api/users/disable", { username: "kbadmin", disabled: true }],
    ["POST", "/api/users/reset-password", { username: "kbadmin", newPassword: "Hacked-Pass-123!" }],
    ["GET", "/api/dev/security-code"], ["POST", "/api/dev/security-code/rotate"],
    ["GET", "/api/backups"], ["POST", "/api/backups"], ["GET", "/api/audit"], ["GET", "/api/accounts"], ["POST", "/api/accounts"],
    ["POST", "/api/bot/restart"], ["POST", "/api/plugins/reload"],
];

async function run() {
    fs.rmSync(ADMIN_FILE, { force: true });
    const kbFile = path.join(dir, "..", "data", "knowledge-base.json");
    fs.rmSync(kbFile, { force: true });
    startDashboard({ getPlugins: () => ({}), reloadAllPlugins: async () => {}, getBotStatus: () => ({ online: true }), getStats: () => ({}), getHistoryPath: () => path.join(dir, "none.txt") });
    await new Promise((r) => setTimeout(r, 300));

    const admin = await login(ADMIN);
    for (const [username, role] of [["kbviewer", "viewer"], ["kbmanager", "manager"]]) await call(admin, "POST", "/api/users", { username, password: "Strong-Pass-123!", role });
    const viewer = await login({ username: "kbviewer", password: "Strong-Pass-123!" });
    const manager = await login({ username: "kbmanager", password: "Strong-Pass-123!" });

    const list = await (await call(viewer, "GET", "/api/kb")).json();
    check("viewer reads seeded entries", list.items.length >= 10 && list.canEdit === false, String(list.items?.length));
    const item = { title: "مشكلة تجريبية", category: "عام", solution: "حل تجريبي", problem: "" };
    check("viewer cannot add", (await call(viewer, "POST", "/api/kb", item)).status === 403);
    check("viewer cannot delete", (await call(viewer, "POST", "/api/kb/delete", { id: "seed-1" })).status === 403);
    check("anonymous cannot read", (await call(null, "GET", "/api/kb")).status === 401);
    check("write without CSRF rejected", (await call({ cookie: manager.cookie }, "POST", "/api/kb", item)).status === 403);
    const added = await call(manager, "POST", "/api/kb", item);
    const addedBody = await added.json();
    check("manager adds", added.status === 200 && Boolean(addedBody.item?.id));
    check("admin edits", (await call(admin, "POST", "/api/kb/update", { ...item, id: addedBody.item.id, solution: "حل معدّل" })).status === 200);
    check("invalid entry rejected", (await call(admin, "POST", "/api/kb", { title: "x", solution: "" })).status === 400);
    const after = await (await call(viewer, "GET", "/api/kb")).json();
    check("viewer sees the edit", after.items[0].solution === "حل معدّل");
    check("admin deletes", (await call(admin, "POST", "/api/kb/delete", { id: addedBody.item.id })).status === 200);
    check("delete of missing id is 404", (await call(admin, "POST", "/api/kb/delete", { id: "nope" })).status === 404);

    fs.rmSync(kbFile, { force: true });
    stopDashboard();
    process.exit(failed ? 1 : 0);
}

run();
