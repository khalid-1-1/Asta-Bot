import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "asta-acc-"));
const { createAuthStore } = await import("../dashboard/lib/auth-store.js");
const { createProvisioner } = await import("../dashboard/lib/provisioning.js");
const { createMyRoutes } = await import("../dashboard/lib/my-routes.js");
const roles = await import("../dashboard/lib/roles.js");

const authStore = createAuthStore(tmp);

const accounts = new Map();
let counter = 0;
const calls = [];
const supervisor = {
  async ensureOwnerAccount(userId) {
    for (const a of accounts.values()) if (a.ownerUserId === userId) return { account: a, created: false };
    const id = `acc_${++counter}`;
    const a = { accountId: id, ownerUserId: userId, status: "offline", worker: null };
    accounts.set(id, a);
    return { account: a, created: true };
  },
  async getAccount(id) { return accounts.get(id) || null; },
  async deleteAccount(id) { accounts.delete(id); },
  async clearSession(id) { calls.push(["clearSession", id]); return accounts.get(id); },
  async disconnectAccount(id) { calls.push(["disconnect", id]); return accounts.get(id); },
  async startAccount(id) { calls.push(["start", id]); return accounts.get(id); },
};

const provisioner = createProvisioner({ authStore, supervisor });
const limiter = { check: () => ({ allowed: true }) };
const out = [];
const routes = createMyRoutes({
  sendJson: (res, status, body) => out.push({ status, body }),
  sendError: (res, status, message) => out.push({ status, error: message }),
  readJsonBody: async () => ({}),
  requireCsrf: () => true,
  getSupervisor: () => supervisor,
  mapAccountError: (e, msg, status) => ({ status, message: msg }),
  auditLog: { recordAudit: () => {} },
  notifications: {},
  authStore,
  sessionStore: {},
  provisioner,
  actionLimiter: limiter, pairLimiter: limiter, settingsLimiter: limiter, deleteLimiter: limiter,
  readLogPage: () => ({}), redactLogEntries: (x) => x, LOG_CATEGORIES: [], logsPageSize: 50,
  buildClearCookie: () => "", isHttps: () => false, getDevelopers: () => [], identityStore: { get: () => null },
});

const call = async (user, method, pathname) => {
  out.length = 0;
  await routes({ method, headers: {}, url: pathname }, {}, pathname, { session: { username: user.username, csrfToken: "t" }, user });
  return out.at(-1);
};

const fresh = (username) => authStore.getUserById(authStore.registerUser({ username, password: "Str0ng!Pass#9x" }).userId);

test("a registered user owns an independent bot", async () => {
  const u = fresh("alice_user");
  const { user: linked, accountId } = await provisioner.ensureProvisioned(u);
  assert.match(accountId, /^acc_/);
  assert.equal(linked.accountId, accountId);
  assert.equal(accounts.get(accountId).ownerUserId, u.userId);
});

test("changing the rank to developer keeps the existing bot and never swaps it for the default bot", async () => {
  const u = fresh("bob_user");
  const { accountId } = await provisioner.ensureProvisioned(u);
  authStore.changeRole("bob_user", "admin");
  const after = authStore.getUserById(u.userId);
  assert.equal(after.role, "admin");
  assert.equal(after.accountId, accountId);
  assert.equal(after.provisioning, "complete");
  assert.equal(roles.canOwnBot(after.role), true);
  const res = await call(after, "GET", "/api/my/whatsapp");
  assert.equal(res.status, 200);
  assert.ok(res.body.ok);
  authStore.changeRole("bob_user", "manager");
  assert.equal(authStore.getUserById(u.userId).accountId, accountId);
  authStore.changeRole("bob_user", "user");
  assert.equal(authStore.getUserById(u.userId).accountId, accountId);
});

test("a developer without a bot can install an independent one (not the default account)", async () => {
  const dev = authStore.createUser({ username: "carol_dev", password: "Str0ng!Pass#9x", role: "admin", createdBy: "test" });
  const res = await call(authStore.getUserById(dev.userId), "GET", "/api/my/whatsapp");
  assert.equal(res.status, 200);
  const stored = authStore.getUserById(dev.userId);
  assert.match(stored.accountId, /^acc_/);
  assert.notEqual(stored.accountId, "default");
  assert.equal(accounts.get(stored.accountId).ownerUserId, dev.userId);
});

test("another account cannot control a user's bot (ownership mismatch is forbidden)", async () => {
  const a = fresh("dave_user");
  const b = fresh("erin_user");
  const { accountId: aId } = await provisioner.ensureProvisioned(a);
  await provisioner.ensureProvisioned(b);
  const forged = { ...authStore.getUserById(b.userId), accountId: aId, provisioning: "complete" };
  const res = await call(forged, "POST", "/api/my/whatsapp/clear-session");
  assert.equal(res.status, 403);
  assert.ok(!calls.some((c) => c[0] === "clearSession" && c[1] === aId));
});

test("clear-session acts only on the caller's own bot", async () => {
  const u = fresh("frank_user");
  const { accountId } = await provisioner.ensureProvisioned(u);
  const other = fresh("gina_user");
  const { accountId: otherId } = await provisioner.ensureProvisioned(other);
  const res = await call(authStore.getUserById(u.userId), "POST", "/api/my/whatsapp/clear-session");
  assert.equal(res.status, 200);
  assert.deepEqual(calls.filter((c) => c[0] === "clearSession").at(-1), ["clearSession", accountId]);
  assert.ok(!calls.some((c) => c[0] === "clearSession" && c[1] === otherId));
});

