/**
 * core/account/centralDashboard.selftest.mjs
 * -----------------------------------------------------------------------
 * Stage 7-8.1 - unit-level tests for the pieces of the Central Dashboard
 * migration that don't need an HTTP server (the end-to-end, multi-account
 * HTTP test is dashboard/test/dashboard.stage7-8.1-central.test.mjs).
 *
 * Run: node core/account/centralDashboard.selftest.mjs
 *      (or `npm run test:central-unit`)
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { EventEmitter } from 'events';
import { AccountManager } from './AccountManager.js';
import { AccountError, ErrorCodes, sanitizeErrorMessage } from './errors.js';
import { WORKER_QUERY_METHODS, isAllowedWorkerMethod } from './dashboardMethods.js';
import { createDashboardQueryHandler } from './dashboardRpc.js';
import { ToWorker, ToSupervisor } from './ipc.js';
import { CentralDashboard } from '../CentralDashboard.js';
import { mapAccountError } from '../../dashboard/lib/error-map.js';
import { toPublicAccountView, createFanOutContext } from '../../dashboard/lib/worker-context.js';
import { redactSecrets } from '../../dashboard/lib/redact.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const FAKE_WORKER = path.join(ROOT, 'scripts', '__fixtures__', 'fake-worker.mjs');

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try { await fn(); console.log(`PASS - ${name}`); passed += 1; }
    catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed += 1; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- RPC ----
await test('dashboardRpc: allow-listed method on the context returns its result', async () => {
    const replies = [];
    const handle = createDashboardQueryHandler({ buildContext: () => ({ getStats: (a) => ({ a }) }), reply: (t, p) => replies.push([t, p]) });
    assert.strictEqual(handle({ type: ToWorker.DASH_QUERY, requestId: 'r1', method: 'getStats', args: [7] }), true);
    await sleep(20);
    assert.deepStrictEqual(replies[0], [ToSupervisor.DASH_REPLY, { requestId: 'r1', ok: true, result: { a: 7 } }]);
});

await test('dashboardRpc: refuses names off the allow-list, inherited props and non-functions', async () => {
    const replies = [];
    const ctx = Object.assign(Object.create({ inheritedFn: () => 1 }), { getPlugins: () => ({}), getStats: 'not a function' });
    const handle = createDashboardQueryHandler({ buildContext: () => ctx, reply: (t, p) => replies.push(p) });
    for (const method of ['getPlugins', 'toString', 'constructor', '__proto__', 'inheritedFn', 'getStats', 'restartBot', 'getHistoryPath', undefined, 42]) {
        handle({ type: ToWorker.DASH_QUERY, requestId: `r-${String(method)}`, method, args: [] });
    }
    await sleep(30);
    assert.strictEqual(replies.length, 10);
    assert.ok(replies.every((r) => r.ok === false), JSON.stringify(replies));
});

await test('dashboardRpc: ignores other message types and a throwing method becomes an error reply', async () => {
    const replies = [];
    const handle = createDashboardQueryHandler({ buildContext: () => ({ getStats: () => { throw new Error('boom'); } }), reply: (t, p) => replies.push(p) });
    assert.strictEqual(handle({ type: 'PING' }), false);
    assert.strictEqual(handle(null), false);
    handle({ type: ToWorker.DASH_QUERY, requestId: 'x', method: 'getStats' });
    await sleep(20);
    assert.deepStrictEqual(replies[0], { requestId: 'x', ok: false, error: 'boom' });
});

await test('allow-list excludes non-serializable / path-leaking / lifecycle methods', () => {
    for (const m of ['getPlugins', 'getHistoryPath', 'restartBot']) assert.strictEqual(isAllowedWorkerMethod(m), false, m);
    assert.ok(WORKER_QUERY_METHODS.has('getPluginsSummary') && WORKER_QUERY_METHODS.has('getStats'));
});

// ------------------------------------------------------ sanitization ----
await test('sanitizeErrorMessage strips absolute paths, stack frames and control chars', () => {
    const a = sanitizeErrorMessage("ENOENT: no such file or directory, open '/home/user/asta/accounts/x/data/y.json'\n    at Object.open (node:fs:1:1)");
    assert.ok(!a.includes('/home') && !a.includes('at Object'), a);
    assert.ok(!sanitizeErrorMessage('C:\\Users\\me\\secret.txt failed').includes('Users'));
    assert.ok(sanitizeErrorMessage('x'.repeat(500)).length <= 201);
    assert.strictEqual(sanitizeErrorMessage(''), 'Unknown error');
    assert.strictEqual(sanitizeErrorMessage('Account "a/b" already exists'), 'Account "a/b" already exists');
});

await test('mapAccountError: every typed error maps to a fixed status + safe message', () => {
    const cases = [
        [ErrorCodes.ACCOUNT_NOT_FOUND, 404, 'Account not found'],
        [ErrorCodes.ACCOUNT_OFFLINE, 409, 'Account offline'],
        [ErrorCodes.WORKER_TIMEOUT, 504, 'Request timeout'],
        [ErrorCodes.WORKER_EXITED, 503, 'Worker unavailable'],
    ];
    for (const [code, status, message] of cases) {
        const m = mapAccountError(new AccountError(code, 'SECRET /etc/passwd detail'));
        assert.strictEqual(m.status, status);
        assert.strictEqual(m.message, message);
    }
    const w = mapAccountError(new AccountError(ErrorCodes.WORKER_ERROR, 'contains /home/x/y'));
    assert.strictEqual(w.status, 502);
    assert.ok(!w.message.includes('/home'));
    const plain = mapAccountError(new Error("open '/var/lib/asta/x.json' failed"));
    assert.ok(!plain.message.includes('/var/lib'));
    assert.strictEqual(mapAccountError(Object.assign(new Error('EACCES'), { code: 'EACCES' })).code, 'ERROR');
});

await test('redactSecrets keeps context but hides values', () => {
    const r = redactSecrets('user ok password=abc123 Authorization: Bearer abcdefghijklmnopqrstuv apiKey="zzz" done');
    assert.ok(!r.includes('abc123') && !r.includes('abcdefghijkl') && !r.includes('zzz'), r);
    assert.ok(r.includes('user ok') && r.includes('done'));
});

await test('toPublicAccountView: adds summary, drops pid, scrubs lastError, tolerates missing worker', () => {
    const base = { accountId: 'a1', status: 'connected', createdAt: 'x' };
    const up = toPublicAccountView({ ...base, worker: { pid: 123, status: 'connected', restartCount: 0, lastError: null } });
    assert.ok(!('pid' in up.worker));
    assert.deepStrictEqual(up.summary, { accountId: 'a1', processStatus: 'running', connectionStatus: 'connected', workerStatus: 'connected', health: 'healthy' });
    const failedW = toPublicAccountView({ ...base, worker: { pid: null, status: 'failed', lastError: "crash at '/opt/asta/main.js'" } });
    assert.strictEqual(failedW.summary.health, 'down');
    assert.ok(!failedW.worker.lastError.includes('/opt'));
    assert.strictEqual(toPublicAccountView({ ...base, worker: null }).summary.processStatus, 'stopped');
    assert.strictEqual(toPublicAccountView({ ...base, worker: { pid: 5, status: 'reconnecting' } }).summary.health, 'degraded');
    assert.strictEqual(toPublicAccountView({ ...base, worker: { pid: 5, status: 'connected', restartCount: 2 } }).summary.health, 'recovering');
});

await test('fan-out context (scheduler): tolerates a failing account, reports when none run, fails only if all fail', async () => {
    const mk = (accounts, fail = []) => ({
        listAccounts: async () => accounts,
        queryWorker: async (id) => { if (fail.includes(id)) throw new AccountError(ErrorCodes.WORKER_TIMEOUT, 'Request timeout'); return null; },
    });
    const up = (id) => ({ accountId: id, worker: { pid: 1, status: 'connected' } });
    const off = (id) => ({ accountId: id, worker: { pid: null, status: 'offline' } });
    assert.deepStrictEqual(await createFanOutContext(mk([off('a')])).reloadAllPlugins(), { reloaded: 0, failed: 0 });
    assert.deepStrictEqual(await createFanOutContext(mk([up('a'), up('b'), off('c')], ['b'])).reloadAllPlugins(), { reloaded: 1, failed: 1 });
    await assert.rejects(() => createFanOutContext(mk([up('a')], ['a'])).reloadAllPlugins());
});

// ------------------------------------------------- AccountManager ----
function freshRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'asta-central-unit-')); }
const rmRoot = (r) => { try { fs.rmSync(r, { recursive: true, force: true }); } catch (e) { /* ignore */ } };

