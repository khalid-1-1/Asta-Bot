import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { startDashboard, stopDashboard } from "../server.js";
import { getDevAccessCodeService } from "../../core/security/devAccessCode.js";
import { createAuthStore } from "../lib/auth-store.js";
import { roleHasPermission, canManageTarget, canAssignRole, PERM, ROLES } from "../lib/roles.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = ["primaryowner", "Owner-Pass-123!"];

process.env.DASHBOARD_ENABLED = "true";
process.env.DASHBOARD_HOST = "127.0.0.1";
process.env.DASHBOARD_PORT = String(PORT);
process.env.DASHBOARD_ADMIN_USER = OWNER[0];
process.env.DASHBOARD_ADMIN_PASSWORD = OWNER[1];
process.env.DASHBOARD_ADMIN_USER_2 = "";
process.env.DEV_ACCESS_CODE_FILE = path.join(DATA_DIR, "rbac-dev-access.json");

const results = [];
const record = (name, pass, notes = "") => {
    results.push({ name, pass });
    console.log(`${pass ? "PASS" : "FAIL"} - ${name}${notes ? " :: " + notes : ""}`);
};

for (const f of ["admin.json", "settings.json", "scheduler.json", "audit.log", "rbac-dev-access.json"]) {
    try { fs.rmSync(path.join(DATA_DIR, f), { force: true }); } catch (e) {}
}

const context = {
    getPlugins: () => ({}),
    reloadAllPlugins: async () => {},
    getBotStatus: () => ({ online: true, uptimeSeconds: 1 }),
    getStats: () => ({ totalCommands: 0, totalErrors: 0, topCommands: [], commandUsage: {}, knownUsers: 0, knownChats: 0 }),
    getHistoryPath: () => path.join(DATA_DIR, "rbac-history.txt"),
    getHealth: () => ({ online: true }),
    getWatchdogReport: () => ({ ok: true }),
    restartBot: () => {},
    getAdvancedStats: () => ({ today: { commands: 0, errors: 0 }, weekly: { commands: 0, errors: 0 }, usageByHour: new Array(24).fill(0), dailyUsage: [], mostUsedPlugins: [], retentionDays: 30 }),
    getAlertInputs: () => ({ reconnectTimestamps: [], memoryUsageBytes: 1, errorTimestamps: [], pluginErrors: [] }),
    setPluginEnabled: () => ({ ok: true }),
    getPluginStateInfo: () => null,
    getLastPluginReload: () => new Date().toISOString(),
};

