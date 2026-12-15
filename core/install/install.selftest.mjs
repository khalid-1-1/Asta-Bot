/**
 * core/install/install.selftest.mjs
 * -----------------------------------------------------------------------
 * Unit + integration tests for the "تنصيب" command (plugins/إعدادات/install.js),
 * core/install/installPolicy.js, core/fileLock.js and the locking added to
 * dashboard/lib/auth-store.js.
 *
 * What is REAL here: the install command's execute()/sweep(), the install policy, the real
 * dashboard auth store (scrypt hashes, roles, primary owner) in a temp dir, the real provisioner
 * (dashboard/lib/provisioning.js), handlers/developer.js (DEV_NUMBERS / DEV_LIDS), the file lock
 * (also across real child processes) and the on-disk install-state.json.
 * What is FAKE: the WhatsApp socket (records messages), the Supervisor (in-memory accounts with
 * switchable failures), the audit sink, the clock, and the dynamic-owner store behind
 * handlers/permissions.js (that module imports chalk/jsonion, which are not needed to test the policy;
 * the fake mirrors permissions.isOwner / isProtectedTarget one-to-one).
 *
 * Numbers below are made-up test numbers - never real ones.
 * Run: node core/install/install.selftest.mjs
 */
import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
process.env.DEV_ACCESS_CODE_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "devcode-")), "dev-access.json");

// ---- test identities (set BEFORE handlers/developer.js is imported) ----
const DEV_PN = "201000000001";
const DEV_LID = "900000000001";
const DEV2_PN = "201000000009";
const OWNER_PN = "201000000002"; // dynamic WhatsApp owner stored by PN
const OWNER_LID_ONLY_PN = "201000000003"; // dynamic owner stored by LID only
const OWNER_LID = "800000000003";
const USER_PN = "201111111111";
const USER_LID = "700000000001";
const USER2_PN = "201222222222";
const CUSTOMER_PN = "201333333333";
process.env.DEV_NUMBERS = `${DEV_PN},${DEV2_PN}`;
process.env.DEV_LIDS = DEV_LID;