await test('AccountManager.queryWorkerDashboard: typed errors for unknown / offline / bad method; history path is server-side and confined', async () => {
    const root = freshRoot();
    const m = new AccountManager({ projectRoot: root, workerEntry: FAKE_WORKER, stopTimeoutMs: 1500 });
    await m.init();
    await m.createAccount('acc_one');
    const code = async (p) => { try { await p; return 'ok'; } catch (e) { return e.code; } };
    assert.strictEqual(await code(m.queryWorkerDashboard('acc_missing', 'getStats')), ErrorCodes.ACCOUNT_NOT_FOUND);
    assert.strictEqual(await code(m.queryWorkerDashboard('acc_one', 'getStats')), ErrorCodes.ACCOUNT_OFFLINE);
    assert.strictEqual(await code(m.queryWorkerDashboard('acc_one', 'getPlugins')), ErrorCodes.BAD_REQUEST);
    const hp = m.getAccountHistoryPath('acc_one');
    assert.ok(hp.startsWith(path.join(root, 'accounts', 'acc_one') + path.sep) && hp.endsWith('History.txt'));
    assert.throws(() => m.getAccountHistoryPath('../../etc'));
    rmRoot(root);
});

await test('AccountManager: a DASH_REPLY from a DIFFERENT worker cannot answer another account\'s request (IDOR)', async () => {
    const root = freshRoot();
    process.env.FAKE_WORKER_DASH_HANG = 'acc_x';
    const m = new AccountManager({ projectRoot: root, workerEntry: FAKE_WORKER, stopTimeoutMs: 1500 });
    await m.init();
    await m.createAccount('acc_x'); await m.createAccount('acc_y');
    await m.startAccount('acc_x'); await m.startAccount('acc_y');
    await sleep(600);
    const query = m.queryWorkerDashboard('acc_x', 'getStats', [], { timeoutMs: 800 });
    const outcome = query.then(() => 'answered', (e) => e.code);
    await sleep(100);
    const [requestId] = [...m._dashboardQueries.keys()];
    assert.ok(requestId, 'request should be pending');
    // acc_y "replies" with acc_x's requestId - must be ignored.
    m._onWorkerMessage('acc_y', m.accounts.get('acc_y'), { type: ToSupervisor.DASH_REPLY, requestId, ok: true, result: { stolen: true } });
    assert.strictEqual(m._dashboardQueries.has(requestId), true, 'forged reply must not resolve the request');
    assert.strictEqual(await outcome, ErrorCodes.WORKER_TIMEOUT);
    delete process.env.FAKE_WORKER_DASH_HANG;
    await m.stopAll();
    rmRoot(root);
});