async function login(username, password) {
    const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
    const data = await res.json().catch(() => ({}));
    const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
    return { status: res.status, data, h: { Cookie: cookie, "Content-Type": "application/json", "X-CSRF-Token": data.csrfToken || "" } };
}
async function call(who, method, url, body) {
    const res = await fetch(`${BASE}${url}`, { method, headers: who.h, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
}

let started = false;
async function run() {
    startDashboard(context);
    await new Promise((r) => setTimeout(r, 250));
    const store = createAuthStore(DATA_DIR);
    const owner = await login(...OWNER);

    const PW = (n) => `Zq9-${n.length}-Strong-Pass!`;
    const mk = async (username, role) => (await call(owner, "POST", "/api/users", { username, password: PW(username), role })).status;
    const s1 = await mk("adm1", "admin");
    const s2 = await mk("adm2", "admin");
    const s3 = await mk("mgr1", "manager");
    const s4 = await mk("mgr2", "manager");
    const s5 = await mk("view1", "viewer");
    record("owner creates admin, manager and viewer accounts", [s1, s2, s3, s4, s5].every((x) => x === 200), [owner.status, s1, s2, s3, s4, s5].join(","));

    const mgr1 = store.getUser("mgr1");
    const mgr2 = store.getUser("mgr2");
    store.createUser({ username: "usr1", password: PW("usr1"), role: "user", createdBy: "primaryowner", managerId: mgr1.userId });
    store.createUser({ username: "usr2", password: PW("usr2"), role: "user", createdBy: "primaryowner", managerId: mgr2.userId });
    store.createUser({ username: "usr3", password: PW("usr3"), role: "user", createdBy: "mgr1" });
    store.createUser({ username: "usr4", password: PW("usr4"), role: "user", createdBy: "primaryowner" });

    const adm1 = await login("adm1", PW("adm1"));
    const mgrA = await login("mgr1", PW("mgr1"));
    const view = await login("view1", PW("view1"));

    const admOnOwner = [
        (await call(adm1, "POST", "/api/users/role", { username: OWNER[0], role: "user" })).status,
        (await call(adm1, "POST", "/api/users/disable", { username: OWNER[0], disabled: true })).status,
        (await call(adm1, "POST", "/api/users/delete", { username: OWNER[0] })).status,
        (await call(adm1, "POST", "/api/users/reset-password", { username: OWNER[0], newPassword: PW("hijack") })).status,
    ];
    record("admin cannot change, disable, delete or reset the responsible developer", admOnOwner.every((x) => x === 400 || x === 403) && (await login(...OWNER)).status === 200, admOnOwner.join(","));

    const admOnAdmin = [
        (await call(adm1, "POST", "/api/users/role", { username: "adm2", role: "viewer" })).status,
        (await call(adm1, "POST", "/api/users/disable", { username: "adm2", disabled: true })).status,
        (await call(adm1, "POST", "/api/users/reset-password", { username: "adm2", newPassword: PW("hijack") })).status,
    ];
    record("admin cannot manage another admin", admOnAdmin.every((x) => x === 403) && store.getUser("adm2").role === "admin" && !store.getUser("adm2").disabled, admOnAdmin.join(","));

    const admEscalate = [
        (await call(adm1, "POST", "/api/users", { username: "evil1", password: PW("evil1"), role: "admin" })).status,
        (await call(adm1, "POST", "/api/users/role", { username: "view1", role: "admin" })).status,
        (await call(adm1, "POST", "/api/users/role", { username: "adm1", role: "manager" })).status,
    ];
    record("admin cannot create or promote admins and cannot change their own role", admEscalate.every((x) => x === 403) && !store.getUser("evil1") && store.getUser("adm1").role === "admin", admEscalate.join(","));
    record("admin can manage managers and users", (await call(adm1, "POST", "/api/users/disable", { username: "usr4", disabled: true })).status === 200 && (await call(adm1, "POST", "/api/users/disable", { username: "usr4", disabled: false })).status === 200);

    const ownerView = await call(owner, "GET", "/api/dev/security-code");
    record("responsible developer sees the security code", ownerView.status === 200 && /^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/.test(ownerView.data.code || ""), String(ownerView.data.code || "").length);
    const codeRaw = ownerView.data.code;
    const others = [];
    for (const who of [adm1, mgrA, view]) {
        const r = await call(who, "GET", "/api/dev/security-code");
        others.push(r.status);
        if (JSON.stringify(r.data).includes(codeRaw)) others.push("leak");
    }
    record("admin, manager and viewer cannot read the security code", others.every((x) => x === 403), others.join(","));
    const rot = await call(adm1, "POST", "/api/dev/security-code/rotate", {});
    record("admin cannot renew the security code", rot.status === 403);
    const noCsrf = await fetch(`${BASE}/api/dev/security-code/rotate`, { method: "POST", headers: { Cookie: owner.h.Cookie, "Content-Type": "application/json" }, body: "{}" });
    record("renewing the code without a CSRF token is refused", noCsrf.status === 403);
    const rot2 = await call(owner, "POST", "/api/dev/security-code/rotate", {});
    record("responsible developer renews the code and it changes", rot2.status === 200 && rot2.data.code !== codeRaw);
    const modeDenied = [(await call(adm1, "POST", "/api/dev/security-code/mode", { oneTime: true })).status, (await call(mgrA, "POST", "/api/dev/security-code/mode", { oneTime: true })).status];
    record("only the responsible developer can switch the code to one-time use", modeDenied.every((x) => x === 403) && getDevAccessCodeService().view().oneTime === false, modeDenied.join(","));
    const svc = getDevAccessCodeService();
    const dailyOk = svc.verify({ actorKey: "t:1", submitted: svc.view().code }).ok && svc.verify({ actorKey: "t:1", submitted: svc.view().code }).ok;
    record("daily mode: the same code works repeatedly until midnight UTC", dailyOk);
    const modeOn = await call(owner, "POST", "/api/dev/security-code/mode", { oneTime: true });
    const first = svc.verify({ actorKey: "t:2", submitted: svc.view().code });
    const second = svc.verify({ actorKey: "t:2", submitted: svc.view().code });
    record("one-time mode: a code is accepted once, then refused as used", modeOn.status === 200 && modeOn.data.oneTime === true && first.ok === true && second.ok === false && second.reason === "used");
    const afterUse = await call(owner, "GET", "/api/dev/security-code");
    record("the dashboard shows that the code was used", afterUse.data.used === true);
    await call(owner, "POST", "/api/dev/security-code/rotate", {});
    record("renewing the code makes a fresh one usable again", svc.verify({ actorKey: "t:3", submitted: svc.view().code }).ok === true);
    await call(owner, "POST", "/api/dev/security-code/mode", { oneTime: false });
    const unauth = await fetch(`${BASE}/api/dev/security-code`);
    record("the code is not reachable without a session", unauth.status === 401);

    const listM = await call(mgrA, "GET", "/api/users");
    const names = (listM.data.users || []).map((u) => u.username).sort();
    record("manager lists only subordinate users (assigned or created by them)", listM.status === 200 && JSON.stringify(names) === JSON.stringify(["usr1", "usr3"]), names.join(","));
    record("manager is offered only the user role and holds no owner-only permissions", JSON.stringify(listM.data.assignableRoles) === '["user"]' && !roleHasPermission(ROLES.MANAGER, PERM.INSTALL_CODES) && !roleHasPermission(ROLES.MANAGER, PERM.MANAGERS_ASSIGN) && !roleHasPermission(ROLES.ADMIN, PERM.INSTALL_CODES));

    const mgrOut = [
        (await call(mgrA, "POST", "/api/users/disable", { username: "usr2", disabled: true })).status,
        (await call(mgrA, "POST", "/api/users/disable", { username: "usr4", disabled: true })).status,
        (await call(mgrA, "POST", "/api/users/reset-password", { username: "usr2", newPassword: PW("hijack") })).status,
        (await call(mgrA, "POST", "/api/users/disable", { username: "mgr2", disabled: true })).status,
        (await call(mgrA, "POST", "/api/users/disable", { username: "adm1", disabled: true })).status,
        (await call(mgrA, "POST", "/api/users/disable", { username: OWNER[0], disabled: true })).status,
    ];
    record("manager cannot touch users of another manager, unassigned users, managers, admins or the developer", mgrOut.every((x) => x === 403) && !store.getUser("usr2").disabled && !store.getUser("usr4").disabled, mgrOut.join(","));
    const mgrIn = [
        (await call(mgrA, "POST", "/api/users/disable", { username: "usr1", disabled: true })).status,
        (await call(mgrA, "POST", "/api/users/disable", { username: "usr1", disabled: false })).status,
        (await call(mgrA, "POST", "/api/users/disable", { username: "usr3", disabled: true })).status,
        (await call(mgrA, "POST", "/api/users/disable", { username: "usr3", disabled: false })).status,
    ];
    record("manager manages their own subordinate users", mgrIn.every((x) => x === 200), mgrIn.join(","));
    const mgrSelf = [
        (await call(mgrA, "POST", "/api/users/role", { username: "mgr1", role: "admin" })).status,
        (await call(mgrA, "POST", "/api/users/role", { username: "usr1", role: "admin" })).status,
        (await call(mgrA, "POST", "/api/users/role", { username: "usr1", role: "manager" })).status,
    ];
    record("manager cannot change their own role or promote a subordinate", mgrSelf.every((x) => x === 403) && store.getUser("mgr1").role === "manager" && store.getUser("usr1").role === "user", mgrSelf.join(","));

    const assignDenied = [
        (await call(adm1, "POST", "/api/users/manager", { username: "usr4", manager: "mgr1" })).status,
        (await call(mgrA, "POST", "/api/users/manager", { username: "usr4", manager: "mgr1" })).status,
        (await call(view, "POST", "/api/users/manager", { username: "usr4", manager: "mgr1" })).status,
    ];
    record("only the responsible developer can assign users to managers", assignDenied.every((x) => x === 403) && !store.getUser("usr4").managerId, assignDenied.join(","));
    const assign = await call(owner, "POST", "/api/users/manager", { username: "usr4", manager: "mgr1" });
    record("responsible developer assigns a user to a manager", assign.status === 200 && store.getUser("usr4").managerId === mgr1.userId);
    record("the assigned user appears in the manager's list and record shows who assigned", (await call(mgrA, "GET", "/api/users")).data.users.some((u) => u.username === "usr4") && store.getUser("usr4").managerAssignedBy === OWNER[0]);
    const move = await call(owner, "POST", "/api/users/manager", { username: "usr4", manager: "mgr2" });
    record("user moves from one manager to another", move.status === 200 && store.getUser("usr4").managerId === mgr2.userId && !(await call(mgrA, "GET", "/api/users")).data.users.some((u) => u.username === "usr4"));
    record("manager assignment rejects non-managers and non-users", (await call(owner, "POST", "/api/users/manager", { username: "usr4", manager: "adm1" })).status === 400 && (await call(owner, "POST", "/api/users/manager", { username: "adm2", manager: "mgr1" })).status === 400);
    const unassign = await call(owner, "POST", "/api/users/manager", { username: "usr4", manager: null });
    record("manager can be removed from a user", unassign.status === 200 && !store.getUser("usr4").managerId);

    const mgrCreates = await call(mgrA, "POST", "/api/users", { username: "viewbymgr", password: PW("viewbymgr"), role: "viewer" });
    record("manager cannot create viewers, admins or managers", mgrCreates.status === 403 && !store.getUser("viewbymgr"));

    store.changeRole("mgr1", "viewer");
    record("demoting a manager releases their subordinates", !store.getUser("usr1").managerId && store.getUser("usr3").createdBy === "mgr1" && store.inManagerScope(store.getUser("mgr1"), store.getUser("usr3")) === false);

    record("permission helpers: hierarchy matrix", canManageTarget("owner", "admin") && !canManageTarget("admin", "owner") && !canManageTarget("admin", "admin") && canManageTarget("admin", "manager") && !canManageTarget("manager", "manager") && !canAssignRole("admin", "admin") && canAssignRole("owner", "admin") && !canAssignRole("viewer", "user"));

    const audit = await call(owner, "GET", "/api/audit");
    const text = JSON.stringify(audit.data);
    record("audit log recorded denied attempts, code access and manager assignment", audit.status === 200 && text.includes("security_violation") && text.includes("dev_code_access") && text.includes("manager_assigned") && text.includes("dev_code_rotate"));
    const sr = await call(owner, "GET", "/api/audit?action=manager_assigned&result=success");
    record("audit search filters by action and result", sr.status === 200 && sr.data.entries.length >= 3 && sr.data.entries.every((e) => e.action === "manager_assigned" && e.result === "success"));
    const exp = await fetch(`${BASE}/api/audit/export?q=usr4`, { headers: owner.h });
    const csv = await exp.text();
    record("audit export returns a CSV with a header and matching rows", exp.status === 200 && /text\/csv/.test(exp.headers.get("content-type")) && csv.includes("timestamp,action,result,admin,target") && csv.includes("usr4"));
    const expDenied = [(await fetch(`${BASE}/api/audit/export`, { headers: mgrA.h })).status, (await fetch(`${BASE}/api/audit/export`, { headers: view.h })).status];
    record("managers and viewers cannot export the audit log", expDenied.every((x) => x === 403), expDenied.join(","));
    const auditAsManager = await fetch(`${BASE}/api/audit`, { method: "DELETE", headers: mgrA.h });
    record("audit log cannot be deleted through the API", auditAsManager.status === 404 || auditAsManager.status === 405 || auditAsManager.status === 403);

    const legacy = createAuthStore(fs.mkdtempSync(path.join(DATA_DIR, "legacy-")));
    record("migration: accounts saved before this version load, keep their data and fall back to created-by scope", (() => {
        const dir = fs.mkdtempSync(path.join(DATA_DIR, "legacy2-"));
        const old = { accounts: [
            { userId: "u_o", username: "boss", salt: "aa", hash: "bb", role: "owner", isPrimaryOwner: true, disabled: false, createdAt: "2024-01-01T00:00:00.000Z", createdBy: "bootstrap" },
            { userId: "u_m", username: "oldmgr", salt: "aa", hash: "bb", role: "manager", disabled: false, createdAt: "2024-01-01T00:00:00.000Z", createdBy: "boss" },
            { userId: "u_u", username: "olduser", salt: "aa", hash: "bb", role: "user", disabled: false, createdAt: "2024-01-01T00:00:00.000Z", createdBy: "oldmgr" },
        ] };
        fs.writeFileSync(path.join(dir, "admin.json"), JSON.stringify(old));
        const st = createAuthStore(dir);
        const m = st.getUser("oldmgr");
        const u = st.getUser("olduser");
        const ok = m.role === "manager" && u.role === "user" && st.inManagerScope(m, u) && st.listManagedBy(m).length === 1;
        fs.rmSync(dir, { recursive: true, force: true });
        return ok;
    })());
    for (const d of fs.readdirSync(DATA_DIR)) if (d.startsWith("legacy")) fs.rmSync(path.join(DATA_DIR, d), { recursive: true, force: true });
    void legacy;

    for (const f of ["rbac-dev-access.json", "rbac-history.txt"]) try { fs.rmSync(path.join(DATA_DIR, f), { force: true }); } catch (e) {}
    await stopDashboard();
    const failed = results.filter((r) => !r.pass);
    console.log(`\n${results.length - failed.length}/${results.length} passed.`);
    if (failed.length) process.exitCode = 1;
}

run().catch((e) => {
    console.error("rbac test crashed:", e);
    process.exitCode = 1;
});