const { default: developer } = await import("../../handlers/developer.js");
const install = await import("../../plugins/إعدادات/install.js");
const { createInstallCommand, MSG, privateJidOf, readLimits, generatePassword, normalizePhone } = install;
const { createAuthStore } = await import("../../dashboard/lib/auth-store.js");
const { withFileLock, withFileLockSync, LockTimeoutError } = await import("../fileLock.js");
const policyMod = await import("./installPolicy.js");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS - ${name}`);
    passed++;
  } catch (e) {
    console.log(`FAIL - ${name}: ${e?.stack || e}`);
    failed++;
  }
}

// ---------------------------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------------------------
const norm = (id) => developer.normalize(id);

/** Mirrors handlers/permissions.js: isDeveloper / isOwner (developer OR dynamic owner) / isProtectedTarget. */
function makePermissions(owners = { jids: new Set(), lids: new Set() }) {
  const isDeveloper = ({ pn, lid } = {}) => developer.isDeveloper({ pn, lid });
  const isOwner = ({ pn, lid } = {}) => isDeveloper({ pn, lid }) || (norm(pn) && [...owners.jids].some((j) => norm(j) === norm(pn))) || (norm(lid) && [...owners.lids].some((l) => norm(l) === norm(lid)));
  const isProtectedTarget = (rawId) => {
    if (!rawId) return false;
    const id = String(rawId);
    const ctx = id.endsWith("@lid") ? { lid: id } : { pn: id };
    return isDeveloper(ctx) || isOwner(ctx);
  };
  return { isDeveloper, isOwner, isProtectedTarget, owners };
}

class SupervisorDown extends Error {
  constructor() {
    super("The Supervisor control channel is not available");
    this.name = "SupervisorUnavailableError";
  }
}

function makeSupervisor() {
  const accounts = new Map();
  let seq = 0;
  const sup = {
    accounts,
    down: false,
    failDelete: false,
    failCreateAfterCreating: false,
    failCreateBeforeCreating: false,
    createDelayMs: 0,
    codeCounter: 0,
    view(id) {
      const a = accounts.get(id);
      return a ? JSON.parse(JSON.stringify(a)) : null;
    },
    _check() {
      if (sup.down) throw new SupervisorDown();
    },
    async listAccounts() {
      sup._check();
      return [...accounts.keys()].map((id) => sup.view(id));
    },
    async getAccount(id) {
      sup._check();
      return sup.view(id);
    },
    async ensureOwnerAccount(ownerUserId) {
      sup._check();
      if (sup.createDelayMs) await new Promise((r) => setTimeout(r, sup.createDelayMs));
      if (sup.failCreateBeforeCreating) throw Object.assign(new Error("ACCOUNT_LIMIT"), { code: "ACCOUNT_LIMIT" });
      for (const a of accounts.values()) if (a.ownerUserId === ownerUserId) return { account: sup.view(a.accountId), created: false };
      const accountId = `acc_${++seq}`;
      accounts.set(accountId, { accountId, ownerUserId, status: "offline", worker: null });
      if (sup.failCreateAfterCreating) throw new Error("supervisor timed out after creating the account");
      return { account: sup.view(accountId), created: true };
    },
    async deleteAccount(id) {
      sup._check();
      if (!accounts.has(id)) throw new Error(`Account "${id}" does not exist`);
      if (sup.failDelete) throw new Error("EBUSY: cannot remove directory");
      accounts.delete(id);
      return true;
    },
    async startAccount(id) {
      sup._check();
      const a = accounts.get(id);
      a.worker = { status: "starting", pairing: { state: "waiting", code: null } };
      return sup.view(id);
    },
    async restartAccount(id) {
      return sup.startAccount(id);
    },
    async pairAccount(id) {
      sup._check();
      const a = accounts.get(id);
      a.worker = { status: "starting", pairing: { state: "pairing", code: `ABCD123${++sup.codeCounter % 10}` } };
    },
    connect(id) {
      const a = accounts.get(id);
      a.worker = { status: "connected", pairing: { state: "connected", code: null } };
    },
  };
  return sup;
}

function makeSock({ failSecretSends = false } = {}) {
  const sent = [];
  const sock = {
    sent,
    failSecretSends,
    failAll: false,
    lidMap: {}, // pn jid -> lid jid
    onWhatsAppThrows: false,
    async sendMessage(jid, content) {
      const text = content?.text || "";
      if (sock.failAll) throw new Error("socket closed");
      if (sock.failSecretSends && /كلمة السر|كود الربط/.test(text)) throw new Error("send failed");
      sent.push({ jid, text });
      return { key: { id: `m${sent.length}` } };
    },
    async onWhatsApp(jid) {
      if (sock.onWhatsAppThrows) throw new Error("network");
      return sock.lidMap[jid] ? [{ jid, lid: sock.lidMap[jid] }] : [];
    },
  };
  return sock;
}

// ---- message builders, and the sender object exactly as handlers/messages.js derives it ----
const jidPn = (d) => `${d}@s.whatsapp.net`;
const jidLid = (d) => `${d}@lid`;
const GROUP = "120363000000000001@g.us";

function senderFor(msg) {
  const BIDS = { pn: jidPn("201999999999"), lid: jidLid("999999999999") };
  const chatId = msg.key.remoteJid;
  const isGroup = chatId.endsWith("@g.us");
  const n = (j) => String(j).split("@")[0].split(":")[0];
  const sender = {
    name: "t",
    pn: msg.key.participantAlt || (msg.key.remoteJidAlt?.endsWith("s.whatsapp.net") && msg.key.fromMe ? BIDS.pn : msg.key.remoteJidAlt) || (msg.key.fromMe ? BIDS.pn : isGroup ? msg.key.participant : chatId),
    lid: msg.key.participant || (msg.key.remoteJid?.endsWith("lid") && msg.key.fromMe ? BIDS.lid : msg.key.remoteJid) || null,
  };
  if (sender.pn) sender.pn = n(sender.pn) + "@s.whatsapp.net";
  return sender;
}

const privatePn = (pn) => ({ key: { remoteJid: jidPn(pn), fromMe: false } });
const privateLid = (lid, pn) => ({ key: { remoteJid: jidLid(lid), remoteJidAlt: pn ? jidPn(pn) : undefined, fromMe: false } });
const groupPn = (pn) => ({ key: { remoteJid: GROUP, participant: jidPn(pn), fromMe: false } });
const groupLid = (lid, pn) => ({ key: { remoteJid: GROUP, participant: jidLid(lid), participantAlt: pn ? jidPn(pn) : undefined, fromMe: false } });

// ---------------------------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------------------------
function harness({ env = {}, primaryOwner = true, owners, staleProvisioningMs, extra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-install-"));
  const authDir = path.join(dir, "dashboard-data");
  const statePath = path.join(dir, "install-state.json");
  const auth = createAuthStore(authDir);
  if (primaryOwner) auth.ensureAccounts([{ username: "panel_owner", password: "Panel@pass-123", role: "owner" }]);
  const sup = makeSupervisor();
  const sock = makeSock();
  const audit = [];
  const logs = [];
  const clock = { t: 1_800_000_000_000 };
  const permissions = makePermissions(owners);
  const fullEnv = { PUBLIC_URL: "http://panel.test", INSTALL_CODE_COOLDOWN_SEC: "0", INSTALL_MAX_PER_ACTOR_PER_HOUR: "0", INSTALL_MAX_PENDING_PER_ACTOR: "0", ...env };
  let seq = 0;
  const make = () =>
    createInstallCommand({
      getPermissions: async () => permissions,
      getAuthStore: async () => auth,
      getSupervisor: async () => sup,
      getAudit: async () => ({ log: (e) => audit.push(e) }),
      publicIp: async () => null,
      env: fullEnv,
      statePath: () => statePath,
      now: () => clock.t,
      sleep: async () => { await new Promise((r) => setImmediate(r)); },
      log: (level, event, detail) => logs.push({ level, event, detail }),
      pollIntervalMs: 0,
      watchIntervalMs: 0,
      watchConnectMs: 0,
      staleProvisioningMs,
      ...extra,
      genPassword: () => `Pw${String(++seq).padStart(3, "0")}Test${"x".repeat(7)}`,
    });
  const cmd = make();
  const run = (msg, args, { account = { id: "default" }, s = sock } = {}) => cmd.execute({ sock: s, msg, args, sender: senderFor(msg), account });
  return { dir, authDir, statePath, auth, sup, sock, audit, logs, clock, permissions, cmd, make, run, state: () => cmd._loadState(), env: fullEnv };
}

const textsTo = (sock, jid) => sock.sent.filter((m) => m.jid === jid).map((m) => m.text);
const allText = (sock) => sock.sent.map((m) => m.text).join("\n");
const customers = (h) => h.auth.listUsers().filter((u) => u.role === "user");
const lastReply = (sock) => sock.sent[sock.sent.length - 1]?.text || "";
const hashOf = (h, username) => h.auth.readAccounts().find((a) => a.username === username)?.hash;
const MIN = 60_000;

// =============================================================================================
// 1-4: ordinary user permissions
// =============================================================================================
await test("1. ordinary user: valid install of THEIR OWN number -> account + bot + login data (private) + pairing code", async () => {
  const h = harness();
  await h.run(privatePn(USER_PN), [USER_PN]);
  const u = h.auth.getUser(USER_PN);
  assert.equal(u?.role, "user");
  assert.equal(u.provisioning, "complete");
  assert.ok(u.accountId && h.sup.accounts.has(u.accountId));
  const texts = textsTo(h.sock, jidPn(USER_PN)).join("\n");
  assert.match(texts, /كلمة السر/);
  assert.match(texts, /ABCD-123\d/, "pairing code formatted and delivered");
  assert.ok(h.state().pending[USER_PN], "pending install is tracked with a TTL");
  assert.ok(h.audit.some((e) => e.type === "install" && e.action === "install_create" && e.result === "success"));
});

await test("2. ordinary user cannot change a password (no hash change, denied + audited)", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]); // developer installs a customer
  const before = hashOf(h, CUSTOMER_PN);
  h.sock.sent.length = 0;
  await h.run(privatePn(USER_PN), [CUSTOMER_PN, "باسورد"]);
  assert.equal(lastReply(h.sock), MSG.NO_PERMISSION);
  assert.equal(hashOf(h, CUSTOMER_PN), before);
  assert.ok(h.audit.some((e) => e.action === "denied:password" && e.result === "denied"));
});

await test("3. ordinary user cannot delete / cancel an account", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  h.sock.sent.length = 0;
  for (const w of ["الغاء", "حذف", "cancel"]) await h.run(privatePn(USER_PN), [w, CUSTOMER_PN]);
  assert.ok(h.sock.sent.every((m) => m.text === MSG.NO_PERMISSION));
  assert.ok(h.auth.getUser(CUSTOMER_PN), "customer still exists");
  assert.ok(h.state().pending[CUSTOMER_PN], "pending record untouched");
});

await test("4. ordinary user cannot list customers, see status, extend, request a code or read limits (and learns nothing)", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  h.sock.sent.length = 0;
  for (const args of [["قايمة"], ["list"], [CUSTOMER_PN, "حالة"], [CUSTOMER_PN, "تمديد"], [CUSTOMER_PN, "كود"], ["حدود"]]) await h.run(privatePn(USER_PN), args);
  assert.equal(h.sock.sent.length, 6);
  assert.ok(h.sock.sent.every((m) => m.text === MSG.NO_PERMISSION), "every reply is the plain denial");
  assert.ok(!allText(h.sock).includes(CUSTOMER_PN));
});

await test("4b. a user cannot install somebody else's number, and cannot learn whether it is protected or installed", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  h.sock.sent.length = 0;
  await h.run(privatePn(USER_PN), [CUSTOMER_PN]); // installed already
  await h.run(privatePn(USER_PN), [DEV_PN]); // protected
  await h.run(privatePn(USER_PN), ["201444444444"]); // free
  assert.ok(h.sock.sent.every((m) => m.text === MSG.OWN_NUMBER_ONLY), "identical answer in all three cases");
  assert.equal(h.auth.getUser(DEV_PN), null);
  assert.equal(h.auth.getUser("201444444444"), null);
  assert.ok(h.audit.some((e) => e.action === "protected_target:install" && e.result === "blocked"), "protected probe is audited");
});

await test("4c. a user typing their own number when it already has an account only gets the plain 'already has an account' message", async () => {
  const h = harness();
  await h.run(privatePn(USER_PN), [USER_PN]);
  h.sock.sent.length = 0;
  await h.run(privatePn(USER_PN), [USER_PN]);
  assert.equal(lastReply(h.sock), MSG.EXISTS);
  assert.equal(customers(h).length, 1);
});

// =============================================================================================
// 5-9: developer + protected targets
// =============================================================================================
await test("5. developer installs an ordinary customer's number; login data goes to the developer's private chat", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  assert.equal(h.auth.getUser(CUSTOMER_PN)?.role, "user");
  assert.match(textsTo(h.sock, jidPn(DEV_PN)).join("\n"), /كلمة السر/);
});

await test("6. developer can install another developer's number", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [DEV2_PN]);
  assert.equal(h.auth.getUser(DEV2_PN)?.role, "user");
});

await test("7. developer can install an owner's number", async () => {
  const owners = { jids: new Set([jidPn(OWNER_PN)]), lids: new Set([jidLid(OWNER_LID)]) };
  const h = harness({ owners });
  await h.run(privatePn(DEV_PN), [OWNER_PN]);
  assert.equal(h.auth.getUser(OWNER_PN)?.role, "user");
});

await test("7b. a failing owner lookup does not stop a developer install", async () => {
  const h = harness();
  h.sock.onWhatsAppThrows = true;
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  assert.equal(h.auth.getUser(CUSTOMER_PN)?.role, "user");
});

await test("7c. a dashboard owner/admin/manager number or the primary owner's name cannot be installed as a customer", async () => {
  const h = harness();
  h.auth.createUser({ username: "201555555555", password: "Adm!n-pass-1", role: "admin" });
  h.auth.ensureAccounts([{ username: "201666666666", password: "Prim@ry-pass-1", role: "owner" }]);
  await h.run(privatePn(DEV_PN), ["201555555555", "باسورد"]);
  assert.equal(lastReply(h.sock), MSG.PROTECTED_OP);
  assert.equal(h.auth.getUser("201555555555").role, "admin", "admin untouched");
  assert.equal(customers(h).length, 0);
});

await test("8. developer cannot change the password of a protected (owner) account, nor cancel / extend it", async () => {
  const owners = { jids: new Set([jidPn(OWNER_PN)]), lids: new Set() };
  const h = harness({ owners });
  await h.run(privatePn(OWNER_PN), [OWNER_PN]); // the owner links their own number (rule 8)
  const before = hashOf(h, OWNER_PN);
  assert.ok(before, "owner has a customer account");
  h.sock.sent.length = 0;
  for (const args of [[OWNER_PN, "باسورد"], ["الغاء", OWNER_PN], [OWNER_PN, "تمديد"], [OWNER_PN, "حالة"]]) await h.run(privatePn(DEV_PN), args);
  assert.ok(h.sock.sent.every((m) => m.text === MSG.PROTECTED_OP), "all refused");
  assert.equal(hashOf(h, OWNER_PN), before, "hash unchanged");
  assert.ok(h.auth.getUser(OWNER_PN), "account not deleted");
  assert.ok(h.sup.accounts.size === 1);
});

await test("8b. developer cannot reset the primary dashboard owner's password through the command", async () => {
  const h = harness();
  h.auth.ensureAccounts([{ username: "201777777777", password: "Prim@ry-pass-1", role: "owner" }]);
  const primary = h.auth.listUsers().find((u) => u.isPrimaryOwner);
  assert.equal(primary.username, "panel_owner");
  // make the primary owner's name a number so the command can address it
  const raw = JSON.parse(fs.readFileSync(path.join(h.authDir, "admin.json"), "utf8"));
  raw.accounts.find((a) => a.isPrimaryOwner).username = "201888888888";
  fs.writeFileSync(path.join(h.authDir, "admin.json"), JSON.stringify(raw));
  const before = hashOf(h, "201888888888");
  await h.run(privatePn(DEV_PN), ["201888888888", "باسورد"]);
  assert.equal(lastReply(h.sock), MSG.PROTECTED_OP);
  assert.equal(hashOf(h, "201888888888"), before);
});

await test("9. a protected owner may link THEIR OWN number, but cannot manage others or install other numbers", async () => {
  const owners = { jids: new Set([jidPn(OWNER_PN)]), lids: new Set() };
  const h = harness({ owners });
  await h.run(privatePn(OWNER_PN), [OWNER_PN]);
  assert.equal(h.auth.getUser(OWNER_PN)?.role, "user", "linked as an ordinary customer account, no elevation");
  assert.match(textsTo(h.sock, jidPn(OWNER_PN)).join("\n"), /كود الربط/);
  h.sock.sent.length = 0;
  await h.run(privatePn(OWNER_PN), [CUSTOMER_PN]); // somebody else's number
  await h.run(privatePn(OWNER_PN), ["قايمة"]);
  await h.run(privatePn(OWNER_PN), [OWNER_PN, "باسورد"]);
  assert.equal(h.sock.sent[0].text, MSG.OWN_NUMBER_ONLY);
  assert.equal(h.sock.sent[1].text, MSG.NO_PERMISSION);
  assert.equal(h.sock.sent[2].text, MSG.NO_PERMISSION);
  assert.equal(h.auth.getUser(CUSTOMER_PN), null);
});

await test("9b. a developer links their own number and a different developer's number", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [DEV_PN]);
  await h.run(privatePn(DEV_PN), [DEV2_PN]);
  assert.equal(h.auth.getUser(DEV_PN)?.role, "user");
  assert.equal(h.auth.getUser(DEV2_PN)?.role, "user");
});

await test("9c. hidden number: a LID-only user installs the number mapped to their own LID, and no other", async () => {
  const h = harness();
  h.sock.lidMap[jidPn(USER_PN)] = jidLid("555000111222");
  await h.run(privateLid("555000111222"), [CUSTOMER_PN]);
  assert.equal(lastReply(h.sock), MSG.OWN_NUMBER_ONLY);
  await h.run(privateLid("555000111222"), [USER_PN]);
  assert.equal(h.auth.getUser(USER_PN)?.role, "user");
  assert.equal(h.auth.getUser(CUSTOMER_PN), null);
});

await test("9d. hidden number: the number is revealed from the LID in a group", async () => {
  const h = harness();
  h.sock.signalRepository = { lidMapping: { getPNForLID: async (lid) => (lid === jidLid("555000111333") ? jidPn(USER_PN) : null) } };
  await h.run(groupLid("555000111333"), [USER_PN]);
  assert.equal(h.auth.getUser(USER_PN)?.role, "user");
});

// =============================================================================================
// 10, 18: concurrency
// =============================================================================================
await test("10. the same number installed twice at the same instant -> exactly one account", async () => {
  const h = harness();
  h.sup.createDelayMs = 25;
  await Promise.all([h.run(privatePn(DEV_PN), [CUSTOMER_PN]), h.run(groupPn(DEV2_PN), [CUSTOMER_PN]), h.run(privatePn(DEV_PN), [CUSTOMER_PN])]);
  assert.equal(customers(h).filter((u) => u.username === CUSTOMER_PN).length, 1);
  assert.equal(h.sup.accounts.size, 1);
  assert.equal(Object.keys(h.state().pending).length, 1);
  const replies = h.sock.sent.map((m) => m.text);
  assert.ok(replies.some((t) => t === MSG.IN_PROGRESS || t === MSG.EXISTS), "the losers are told it is already being installed");
});

await test("18. parallel installs cannot exceed the pending cap or the hourly cap", async () => {
  const h = harness({ env: { INSTALL_MAX_PENDING: "3", INSTALL_MAX_PER_HOUR: "0" } });
  h.sup.createDelayMs = 10;
  await Promise.all(Array.from({ length: 10 }, (_, i) => h.run(privatePn(DEV_PN), [`20150000000${i}`])));
  assert.equal(customers(h).length, 3, "max 3 pending");
  assert.equal(h.sup.accounts.size, 3);
  const h2 = harness({ env: { INSTALL_MAX_PENDING: "0", INSTALL_MAX_PER_HOUR: "4" } });
  h2.sup.createDelayMs = 10;
  await Promise.all(Array.from({ length: 10 }, (_, i) => h2.run(privatePn(DEV_PN), [`20160000000${i}`])));
  assert.equal(customers(h2).length, 4, "max 4 per hour");
  assert.equal(h2.state().events.installs.length, 4);
});

await test("18b. parallel code / password requests cannot beat their counters", async () => {
  const h = harness({ env: { INSTALL_CODE_MAX_PER_HOUR: "2", INSTALL_PASSWORD_MAX_PER_HOUR: "2" } });
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  h.sock.sent.length = 0;
  await Promise.all(Array.from({ length: 8 }, () => h.run(privatePn(DEV_PN), [CUSTOMER_PN, "باسورد"])));
  assert.equal(h.state().events.passwords[CUSTOMER_PN].length, 2, "only 2 password resets went through");
  assert.equal(h.sock.sent.filter((m) => /باسورد جديد/.test(m.text)).length, 2);
  const before = h.state().events.codes[CUSTOMER_PN].length;
  await Promise.all(Array.from({ length: 8 }, () => h.run(privatePn(DEV_PN), [CUSTOMER_PN, "كود"])));
  assert.ok(h.state().events.codes[CUSTOMER_PN].length <= 2, `code counter capped (had ${before})`);
});

await test("18c. one ordinary user cannot burn the whole quota (per-person hourly limit)", async () => {
  const h = harness({ env: { INSTALL_MAX_PER_ACTOR_PER_HOUR: "2", INSTALL_MAX_PER_HOUR: "10", INSTALL_MAX_PENDING: "10" } });
  for (let i = 0; i < 2; i++) {
    await h.run(privatePn(USER_PN), [USER_PN]);
    await h.run(privatePn(DEV_PN), ["الغاء", USER_PN]);
  }
  h.sock.sent.length = 0;
  await h.run(privatePn(USER_PN), [USER_PN]);
  assert.match(lastReply(h.sock), /للحد الأقصى من طلبات التنصيب/);
  assert.equal(h.auth.getUser(USER_PN), null);
  // ...while somebody else can still install
  await h.run(privatePn(USER2_PN), [USER2_PN]);
  assert.ok(h.auth.getUser(USER2_PN));
});

// =============================================================================================
// 11, 12, 17: credentials delivery
// =============================================================================================
await test("11. login data cannot be delivered -> account and user are rolled back, nothing orphaned, no secrets in replies", async () => {
  const h = harness();
  h.sock.failSecretSends = true;
  await h.run(privatePn(USER_PN), [USER_PN]);
  assert.equal(h.auth.getUser(USER_PN), null, "no dashboard user left");
  assert.equal(h.sup.accounts.size, 0, "no bot account left");
  assert.equal(h.state().pending[USER_PN], undefined, "no pending record");
  assert.match(lastReply(h.sock), /مقدرتش أبعتلك بيانات الدخول/);
  assert.ok(h.audit.some((e) => e.action === "credentials_delivery" && /rolled_back/.test(e.result)));
});

await test("11b. rollback that itself fails is kept as a record and finished later (not forgotten)", async () => {
  const h = harness();
  h.sock.failSecretSends = true;
  h.sup.failDelete = true;
  await h.run(privatePn(USER_PN), [USER_PN]);
  assert.ok(h.state().pending[USER_PN], "record kept because the account could not be deleted");
  assert.ok(h.auth.getUser(USER_PN), "user kept too (not half-deleted)");
  h.sup.failDelete = false;
  h.clock.t += 5 * MIN;
  await h.cmd.sweep();
  assert.equal(h.state().pending[USER_PN], undefined);
  assert.equal(h.auth.getUser(USER_PN), null);
  assert.equal(h.sup.accounts.size, 0);
});

await test("12. Supervisor down during install -> nothing created, slot freed", async () => {
  const h = harness();
  h.sup.down = true;
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  assert.match(lastReply(h.sock), /السوبرفايزر/);
  assert.equal(customers(h).length, 0);
  assert.equal(Object.keys(h.state().pending).length, 0);
  h.sup.down = false;
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  assert.ok(h.auth.getUser(CUSTOMER_PN), "works once the Supervisor is back");
});

await test("17. login data and pairing code are never sent to a group, in any addressing mode", async () => {
  for (const [label, msg, who] of [
    ["PN group", groupPn(USER_PN), USER_PN],
    ["LID group with PN alt", groupLid(USER_LID, USER_PN), USER_PN],
  ]) {
    const h = harness();
    await h.run(msg, [who]);
    const toGroup = textsTo(h.sock, GROUP).join("\n");
    assert.ok(!/كلمة السر|اسم المستخدم|الرابط|ABCD-\d|http/.test(toGroup), `${label}: group saw no secrets: ${toGroup}`);
    assert.match(textsTo(h.sock, jidPn(USER_PN)).join("\n"), /كلمة السر/, `${label}: secrets went to the private chat`);
  }
});

await test("17b. group message with no usable sender identity -> nothing created, nothing sent to the group", async () => {
  const h = harness();
  const msg = { key: { remoteJid: GROUP, fromMe: false } };
  assert.equal(privateJidOf(msg, { pn: GROUP, lid: null }, GROUP), null);
  await h.run(msg, [CUSTOMER_PN], {});
  assert.equal(customers(h).length, 0);
  assert.ok(!allText(h.sock).includes("كلمة السر"));
});

// =============================================================================================
// 13, 14, 15, 19: sweeper / cleanup
// =============================================================================================
await test("13. expiry whose delete fails never drops the record or the user; after the retry budget it is kept for manual action, and finished later", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  h.sup.failDelete = true;
  for (let i = 0; i < 8; i++) {
    h.clock.t += 2 * 60 * MIN;
    await h.cmd.sweep();
  }
  const entry = h.state().pending[CUSTOMER_PN];
  assert.ok(entry, "record survived exhausted attempts");
  assert.equal(entry.phase, "manual");
  assert.ok(h.auth.getUser(CUSTOMER_PN), "user kept");
  assert.equal(h.sup.accounts.size, 1, "account still there");
  h.sup.failDelete = false;
  h.clock.t += 2 * 60 * MIN;
  await h.cmd.sweep();
  assert.equal(h.state().pending[CUSTOMER_PN], undefined);
  assert.equal(h.auth.getUser(CUSTOMER_PN), null);
  assert.equal(h.sup.accounts.size, 0);
  assert.ok(h.audit.some((e) => e.action === "cleanup_failed"));
  assert.ok(h.audit.some((e) => (e.action === "rollback" || e.action === "expired") && e.result === "removed"));
});

await test("13b. normal expiry removes the account + user and tells the requester with the standard message", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  h.sock.sent.length = 0;
  h.clock.t += 11 * MIN;
  await h.run(privatePn(DEV_PN), ["قايمة"]); // any command runs the sweep first
  assert.equal(h.auth.getUser(CUSTOMER_PN), null);
  assert.equal(h.sup.accounts.size, 0);
  assert.ok(h.sock.sent.some((m) => m.text.includes(MSG.EXPIRED)));
});

await test("14. a connected account is never deleted: not by expiry, not by cancel", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  const accountId = h.auth.getUser(CUSTOMER_PN).accountId;
  h.sup.connect(accountId);
  h.clock.t += 61 * MIN;
  await h.cmd.sweep();
  assert.ok(h.sup.accounts.has(accountId), "account kept");
  assert.ok(h.auth.getUser(CUSTOMER_PN), "user kept");
  assert.equal(h.state().pending[CUSTOMER_PN], undefined, "no longer pending");
  assert.ok(h.state().linked[CUSTOMER_PN], "recorded as linked");
  assert.ok(h.audit.some((e) => e.action === "link_success"));
  // cancel on it
  await h.run(privatePn(DEV_PN), ["الغاء", CUSTOMER_PN]);
  assert.ok(h.sup.accounts.has(accountId));
  assert.ok(h.auth.getUser(CUSTOMER_PN));
});

await test("14b. cleanup never deletes an account that belongs to a different user (record mismatch), and never a user it cannot prove is its own", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  const acc = h.auth.getUser(CUSTOMER_PN).accountId;
  h.sup.accounts.get(acc).ownerUserId = "usr_someone_else";
  h.clock.t += 11 * MIN;
  await h.cmd.sweep();
  assert.ok(h.sup.accounts.has(acc), "foreign account untouched");
  assert.ok(h.auth.getUser(CUSTOMER_PN), "user untouched");
  assert.ok(h.state().pending[CUSTOMER_PN], "record kept");
  assert.ok(h.audit.some((e) => e.action === "cleanup_failed" && e.result === "conflict"));
});

await test("14c. an unknown Supervisor error is not read as 'account is gone' (user and record kept)", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  const real = h.sup.getAccount;
  h.sup.getAccount = async () => { throw new Error("Malformed response from the Supervisor control channel"); };
  h.clock.t += 11 * MIN;
  await h.cmd.sweep();
  h.sup.getAccount = real;
  assert.ok(h.auth.getUser(CUSTOMER_PN));
  assert.ok(h.state().pending[CUSTOMER_PN]);
  assert.equal(h.sup.accounts.size, 1);
});

await test("12b. Supervisor stopped while the sweeper runs: nothing is removed and the record stays", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  h.sup.down = true;
  h.clock.t += 11 * MIN;
  await h.cmd.sweep();
  assert.ok(h.auth.getUser(CUSTOMER_PN));
  assert.ok(h.state().pending[CUSTOMER_PN]);
  assert.equal(h.state().pending[CUSTOMER_PN].attempts || 0, 0, "an outage does not burn the retry budget");
  h.sup.down = false;
  h.clock.t += 2 * 60 * MIN;
  await h.cmd.sweep();
  assert.equal(h.auth.getUser(CUSTOMER_PN), null);
});

await test("15. bot restart with pending installs: a fresh instance resumes from the state file", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  await h.run(privatePn(DEV_PN), ["201333333334"]);
  const accA = h.auth.getUser(CUSTOMER_PN).accountId;
  h.sup.connect(h.auth.getUser("201333333334").accountId); // one of them got linked meanwhile
  const afterRestart = h.make(); // new instance, same state file / stores
  h.clock.t += 11 * MIN;
  await afterRestart.sweep();
  assert.equal(h.auth.getUser(CUSTOMER_PN), null, "expired one removed");
  assert.ok(!h.sup.accounts.has(accA));
  assert.ok(h.auth.getUser("201333333334"), "connected one kept");
  assert.equal(afterRestart._loadState().pending["201333333334"], undefined);
});

await test("15b. crash BEFORE the customer was created (record stuck in 'provisioning'): the slot is freed after the grace window", async () => {
  const h = harness({ staleProvisioningMs: 60_000 });
  fs.writeFileSync(h.statePath, JSON.stringify({ pending: { [CUSTOMER_PN]: { phase: "provisioning", startedAt: h.clock.t, username: CUSTOMER_PN, expiresAt: h.clock.t + 60_000 } }, events: {}, notices: [] }));
  const restarted = h.make();
  await restarted.sweep();
  assert.ok(restarted._loadState().pending[CUSTOMER_PN], "still inside the grace window: a live install may be running");
  h.clock.t += 5 * MIN;
  await restarted.sweep();
  assert.equal(restarted._loadState().pending[CUSTOMER_PN], undefined);
});

await test("15c. crash AFTER the user + account were created but before the record learned their ids: nothing is deleted on a guess, the record is kept for manual action", async () => {
  const h = harness({ staleProvisioningMs: 60_000 });
  const user = h.auth.registerUser({ username: CUSTOMER_PN, password: "Crash-pass-12345" });
  const { account } = await h.sup.ensureOwnerAccount(user.userId);
  fs.writeFileSync(h.statePath, JSON.stringify({ pending: { [CUSTOMER_PN]: { phase: "provisioning", startedAt: h.clock.t, username: CUSTOMER_PN, expiresAt: h.clock.t + 60_000 } }, events: {}, notices: [] }));
  const restarted = h.make();
  h.clock.t += 5 * MIN;
  await restarted.sweep();
  assert.ok(h.auth.getUser(CUSTOMER_PN), "user kept");
  assert.ok(h.sup.accounts.has(account.accountId), "account kept");
  assert.ok(restarted._loadState().pending[CUSTOMER_PN], "record kept");
  assert.ok(h.audit.some((e) => e.action === "cleanup_failed" && e.result === "conflict"));
});

await test("19. provisioning fails AFTER the account was created: rolled back completely (no orphan account, no user)", async () => {
  const h = harness();
  h.sup.failCreateAfterCreating = true;
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  assert.match(lastReply(h.sock), /فشل التنصيب/);
  assert.equal(h.sup.accounts.size, 0, "created account was deleted");
  assert.equal(customers(h).length, 0, "user removed");
  assert.equal(h.state().pending[CUSTOMER_PN], undefined);
});

await test("19b. ...and if that rollback cannot delete the account, a rollback record keeps the pair together until the sweeper finishes it", async () => {
  const h = harness();
  h.sup.failCreateAfterCreating = true;
  h.sup.failDelete = true;
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  const rec = h.state().pending[CUSTOMER_PN];
  assert.equal(rec?.phase, "rollback");
  assert.equal(h.sup.accounts.size, 1);
  assert.ok(h.auth.getUser(CUSTOMER_PN));
  h.sup.failDelete = false;
  h.sup.failCreateAfterCreating = false;
  h.clock.t += 5 * MIN;
  await h.cmd.sweep();
  assert.equal(h.sup.accounts.size, 0);
  assert.equal(h.auth.getUser(CUSTOMER_PN), null);
  assert.equal(h.state().pending[CUSTOMER_PN], undefined);
});

await test("ACCOUNT_LIMIT: friendly message, nothing left behind", async () => {
  const h = harness();
  h.sup.failCreateBeforeCreating = true;
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  assert.match(lastReply(h.sock), /MAX_ACCOUNTS/);
  assert.equal(customers(h).length, 0);
});

// =============================================================================================
// 16, 20 + identity (PN / LID)
// =============================================================================================
await test("16. PN vs LID: the verified phone number comes only from real PN fields, never from a LID's digits", async () => {
  const id1 = policyMod.collectIdentity({ msg: privateLid(USER_LID, USER_PN), sender: senderFor(privateLid(USER_LID, USER_PN)), chatId: jidLid(USER_LID) });
  assert.equal(id1.phoneDigits, USER_PN);
  const noAlt = privateLid(USER_LID, null);
  const id2 = policyMod.collectIdentity({ msg: noAlt, sender: senderFor(noAlt), chatId: jidLid(USER_LID) });
  assert.equal(id2.phoneDigits, null, "LID digits are not a phone number");
  const grp = groupLid(USER_LID, null);
  const id3 = policyMod.collectIdentity({ msg: grp, sender: senderFor(grp), chatId: GROUP });
  assert.equal(id3.phoneDigits, null);
  assert.deepEqual(id3.lidJids, [jidLid(USER_LID)]);
});

await test("16b. user in a LID-addressed private chat: self-install works when WhatsApp gave the PN, and the data goes to THAT chat", async () => {
  const h = harness();
  await h.run(privateLid(USER_LID, USER_PN), [USER_PN]);
  assert.ok(h.auth.getUser(USER_PN));
  assert.match(textsTo(h.sock, jidLid(USER_LID)).join("\n"), /كلمة السر/);
});

await test("16c. user whose only identity is a LID cannot prove ownership of a number -> refused, nothing created", async () => {
  const h = harness();
  await h.run(privateLid(USER_LID, null), [USER_PN]);
  assert.equal(lastReply(h.sock), MSG.OWN_NUMBER_ONLY);
  assert.equal(customers(h).length, 0);
});

await test("16d. a developer is recognised by LID alone (DEV_LIDS) and by PN alone", async () => {
  const h = harness();
  await h.run(privateLid(DEV_LID, null), ["قايمة"]);
  assert.match(lastReply(h.sock), /مفيش عملاء|العملاء/);
  const h2 = harness();
  await h2.run(groupPn(DEV_PN), ["حدود"]);
  assert.match(lastReply(h2.sock), /حدود التنصيب/);
});

await test("16e. a number typed with a LID-like value is still just a phone number to validate", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), ["0123456789"]);
  assert.match(lastReply(h.sock), /من غير صفر/);
  assert.equal(customers(h).length, 0);
});

await test("20. no primary dashboard owner -> clear message, nothing created", async () => {
  const h = harness({ primaryOwner: false });
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  assert.match(lastReply(h.sock), /مفيش أونر أساسي/);
  assert.equal(h.sup.accounts.size, 0);
  assert.equal(h.auth.listUsers().length, 0);
});

// =============================================================================================
// misc security: direct execute() abuse, secrets, audit, gating, parsing, limits
// =============================================================================================
await test("direct execute() cannot be tricked by arguments: role comes from WhatsApp identity, not from args/msg flags", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  const msg = { ...privatePn(USER_PN), isHardcodedOwner: true, isOwner: true }; // forged flags on msg
  h.sock.sent.length = 0;
  await h.run(msg, [CUSTOMER_PN, "باسورد", "المطور"]);
  assert.ok(h.sock.sent.every((m) => m.text === MSG.NO_PERMISSION || /مش فاهم/.test(m.text)));
  const before = hashOf(h, CUSTOMER_PN);
  await h.run(msg, ["باسورد", CUSTOMER_PN]);
  assert.equal(hashOf(h, CUSTOMER_PN), before);
  // sender.* forged inside the call is also only identity data - a forged PN of a developer WOULD be trusted, as it is everywhere
  // else in the bot, because handlers/messages.js builds it from the WhatsApp envelope, not from text.
});

await test("unknown words and over-long commands are rejected instead of silently ignored", async () => {
  const h = harness();
  await h.run(privatePn(USER_PN), [USER_PN, "بسرعة"]);
  assert.match(lastReply(h.sock), /مش فاهم/);
  await h.run(privatePn(USER_PN), Array.from({ length: 12 }, () => "1"));
  assert.match(lastReply(h.sock), /طويل/);
  assert.equal(customers(h).length, 0);
});

await test("the command works from ANY bot (customer bots too) and all bots share one set of limits / pending list", async () => {
  const h = harness({ env: { INSTALL_MAX_PENDING: "1" } });
  await h.run(privatePn(USER_PN), [USER_PN], { account: { id: "acc_123" } });
  assert.ok(h.auth.getUser(USER_PN), "installed from a customer bot");
  await h.run(privatePn(USER2_PN), [USER2_PN], { account: { id: "default" } });
  assert.equal(h.auth.getUser(USER2_PN), null, "the pending cap is shared across bots");
  assert.equal(h.state().pending[USER_PN].phase, "awaiting_link");
});

await test("only one process sweeps at a time (second sweep while the first holds the sweep lock is skipped)", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  h.clock.t += 11 * MIN;
  const release = await new Promise((resolve) => { withFileLock(`${h.statePath}.sweep`, () => new Promise((r) => resolve(r))); });
  const skipped = await h.cmd.sweep();
  assert.deepEqual(skipped, { checked: 0, removed: 0 });
  assert.ok(h.auth.getUser(CUSTOMER_PN), "nothing removed while another process sweeps");
  release();
  await new Promise((r) => setTimeout(r, 30));
  const done = await h.cmd.sweep();
  assert.equal(done.removed, 1);
});

await test("help text: users never see the admin commands, developers do", async () => {
  const h = harness();
  await h.run(privatePn(USER_PN), []);
  const user = lastReply(h.sock);
  assert.ok(!/باسورد|الغاء|قايمة|حدود|تمديد/.test(user));
  await h.run(privatePn(DEV_PN), []);
  assert.match(lastReply(h.sock), /باسورد/);
});

await test("secrets: passwords are random, strong, never reused, never in audit entries, logs, state file or group chats", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN, "باسورد"]);
  const passwords = h.sock.sent.map((m) => /كلمة السر: (\S+)/.exec(m.text)?.[1]).filter(Boolean);
  assert.equal(passwords.length, 2);
  assert.notEqual(passwords[0], passwords[1]);
  for (const p of passwords) {
    assert.ok(!JSON.stringify(h.audit).includes(p), "not in audit");
    assert.ok(!JSON.stringify(h.logs).includes(p), "not in logs");
    assert.ok(!fs.readFileSync(h.statePath, "utf8").includes(p), "not in state file");
  }
  // real generator
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const p = generatePassword();
    assert.ok(/^[A-HJ-NP-Za-km-z2-9]{14}$/.test(p), `charset/length: ${p}`);
    seen.add(p);
  }
  assert.equal(seen.size, 200);
  // the generator uses crypto.randomInt, not Math.random
  const src = fs.readFileSync(path.join(ROOT, "plugins/إعدادات/install.js"), "utf8");
  assert.ok(!/Math\.random/.test(src), "no Math.random in the install command");
  assert.ok(!/console\.(log|info)\([^)]*password/i.test(src), "no password printing");
});

await test("audit: who / what / which account / when / result are recorded, and nothing secret", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  await h.run(privatePn(USER_PN), [CUSTOMER_PN, "الغاء"]);
  await h.run(privatePn(USER_PN), [DEV2_PN]);
  const create = h.audit.find((e) => e.action === "install_create");
  assert.equal(create.actor, jidPn(DEV_PN));
  assert.ok(create.target.startsWith("acc_"));
  assert.equal(create.result, "success");
  assert.ok(h.audit.find((e) => e.action === "denied:cancel")?.actor === jidPn(USER_PN));
  assert.ok(h.audit.find((e) => e.action.startsWith("protected_target")));
  const dump = JSON.stringify(h.audit);
  assert.ok(!dump.includes(CUSTOMER_PN), "phone numbers are masked in audit details/targets");
});

await test("state file written by the previous version (numeric events, no 'phase') still loads and is honoured", async () => {
  const h = harness();
  const t = h.clock.t;
  fs.writeFileSync(h.statePath, JSON.stringify({ pending: {}, events: { installs: [t - 1000, t - 2000], codes: { [CUSTOMER_PN]: [t - 500] }, passwords: {} }, notices: [] }));
  await h.run(privatePn(DEV_PN), ["حدود"]);
  assert.match(lastReply(h.sock), /2\/5/, "the two old install events still count against the hourly limit");
});

await test("old env variables keep working and defaults are unchanged", async () => {
  const d = readLimits({});
  assert.equal(d.ttlMs, 10 * MIN);
  assert.equal(d.maxLifetimeMs, 60 * MIN);
  assert.equal(d.installsPerHour, 5);
  assert.equal(d.maxPending, 3);
  assert.equal(d.codeCooldownMs, 60_000);
  assert.equal(d.codesPerHour, 5);
  assert.equal(d.passwordsPerHour, 3);
  const z = readLimits({ INSTALL_MAX_PER_HOUR: "0", INSTALL_PENDING_TTL_MIN: "0" });
  assert.equal(z.installsPerHour, Infinity);
  assert.equal(z.ttlMs, Infinity);
  assert.equal(normalizePhone("+٢٠ 101-234 5678"), "201012345678");
});

await test("code cooldown / hourly limit per number still applies to the developer's code command", async () => {
  const h = harness({ env: { INSTALL_CODE_COOLDOWN_SEC: "60", INSTALL_CODE_MAX_PER_HOUR: "5" } });
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  h.sock.sent.length = 0;
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN, "كود"]);
  assert.match(lastReply(h.sock), /استنى \d+ ثانية/);
  h.clock.t += 61_000;
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN, "كود"]);
  assert.match(textsTo(h.sock, jidPn(DEV_PN)).join("\n"), /ABCD-123\d/);
});

await test("a pairing code requested from a group goes to the developer's private chat, not the group", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), [CUSTOMER_PN]);
  h.sock.sent.length = 0;
  await h.run(groupPn(DEV_PN), [CUSTOMER_PN, "كود"]);
  assert.ok(!/ABCD-\d/.test(textsTo(h.sock, GROUP).join("\n")));
  assert.match(textsTo(h.sock, jidPn(DEV_PN)).join("\n"), /ABCD-123\d/);
});

// =============================================================================================
// file lock + auth-store locking (including real separate processes)
// =============================================================================================
await test("fileLock: async critical sections never interleave (in-process)", async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "asta-lock-")), "x.json");
  let inside = 0;
  let max = 0;
  await Promise.all(Array.from({ length: 12 }, () => withFileLock(f, async () => { inside++; max = Math.max(max, inside); await new Promise((r) => setTimeout(r, 3)); inside--; })));
  assert.equal(max, 1);
  assert.ok(!fs.existsSync(`${f}.lock`), "lock file released");
});

await test("fileLock: a stale lock (dead owner) is broken; a live one times out", async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "asta-lock-")), "y.json");
  fs.writeFileSync(`${f}.lock`, JSON.stringify({ pid: 999999, token: "dead", at: Date.now() }));
  assert.equal(withFileLockSync(f, () => "ok", { timeoutMs: 500 }), "ok");
  fs.writeFileSync(`${f}.lock`, JSON.stringify({ pid: process.ppid || 1, token: "alive", at: Date.now() }));
  assert.throws(() => withFileLockSync(f, () => 1, { timeoutMs: 120, retryMs: 10 }), LockTimeoutError);
  fs.rmSync(`${f}.lock`, { force: true });
});

function runChild(code, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (c) => (c === 0 ? resolve(out) : reject(new Error(`child exited ${c}: ${err}`))));
  });
}

await test("55. developer gets the daily security code in a private chat, it is audited, and it matches the dashboard view", async () => {
  const { getDevAccessCodeService } = await import(pathToFileURL(path.join(ROOT, "core/security/devAccessCode.js")).href);
  const h = harness();
  await h.run(privatePn(DEV_PN), ["كود_امني"]);
  const reply = lastReply(h.sock);
  const expected = getDevAccessCodeService().view().code;
  assert.ok(reply.includes(expected));
  assert.equal(h.sock.sent[h.sock.sent.length - 1].jid, jidPn(DEV_PN));
  assert.ok(h.audit.some((e) => e.action === "devcode" && e.result === "success"));
});

await test("56. the security code is never sent in a group, even to a developer", async () => {
  const { getDevAccessCodeService } = await import(pathToFileURL(path.join(ROOT, "core/security/devAccessCode.js")).href);
  const h = harness();
  const code = getDevAccessCodeService().view().code;
  await h.run({ key: { remoteJid: GROUP, participant: jidPn(DEV_PN), fromMe: false } }, ["كود_امني"]);
  assert.ok(!h.sock.sent.some((m) => String(m.text || "").includes(code)));
  assert.ok(h.audit.some((e) => e.action === "devcode" && e.result === "refused:not_private"));
});

await test("57. an ordinary user cannot get the security code and learns nothing about it", async () => {
  const { getDevAccessCodeService } = await import(pathToFileURL(path.join(ROOT, "core/security/devAccessCode.js")).href);
  const h = harness();
  const code = getDevAccessCodeService().view().code;
  await h.run(privatePn(USER_PN), ["كود_امني"]);
  assert.equal(lastReply(h.sock), MSG.NO_PERMISSION);
  assert.ok(!h.sock.sent.some((m) => String(m.text || "").includes(code)));
  assert.ok(h.audit.some((e) => e.action === "denied:devcode" && e.result === "denied"));
});

await test("58. the security code command refuses extra arguments", async () => {
  const h = harness();
  await h.run(privatePn(DEV_PN), ["كود_امني", CUSTOMER_PN]);
  assert.ok(!lastReply(h.sock).includes("الكود الأمني اليومي للمطورين"));
});

await test("fileLock across REAL processes: 4 processes x 25 read-modify-write cycles lose no update", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-lock-mp-"));
  const counter = path.join(dir, "counter.json");
  fs.writeFileSync(counter, JSON.stringify({ n: 0 }));
  const lockUrl = pathToFileURL(path.join(ROOT, "core/fileLock.js")).href;
  const code = `import { withFileLock } from ${JSON.stringify(lockUrl)}; import fs from 'fs';
    const f = process.argv[1];
    for (let i = 0; i < 25; i++) await withFileLock(f, async () => { const v = JSON.parse(fs.readFileSync(f,'utf8')); await new Promise(r => setTimeout(r, 1)); fs.writeFileSync(f, JSON.stringify({ n: v.n + 1 })); }, { timeoutMs: 20000 });`;
  await Promise.all(Array.from({ length: 4 }, () => runChild(code, counter)));
  assert.equal(JSON.parse(fs.readFileSync(counter, "utf8")).n, 100);
});

await test("auth-store across REAL processes: the same username registered concurrently succeeds exactly once, and the file stays valid", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-auth-mp-"));
  createAuthStore(dir).ensureAccounts([{ username: "panel_owner", password: "Panel@pass-123", role: "owner" }]);
  const storeUrl = pathToFileURL(path.join(ROOT, "dashboard/lib/auth-store.js")).href;
  const code = `import { createAuthStore } from ${JSON.stringify(storeUrl)};
    const s = createAuthStore(process.argv[1]);
    let ok = 0;
    for (let i = 0; i < 6; i++) { try { s.registerUser({ username: 'race' + i, password: 'Strong-pass-' + i + process.pid }); ok++; } catch {} }
    console.log(ok);`;
  const results = await Promise.all(Array.from({ length: 4 }, () => runChild(code, dir)));
  const total = results.map((r) => Number(r.trim())).reduce((a, b) => a + b, 0);
  assert.equal(total, 6, "each of the 6 usernames was created by exactly one process");
  const users = createAuthStore(dir).listUsers();
  assert.equal(users.filter((u) => u.username.startsWith("race")).length, 6);
  assert.equal(new Set(users.map((u) => u.username.toLowerCase())).size, users.length, "no duplicates");
  JSON.parse(fs.readFileSync(path.join(dir, "admin.json"), "utf8"));
});

await test("auth-store: admin.json is written atomically (no temp files left, mode 600 where supported)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-auth-"));
  const s = createAuthStore(dir);
  s.ensureAccounts([{ username: "panel_owner", password: "Panel@pass-123", role: "owner" }]);
  s.registerUser({ username: "someone", password: "Strong-pass-123" });
  const leftovers = fs.readdirSync(dir).filter((f) => f !== "admin.json");
  assert.deepEqual(leftovers, []);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "admin.json")).mode & 0o777, 0o600);
});

await test("20. guided: a number linked elsewhere creates nothing", async () => {
  const h = harness({ extra: { guided: true, lookupNumber: () => ({ accountId: "acc_other" }) } });
  await h.run(privatePn(USER_PN), []);
  assert.equal(lastReply(h.sock), MSG.LINKED_ELSEWHERE);
  assert.equal(h.auth.getUser(USER_PN), null);
});

await test("21. guided: install from a group sends the code there and no dashboard password before linking", async () => {
  const codes = [];
  const h = harness({ extra: { guided: true, sendCode: async (x) => { codes.push(x.msg.key.remoteJid); return true; } } });
  const m = groupLid("555000111444", USER_PN);
  await h.run(m, []);
  assert.deepEqual(codes, [m.key.remoteJid]);
  assert.ok(!allText(h.sock).includes("Pw001"));
});


console.log(`\ninstall self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