await test('AccountManager: too many in-flight queries for one worker -> WORKER_BUSY; pending queries fail fast when the worker dies', async () => {
    const root = freshRoot();
    process.env.FAKE_WORKER_DASH_HANG = 'acc_busy';
    const m = new AccountManager({ projectRoot: root, workerEntry: FAKE_WORKER, stopTimeoutMs: 1500, maxPendingQueries: 3 });
    await m.init();
    await m.createAccount('acc_busy'); await m.startAccount('acc_busy');
    await sleep(600);
    const pend = [1, 2, 3].map(() => m.queryWorkerDashboard('acc_busy', 'getStats', [], { timeoutMs: 5000 }).then(() => 'ok', (e) => e.code));
    await sleep(50);
    let busy = null;
    try { await m.queryWorkerDashboard('acc_busy', 'getStats'); } catch (e) { busy = e.code; }
    assert.strictEqual(busy, ErrorCodes.WORKER_BUSY);
    await m.stopAccount('acc_busy');
    const settled = await Promise.all(pend);
    assert.ok(settled.every((c) => c === ErrorCodes.WORKER_EXITED), settled.join(','));
    delete process.env.FAKE_WORKER_DASH_HANG;
    await m.stopAll();
    rmRoot(root);
});

await test('AccountManager: DASH_NOTIFY is forwarded with an allow-listed kind and capped text; junk is dropped', async () => {
    const root = freshRoot();
    const got = [];
    const m = new AccountManager({ projectRoot: root, workerEntry: FAKE_WORKER, onDashboardNotification: (id, kind, text) => got.push([id, kind, text]) });
    await m.init();
    await m.createAccount('acc_n');
    const entry = m.accounts.get('acc_n');
    entry.worker = { status: 'starting', child: null }; // _onWorkerMessage ignores accounts with no worker
    m._onWorkerMessage('acc_n', entry, { type: ToSupervisor.DASH_NOTIFY, kind: 'error', text: 'a\u0000b'.padEnd(1000, 'x') });
    m._onWorkerMessage('acc_n', entry, { type: ToSupervisor.DASH_NOTIFY, kind: 'evil', text: 'nope' });
    m._onWorkerMessage('acc_n', entry, { type: ToSupervisor.DASH_NOTIFY, kind: 'alert', text: '' });
    assert.strictEqual(got.length, 1);
    assert.strictEqual(got[0][1], 'error');
    assert.ok(got[0][2].length === 300 && !got[0][2].includes('\u0000'));
    rmRoot(root);
});