test("roles: system administration stays separate from bot ownership", () => {
  assert.equal(roles.roleHasPermission(roles.ROLES.USER, "users.manage"), false);
  assert.equal(roles.canOwnBot(roles.ROLES.USER), true);
  assert.equal(roles.canOwnBot(roles.ROLES.ADMIN), true);
  assert.equal(roles.canOwnBot(roles.ROLES.PENDING), false);
});

test("supervisor clearConnectionFiles removes only the target account's auth and cache and keeps data", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asta-sup-"));
  const mk = (id) => {
    for (const d of ["auth", "cache", "data"]) {
      fs.mkdirSync(path.join(root, "accounts", id, d), { recursive: true });
      fs.writeFileSync(path.join(root, "accounts", id, d, "f.json"), "{}");
    }
  };
  mk("acc_a"); mk("acc_b");
  const { AccountManager } = await import("../core/account/AccountManager.js");
  const mgr = Object.create(AccountManager.prototype);
  mgr.projectRoot = root;
  const touched = [];
  mgr.accounts = new Map([["acc_a", { context: { paths: { auth: path.join(root, "accounts", "acc_a", "auth") } }, worker: null }]]);
  mgr.logger = { info() {}, warn() {}, error() {} };
  mgr.numberGuard = { release() {} };
  mgr.stopAccount = async () => true;
  mgr.startAccount = async (id) => { touched.push(["start", id]); };
  mgr._touchRecord = (id, patch) => touched.push(["touch", id, patch.status]);
  mgr._saveRegistry = async () => {};
  mgr.getAccount = (id) => ({ accountId: id });
  await mgr.clearConnectionFiles("acc_a", { reason: "logged_out" });
  assert.deepEqual(fs.readdirSync(path.join(root, "accounts", "acc_a", "auth")), []);
  assert.deepEqual(fs.readdirSync(path.join(root, "accounts", "acc_a", "cache")), []);
  assert.deepEqual(fs.readdirSync(path.join(root, "accounts", "acc_a", "data")), ["f.json"]);
  assert.deepEqual(fs.readdirSync(path.join(root, "accounts", "acc_b", "auth")), ["f.json"]);
  assert.deepEqual(fs.readdirSync(path.join(root, "accounts", "acc_b", "cache")), ["f.json"]);
  assert.ok(touched.some((t) => t[0] === "touch" && t[2] === "logged_out"));
  assert.ok(touched.some((t) => t[0] === "start" && t[1] === "acc_a"));

  mgr.accounts.set("acc_x", { context: { paths: { auth: path.join(root, "accounts", "acc_b", "auth") } }, worker: null });
  await assert.rejects(() => mgr.clearConnectionFiles("acc_x"), /Refusing to wipe/);
  assert.deepEqual(fs.readdirSync(path.join(root, "accounts", "acc_b", "auth")), ["f.json"]);
});

test("manual clear leaves the account stopped; a manual disconnect does not trigger the logout cleanup twice", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asta-sup2-"));
  fs.mkdirSync(path.join(root, "accounts", "acc_m", "auth"), { recursive: true });
  const { AccountManager } = await import("../core/account/AccountManager.js");
  const mgr = Object.create(AccountManager.prototype);
  mgr.projectRoot = root;
  const log = [];
  mgr.accounts = new Map([["acc_m", { context: { paths: { auth: path.join(root, "accounts", "acc_m", "auth") } }, worker: null }]]);
  mgr.logger = { info() {}, warn() {}, error() {} };
  mgr.numberGuard = { release() {} };
  mgr.stopAccount = async () => true;
  mgr.startAccount = async () => { log.push("start"); };
  mgr._touchRecord = (id, patch) => log.push(patch.status);
  mgr._saveRegistry = async () => {};
  mgr.getAccount = (id) => ({ accountId: id });
  await mgr.clearConnectionFiles("acc_m", { reason: "manual" });
  assert.deepEqual(log, ["offline"]);
});

test("only a real logout message triggers cleanup; disconnects, reconnects and restarts never do", async () => {
  const { AccountManager } = await import("../core/account/AccountManager.js");
  const { ToSupervisor } = await import("../core/account/ipc.js");
  const mgr = Object.create(AccountManager.prototype);
  const cleared = [];
  mgr.logger = { info() {}, warn() {}, error() {} };
  mgr.numberGuard = { release() {} };
  mgr._touchRecord = () => {};
  mgr._saveRegistry = async () => {};
  mgr.clearConnectionFiles = async (id, opts) => { cleared.push([id, opts.reason]); };
  const entry = () => ({ worker: { child: { kill() {}, send() {} }, status: "connected", pairing: {} } });
  const wait = () => new Promise((r) => setImmediate(() => setImmediate(r)));

  mgr._onWorkerMessage("acc_1", entry(), { type: ToSupervisor.DISCONNECTED });
  mgr._onWorkerMessage("acc_1", entry(), { type: ToSupervisor.CONNECTED, phoneNumber: "201000000009" });
  await wait();
  assert.deepEqual(cleared, []);

  mgr._onWorkerMessage("acc_1", entry(), { type: ToSupervisor.LOGGED_OUT });
  await wait();
  assert.deepEqual(cleared, [["acc_1", "logged_out"]]);

  mgr._manualLogout = new Set(["acc_2"]);
  mgr._onWorkerMessage("acc_2", entry(), { type: ToSupervisor.LOGGED_OUT });
  await wait();
  assert.equal(cleared.length, 1);
});
