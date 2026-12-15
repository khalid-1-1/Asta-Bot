/**
 * core/account/AccountManager.selftest.mjs
 * -----------------------------------------------------------------------
 * Stage 3 (Real Multi-Account Runtime), item #33.
 *
 * Same style as the project's existing core/watchdog.selftest.mjs -
 * assert-based, pass/fail counters, non-zero exit on any failure. Run
 * with: node core/account/AccountManager.selftest.mjs (or `npm run
 * test:account-manager`).
 *
 * Uses scripts/__fixtures__/fake-worker.mjs instead of the real main.js
 * as AccountManager's workerEntry, so these tests exercise real
 * process-per-account forking, IPC, crash-restart backoff, and graceful
 * stop - without needing @whiskeysockets/baileys installed or any
 * network access, neither of which this environment has.
 *
 * Each test gets its own throwaway project root under os.tmpdir(), so
 * tests never touch this repo's real accounts/ or database/.
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { AccountManager, validateAccountId, generateAccountId } from './AccountManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FAKE_WORKER = path.join(__dirname, '..', '..', 'scripts', '__fixtures__', 'fake-worker.mjs');

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        console.log(`PASS - ${name}`);
        passed += 1;
    } catch (e) {
        console.log(`FAIL - ${name}: ${e?.stack || e}`);
        failed += 1;
    }
}

function freshRoot() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-accountmanager-test-'));
    return dir;
}

function newManager(root, opts = {}) {
    return new AccountManager({
        projectRoot: root,
        workerEntry: FAKE_WORKER,
        stopTimeoutMs: 1500,
        maxRestartAttempts: 3,
        restartBackoffMs: [100, 150, 200],
        ...opts,
    });
}

async function waitFor(fn, { timeoutMs = 5000, intervalMs = 50 } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (await fn()) return true;
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    return false;
}

// --- §1/#2/#3 - account creation, folders, isolation ----------------------

await test('createAccount() creates accounts/<id>/{auth,data,logs,cache}/config.json', async () => {
    const root = freshRoot();
    const manager = newManager(root);
    await manager.init(); // auto-creates "default"
    const record = await manager.createAccount('acc_test_001');
    assert.strictEqual(record.accountId, 'acc_test_001');
    for (const sub of ['auth', 'data', 'logs', 'cache']) {
        assert.ok(fs.existsSync(path.join(root, 'accounts', 'acc_test_001', sub)), `missing ${sub}/`);
    }
    assert.ok(fs.existsSync(path.join(root, 'accounts', 'acc_test_001', 'config.json')), 'missing config.json');
});

await test('two accounts get fully isolated directories - no shared paths', async () => {
    const root = freshRoot();
    const manager = newManager(root);
    await manager.init();
    const a = await manager.createAccount();
    const b = await manager.createAccount();
    const ca = manager.accounts.get(a.accountId).context.paths;
    const cb = manager.accounts.get(b.accountId).context.paths;
    for (const key of ['auth', 'data', 'logs', 'cache', 'config']) {
        assert.notStrictEqual(ca[key], cb[key], `paths.${key} collided between accounts`);
        assert.ok(!ca[key].startsWith(cb[key]) && !cb[key].startsWith(ca[key]), `paths.${key} nested inside the other account`);
    }
});

// --- start/stop lifecycle ---------------------------------------------

await test('startAccount() forks a real worker that reaches "connecting" after READY', async () => {
    const root = freshRoot();
    const manager = newManager(root);
    await manager.init();
    const { accountId } = await manager.createAccount('acc_lifecycle');
    await manager.startAccount(accountId);
    const ok = await waitFor(() => manager.getAccount(accountId).worker?.status === 'connecting');
    assert.ok(ok, `expected status "connecting", got ${JSON.stringify(manager.getAccount(accountId).worker)}`);
    await manager.stopAccount(accountId);
});

await test('stopAccount() gracefully stops a cooperative worker (status -> offline)', async () => {
    const root = freshRoot();
    const manager = newManager(root);
    await manager.init();
    const { accountId } = await manager.createAccount('acc_stop_ok');
    await manager.startAccount(accountId);
    await waitFor(() => manager.getAccount(accountId).worker?.status === 'connecting');
    await manager.stopAccount(accountId);
    const acc = manager.getAccount(accountId);
    assert.strictEqual(acc.worker.status, 'offline');
    assert.strictEqual(acc.status, 'offline'); // registry was updated too
});

await test('stopAccount() force-kills a worker that ignores STOP, within stopTimeoutMs', async () => {
    const root = freshRoot();
    const manager = newManager(root, { stopTimeoutMs: 800 });
    await manager.init();
    const { accountId } = await manager.createAccount('acc_stubborn');
    process.env.FAKE_WORKER_IGNORE_STOP = '1';
    try {
        await manager.startAccount(accountId);
        await waitFor(() => manager.getAccount(accountId).worker?.status === 'connecting');
        const startedAt = Date.now();
        await manager.stopAccount(accountId);
        const elapsed = Date.now() - startedAt;
        assert.ok(elapsed < 3000, `force-kill took too long: ${elapsed}ms`);
        assert.strictEqual(manager.getAccount(accountId).worker.pid, null);
    } finally {
        delete process.env.FAKE_WORKER_IGNORE_STOP;
    }
});

// --- crash / restart ----------------------------------------------------

await test('a crashing worker is restarted automatically (new pid, restartCount > 0)', async () => {
    const root = freshRoot();
    const manager = newManager(root);
    await manager.init();
    const { accountId } = await manager.createAccount('acc_crash_once');
    process.env.FAKE_WORKER_EXIT_CODE = '';
    // First boot behaves normally...
    await manager.startAccount(accountId);
    await waitFor(() => manager.getAccount(accountId).worker?.status === 'connecting');
    const firstPid = manager.getAccount(accountId).worker.pid;
    // ...then force it to crash on its NEXT spawn only, by killing the
    // current one and re-spawning with a bad exit code once.
    const entry = manager.accounts.get(accountId);
    entry.worker.intentionalStop = false;
    process.env.FAKE_WORKER_EXIT_CODE = '7';
    entry.worker.child.kill('SIGKILL');
    await waitFor(() => manager.getAccount(accountId).worker?.restartCount >= 1, { timeoutMs: 3000 });
    delete process.env.FAKE_WORKER_EXIT_CODE;
    const ok = await waitFor(() => {
        const pid = manager.getAccount(accountId).worker?.pid;
        return pid && pid !== firstPid;
    }, { timeoutMs: 3000 });
    assert.ok(ok, 'expected a new worker pid after crash-restart');
    await manager.stopAccount(accountId);
});

await test('restart-loop protection: gives up after maxRestartAttempts and marks "failed"', async () => {
    const root = freshRoot();
    const manager = newManager(root, { maxRestartAttempts: 2, restartBackoffMs: [50, 50] });
    await manager.init();
    const { accountId } = await manager.createAccount('acc_always_crashes');
    process.env.FAKE_WORKER_EXIT_CODE = '1';
    try {
        await manager.startAccount(accountId);
        const ok = await waitFor(() => manager.getAccount(accountId).worker?.status === 'failed', { timeoutMs: 4000 });
        assert.ok(ok, `expected status "failed", got ${JSON.stringify(manager.getAccount(accountId).worker)}`);
        assert.strictEqual(manager.getAccount(accountId).worker.restartCount, 2);
    } finally {
        delete process.env.FAKE_WORKER_EXIT_CODE;
    }
});

await test('crash isolation: crashing account A does not affect account B\'s worker/pid/restartCount', async () => {
    const root = freshRoot();
    const manager = newManager(root, { maxRestartAttempts: 2, restartBackoffMs: [50, 50] });
    await manager.init();
    const a = await manager.createAccount('acc_iso_a');
    const b = await manager.createAccount('acc_iso_b');

    await manager.startAccount(b.accountId);
    await waitFor(() => manager.getAccount(b.accountId).worker?.status === 'connecting');
    const bPidBefore = manager.getAccount(b.accountId).worker.pid;

    process.env.FAKE_WORKER_EXIT_CODE = '1';
    try {
        await manager.startAccount(a.accountId);
        await waitFor(() => manager.getAccount(a.accountId).worker?.status === 'failed', { timeoutMs: 4000 });
    } finally {
        delete process.env.FAKE_WORKER_EXIT_CODE;
    }

    const bAfter = manager.getAccount(b.accountId);
    assert.strictEqual(bAfter.worker.pid, bPidBefore, "account B's worker pid changed - crash isolation broken");
    assert.strictEqual(bAfter.worker.restartCount, 0, "account B's restartCount changed - crash isolation broken");
    await manager.stopAccount(b.accountId);
});

// --- id validation --------------------------------------------------------

await test('validateAccountId rejects path traversal and invalid characters', () => {
    for (const bad of ['../etc', 'a/b', 'a\\b', '..', '.', '', 'a b', 'a'.repeat(200), null, undefined, 123]) {
        assert.throws(() => validateAccountId(bad), `expected "${bad}" to be rejected`);
    }
    assert.strictEqual(validateAccountId('acc_ab12cd34'), 'acc_ab12cd34');
});

await test('generateAccountId() always produces an id that passes validateAccountId()', () => {
    for (let i = 0; i < 20; i++) {
        const id = generateAccountId();
        assert.strictEqual(validateAccountId(id), id);
    }
});

// --- registry persistence --------------------------------------------------

await test('registry persists across a fresh AccountManager instance (simulates a Supervisor restart)', async () => {
    const root = freshRoot();
    const registryPath = path.join(root, 'database', 'accounts.json');
    const managerA = newManager(root, { registryPath });
    await managerA.init();
    await managerA.createAccount('acc_persisted');

    const managerB = newManager(root, { registryPath });
    await managerB.init();
    assert.ok(managerB.hasAccount('acc_persisted'), 'second AccountManager instance did not see the first one\'s account');
    assert.ok(managerB.hasAccount('default'), 'second instance lost the auto-created default account');
});

// --- deletion --------------------------------------------------------------

await test('deleteAccount() removes accounts/<id>/ and the registry entry', async () => {
    const root = freshRoot();
    const manager = newManager(root);
    await manager.init();
    const { accountId } = await manager.createAccount('acc_to_delete');
    const dir = path.join(root, 'accounts', accountId);
    assert.ok(fs.existsSync(dir));
    await manager.deleteAccount(accountId);
    assert.ok(!fs.existsSync(dir), 'account directory was not removed');
    assert.ok(!manager.hasAccount(accountId), 'account still present after delete');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