// ------------------------------------------------ CentralDashboard ----
function fakeServerModule({ listen = true, disabled = false, failWith = null } = {}) {
    const state = { starts: 0, stops: 0, server: null, lastOptions: null };
    return {
        state,
        startDashboard(ctx, options) {
            state.starts += 1;
            state.lastOptions = { ctx, options };
            if (failWith) { setImmediate(() => options.onListenError(failWith)); const s = new EventEmitter(); state.server = s; return s; }
            if (disabled) return null;
            const s = new EventEmitter();
            state.server = s;
            if (listen) setImmediate(() => options.onListening(4242));
            return s;
        },
        async stopDashboard() { state.stops += 1; },
        isDashboardRunning: () => true,
        getDashboardPort: () => 4242,
    };
}
const silent = { info() {}, warn() {}, error() {}, success() {} };
async function manager() { const root = freshRoot(); const m = new AccountManager({ projectRoot: root, workerEntry: FAKE_WORKER }); await m.init(); return { m, root }; }

await test('CentralDashboard: starts in CENTRAL mode (no static context, in-process supervisor client), start() is idempotent', async () => {
    const { m, root } = await manager();
    const mod = fakeServerModule();
    const cd = new CentralDashboard({ accountManager: m, logger: silent, loadServer: async () => mod, loadNotifications: async () => null });
    const r1 = await cd.start();
    const r2 = await cd.start();
    assert.deepStrictEqual([r1.started, r1.port, r2.started], [true, 4242, true]);
    assert.strictEqual(mod.state.starts, 1, 'must not create a second server');
    assert.strictEqual(mod.state.lastOptions.ctx, null);
    assert.strictEqual(mod.state.lastOptions.options.supervisor.inProcess, true);
    assert.strictEqual(cd.isRunning(), true);
    await cd.stop(); await cd.stop();
    assert.strictEqual(mod.state.stops, 2);
    rmRoot(root);
});

