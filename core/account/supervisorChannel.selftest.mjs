/**
 * core/account/supervisorChannel.selftest.mjs
 * Regression tests for "تنصيب: السوبرفايزر مش متاح" - the control channel between the Supervisor (ControlServer)
 * and clients living in another process (the install command runs inside a Worker).
 * REAL: ControlServer, supervisor-client, socketPath, real sockets, a killed child process (stale socket),
 *       the install command + real auth store + real provisioner talking THROUGH the real socket.
 * FAKE: AccountManager (in-memory), WhatsApp socket.
 * Run: node core/account/supervisorChannel.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import { spawn } from 'child_process';

process.env.DEV_NUMBERS = '201000000001';
process.env.DEV_LIDS = '900000000001';

const { ControlServer } = await import('./ControlServer.js');
const { createSupervisorClient, SupervisorUnavailableError } = await import('../../dashboard/lib/supervisor-client.js');
const socketPath = await import('./socketPath.js');
const install = await import('../../plugins/إعدادات/install.js');
const { createAuthStore } = await import('../../dashboard/lib/auth-store.js');

let passed = 0; let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asta-chan-'));
const quiet = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeManager(projectRoot) {
  const accounts = new Map(); let seq = 0; let code = 0;
  const view = (id) => (accounts.has(id) ? JSON.parse(JSON.stringify(accounts.get(id))) : null);
  return {
    projectRoot, accounts,
    listAccounts: () => [...accounts.keys()].map(view),
    getAccount: (id) => view(id),
    ensureAccountForOwner(owner) {
      for (const a of accounts.values()) if (a.ownerUserId === owner) return { account: view(a.accountId), created: false };
      const accountId = `acc_${++seq}`; accounts.set(accountId, { accountId, ownerUserId: owner, worker: null });
      return { account: view(accountId), created: true };
    },
    async startAccount(id) { accounts.get(id).worker = { status: 'starting', pairing: { state: 'waiting', code: null } }; return view(id); },
    async restartAccount(id) { return this.startAccount(id); },
    async deleteAccount(id) { if (!accounts.delete(id)) throw new Error(`Account "${id}" does not exist`); return true; },
    async requestPairing(id) { accounts.get(id).worker = { status: 'starting', pairing: { state: 'pairing', code: `ABCD123${++code % 10}` } }; },
  };
}

// 1. .env path honored by BOTH sides
await test('SUPERVISOR_SOCKET_PATH from .env: the client (no explicit path) reaches the server that listens there', async () => {
  const root = tmp(); const sock = path.join(root, 'custom.sock');
  const saved = process.env.SUPERVISOR_SOCKET_PATH; process.env.SUPERVISOR_SOCKET_PATH = sock;
  const server = new ControlServer({ accountManager: fakeManager(root), logger: quiet });
  try {
    await server.start();
    assert.equal(server.socketPath, sock);
    const client = createSupervisorClient({ projectRoot: root });
    assert.deepEqual(await client.listAccounts(), []);
    assert.equal((await client.ping()).ok, true);
  } finally { await server.stop(); if (saved === undefined) delete process.env.SUPERVISOR_SOCKET_PATH; else process.env.SUPERVISOR_SOCKET_PATH = saved; }
});

// 2. configured path cannot be bound -> fallback + rendezvous file, client still finds it
await test('configured path unusable (EACCES/ENOTDIR-like): server falls back, records the real path, client finds it', async () => {
  const root = tmp(); const blocker = path.join(root, 'file-not-dir'); fs.writeFileSync(blocker, 'x');
  const bad = path.join(blocker, 'sub', 'supervisor.sock'); // parent is a FILE -> cannot create/bind
  const saved = process.env.SUPERVISOR_SOCKET_PATH; process.env.SUPERVISOR_SOCKET_PATH = bad;
  const server = new ControlServer({ accountManager: fakeManager(root), logger: quiet });
  try {
    await server.start();
    assert.notEqual(server.socketPath, bad);
    assert.ok(server.bindAttempts.length >= 1 && server.bindAttempts[0].path === bad);
    assert.equal(socketPath.readEndpointFile(root)?.socketPath, server.socketPath);
    const client = createSupervisorClient({ projectRoot: root });
    assert.equal((await client.ping()).ok, true, 'client reads the recorded endpoint');
  } finally { await server.stop(); if (saved === undefined) delete process.env.SUPERVISOR_SOCKET_PATH; else process.env.SUPERVISOR_SOCKET_PATH = saved; }
  assert.equal(socketPath.readEndpointFile(root), null, 'endpoint record removed on stop');
});

// 3. nothing running -> typed ENOENT diagnosis
await test('no Supervisor: ENOENT is reported with the tried paths and an Arabic cause (not the generic line)', async () => {
  const root = tmp(); delete process.env.SUPERVISOR_SOCKET_PATH;
  const client = createSupervisorClient({ projectRoot: root });
  const res = await client.ping();
  assert.equal(res.ok, false); assert.equal(res.reason, 'ENOENT');
  const err = new SupervisorUnavailableError('x', { reason: 'ENOENT', attempts: res.attempts });
  const text = install.describeError(err);
  assert.match(text, /مش موجودة/); assert.ok(text.includes(root), 'shows the path that was tried');
});

// 4. stale socket file (process killed) -> ECONNREFUSED
await test('stale socket left by a killed process: ECONNREFUSED diagnosis', async () => {
  const root = tmp(); const sock = path.join(root, 'stale.sock');
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)},()=>console.log('up'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => child.stdout.once('data', r)); child.kill('SIGKILL'); await new Promise((r) => child.once('exit', r));
  assert.ok(fs.existsSync(sock), 'the stale socket file is still there');
  const client = createSupervisorClient({ projectRoot: root, socketPath: sock });
  const res = await client.ping();
  assert.equal(res.reason, 'ECONNREFUSED');
  assert.match(install.describeError(new SupervisorUnavailableError('x', { reason: 'ECONNREFUSED', attempts: res.attempts })), /مفيش حد سامع/);
  // and a new Supervisor may take that path over (stale file is replaced)
  const server = new ControlServer({ accountManager: fakeManager(root), socketPath: sock, logger: quiet });
  try { await server.start(); assert.equal((await client.ping()).ok, true); } finally { await server.stop(); }
});

// 5. permission/timeouts mapping
await test('diagnostic text for EACCES / ENAMETOOLONG / TIMEOUT names the real cause', () => {
  const t = (reason) => install.describeError(new SupervisorUnavailableError('x', { reason, attempts: [{ path: '/p.sock', code: reason }] }));
  assert.match(t('EACCES'), /صلاحية/); assert.match(t('ENAMETOOLONG'), /طويل/); assert.match(t('TIMEOUT'), /مردّش/);
  assert.match(t('WEIRD'), /مش متاح/);
});

// 6. a second Supervisor must not steal a live socket
await test('second Supervisor on a live socket is refused and the first keeps working', async () => {
  const root = tmp(); const sock = path.join(root, 'live.sock');
  const a = new ControlServer({ accountManager: fakeManager(root), socketPath: sock, logger: quiet });
  const b = new ControlServer({ accountManager: fakeManager(root), socketPath: sock, logger: quiet });
  try {
    await a.start();
    await assert.rejects(() => b.start(), (e) => e.code === 'EADDRINUSE_LIVE');
    assert.equal((await createSupervisorClient({ projectRoot: root, socketPath: sock }).ping()).ok, true);
  } finally { await a.stop(); }
});

// 7. late Supervisor: wait, then proceed; give up cleanly otherwise
await test('waitForSupervisor: retries while booting, then succeeds; gives up with the typed error; other errors pass through', async () => {
  let n = 0; const noSleep = () => Promise.resolve();
  const sup = { listAccounts: async () => { if (++n < 3) throw new SupervisorUnavailableError('down', { reason: 'ENOENT' }); return []; } };
  assert.deepEqual(await install.waitForSupervisor(sup, { sleep: noSleep }), []); assert.equal(n, 3);
  const dead = { listAccounts: async () => { throw new SupervisorUnavailableError('down', { reason: 'ENOENT' }); } };
  await assert.rejects(() => install.waitForSupervisor(dead, { tries: 2, sleep: noSleep }), (e) => e.name === 'SupervisorUnavailableError');
  const odd = { listAccounts: async () => { throw new Error('boom'); } };
  await assert.rejects(() => install.waitForSupervisor(odd, { sleep: noSleep }), /boom/);
});

// 8. full install cycle THROUGH the real socket: account -> bot -> pairing code
await test('full install through the real control socket: user + account created once, pairing code delivered, retry creates no duplicate', async () => {
  const root = tmp(); const manager = fakeManager(root); const sock = path.join(root, 'sup.sock');
  const server = new ControlServer({ accountManager: manager, socketPath: sock, logger: quiet });
  await server.start();
  try {
    const auth = createAuthStore(path.join(root, 'dash'));
    auth.ensureAccounts([{ username: 'panel_owner', password: 'Panel@pass-123', role: 'owner' }]);
    const sent = [];
    const waSock = { async sendMessage(jid, c) { sent.push({ jid, text: c?.text || '' }); return { key: { id: `m${sent.length}` } }; }, async onWhatsApp() { return []; } };
    const developer = (await import('../../handlers/developer.js')).default;
    const perms = { isDeveloper: (c) => developer.isDeveloper(c), isOwner: (c) => developer.isDeveloper(c), isProtectedTarget: () => false };
    const make = () => install.createInstallCommand({
      getPermissions: async () => perms, getAuthStore: async () => auth,
      getSupervisor: async () => createSupervisorClient({ projectRoot: root, socketPath: sock }),
      getAudit: async () => ({ log() {} }), publicIp: async () => null,
      env: { PUBLIC_URL: 'http://panel.test', INSTALL_CODE_COOLDOWN_SEC: '0', INSTALL_MAX_PER_ACTOR_PER_HOUR: '0', INSTALL_MAX_PENDING_PER_ACTOR: '0' },
      statePath: () => path.join(root, 'install-state.json'), sleep: async () => { await sleep(1); }, log() {}, pollIntervalMs: 0, watchIntervalMs: 0, watchConnectMs: 0,
    });
    const msg = { key: { remoteJid: '201000000001@s.whatsapp.net', fromMe: false } };
    const run = () => make().execute({ sock: waSock, msg, args: ['201333333333'], sender: { pn: '201000000001@s.whatsapp.net', lid: null }, account: { id: 'default' } });
    await run();
    assert.equal(manager.accounts.size, 1, 'exactly one bot account');
    assert.ok(sent.some((m) => /ABCD-123\d/.test(m.text)), 'pairing code delivered');
    assert.ok(!sent.some((m) => /فشل التنصيب/.test(m.text)), 'no failure message');
    await run();
    assert.equal(manager.accounts.size, 1, 'repeating the install never creates a second account');
  } finally { await server.stop(); }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