await test('CentralDashboard: a Dashboard that cannot bind/import never throws into the Supervisor', async () => {
    const { m, root } = await manager();
    const bind = new CentralDashboard({ accountManager: m, logger: silent, loadServer: async () => fakeServerModule({ failWith: new Error('EADDRINUSE') }), loadNotifications: async () => null });
    const r1 = await bind.start();
    assert.strictEqual(r1.started, false);
    const imp = new CentralDashboard({ accountManager: m, logger: silent, loadServer: async () => { throw new Error('import boom'); } });
    const r2 = await imp.start();
    assert.strictEqual(r2.started, false);
    const off = new CentralDashboard({ accountManager: m, logger: silent, loadServer: async () => fakeServerModule({ disabled: true }), loadNotifications: async () => null });
    assert.strictEqual((await off.start()).disabled, true);
    rmRoot(root);
});

await test('CentralDashboard: unexpected server close is auto-restarted (bounded); deliberate stop is not', async () => {
    const { m, root } = await manager();
    const mod = fakeServerModule();
    const cd = new CentralDashboard({ accountManager: m, logger: silent, loadServer: async () => mod, loadNotifications: async () => null, restartDelayMs: 20, maxAutoRestarts: 2 });
    await cd.start();
    mod.state.server.emit('close');
    await sleep(120);
    assert.strictEqual(mod.state.starts, 2, 'restarted after an unexpected close');
    mod.state.server.emit('close'); await sleep(200);
    mod.state.server.emit('close'); await sleep(300);
    assert.ok(mod.state.starts <= 3, `restart budget respected (starts=${mod.state.starts})`);
    const before = mod.state.starts;
    await cd.stop();
    mod.state.server.emit('close'); await sleep(150);
    assert.strictEqual(mod.state.starts, before, 'no restart after stop()');
    rmRoot(root);
});

await test('CentralDashboard: worker notifications land in the central queue tagged with the account; unknown kinds are ignored', async () => {
    const { m, root } = await manager();
    const seen = [];
    const notifications = { notifyError: (t) => seen.push(['error', t]), notifyAdminAction: (t) => seen.push(['admin', t]), notifyBackupResult: (t, ok) => seen.push(['backup', t, ok]) };
    const cd = new CentralDashboard({ accountManager: m, logger: silent, loadServer: async () => fakeServerModule(), loadNotifications: async () => notifications });
    await cd.start();
    m.onDashboardNotification('acc_q', 'error', 'boom');
    m.onDashboardNotification('acc_q', 'backup', 'saved');
    m.onDashboardNotification('acc_q', 'nonsense', 'x');
    assert.deepStrictEqual(seen, [['error', '[acc_q] boom'], ['backup', '[acc_q] saved', true]]);
    await cd.stop();
    assert.strictEqual(m.onDashboardNotification, null);
    rmRoot(root);
});

// --------------------------------------------- structural guarantees ----
await test('main.js never starts a Dashboard in a supervised Worker (static guarantees)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    assert.ok(!/^import[^\n]*dashboard\/server\.js/m.test(src), 'no static import of dashboard/server.js');
    assert.ok(/ASTA_WORKER_MODE === 'supervised'/.test(src));
    const fn = src.slice(src.indexOf('function startDashboardOnce()'));
    assert.ok(fn.indexOf('if (supervisedWorker)') > -1 && fn.indexOf('if (supervisedWorker)') < fn.indexOf("import('./dashboard/server.js')"), 'supervised check comes before the (standalone-only) dynamic import');
    assert.ok(!/\.listen\(/.test(src) && !/createServer\(/.test(src), 'main.js opens no server');
});

await test('Only the Supervisor side opens listeners: no http/net server in core/handlers/main outside ControlServer', () => {
    const offenders = [];
    const walk = (dir) => {
        for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, f.name);
            if (f.isDirectory()) { if (!['node_modules', 'plugins', 'test'].includes(f.name)) walk(p); continue; }
            if (!/\.(js|mjs)$/.test(f.name) || /selftest|test\.mjs/.test(f.name)) continue;
            const s = fs.readFileSync(p, 'utf8');
            if (/\.listen\(/.test(s) && !p.endsWith(path.join('core', 'account', 'ControlServer.js'))) offenders.push(path.relative(ROOT, p));
        }
    };
    for (const d of ['core', 'handlers', 'utils']) walk(path.join(ROOT, d));
    assert.deepStrictEqual(offenders, []);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
