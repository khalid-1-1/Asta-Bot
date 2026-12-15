/**
 * core/account/stage6_1.selftest.mjs
 * -----------------------------------------------------------------------
 * Stage 6.1 (Console Restoration + Theme Runtime + Termux Compatibility).
 * Covers the items not already exercised by the Stage 5/6 selftests:
 *
 *   #9  atomic database/accounts.json writes (.tmp + rename, no partial file)
 *   #10 rolling daily backup under database/backups/
 *   #11 supervisor.sock falls back to $HOME/.asta/ on Android shared storage
 *   #6/#7 regression guard: main.js must never call terminalLogger's
 *        tagging functions itself (that's the exact bug this stage fixes -
 *        see docs/STAGE_6_1_FIX.md)
 *
 * Run with: node core/account/stage6_1.selftest.mjs
 * (requires fs-extra, like AccountManager.selftest.mjs)
 */

import assert from 'assert';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { AccountManager } from './AccountManager.js';
import { ControlServer } from './ControlServer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS - ${name}`);
    passed += 1;
  } catch (e) {
    console.log(`FAIL - ${name}: ${e?.stack || e}`);
    failed += 1;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`PASS - ${name}`);
    passed += 1;
  } catch (e) {
    console.log(`FAIL - ${name}: ${e?.stack || e}`);
    failed += 1;
  }
}

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-stage6-1-selftest-'));

// --- #9/#10: atomic write + daily backup --------------------------------

await asyncTest('_saveRegistry() writes atomically and leaves no .tmp file behind', async () => {
  const projectRoot = path.join(SCRATCH, 'atomic-project');
  fs.ensureDirSync(projectRoot);
  const mgr = new AccountManager({ projectRoot, workerEntry: path.join(SCRATCH, 'fake-worker.mjs') });
  await mgr.init(); // creates database/accounts.json with the auto-registered "default"

  const registryPath = path.join(projectRoot, 'database', 'accounts.json');
  assert.ok(fs.existsSync(registryPath), 'accounts.json should exist after init()');
  assert.ok(!fs.existsSync(`${registryPath}.tmp`), 'no leftover .tmp file after a successful save');

  const onDisk = fs.readJsonSync(registryPath);
  assert.ok(onDisk.accounts && onDisk.accounts.default, 'the registry on disk must be valid, complete JSON');
});

await asyncTest('_saveRegistry() creates exactly one dated backup per day, not one per save', async () => {
  const projectRoot = path.join(SCRATCH, 'backup-project');
  fs.ensureDirSync(projectRoot);
  const mgr = new AccountManager({ projectRoot, workerEntry: path.join(SCRATCH, 'fake-worker.mjs') });
  await mgr.init();
  await mgr.createAccount('account_2'); // a second _saveRegistry() call, same day

  const backupsDir = path.join(projectRoot, 'database', 'backups');
  const dateStr = new Date().toISOString().slice(0, 10);
  const backupPath = path.join(backupsDir, `accounts-${dateStr}.json`);
  assert.ok(fs.existsSync(backupPath), "today's backup file should exist");

  const files = fs.readdirSync(backupsDir).filter((f) => f.endsWith('.json'));
  assert.strictEqual(files.length, 1, `expected exactly one backup file for today, got: ${files.join(', ')}`);
});

await asyncTest('a corrupt-looking .tmp from a previous crash never gets picked up as the real registry', async () => {
  const projectRoot = path.join(SCRATCH, 'crash-project');
  fs.ensureDirSync(path.join(projectRoot, 'database'));
  // Simulate a crash that happened mid-write in a PREVIOUS run: a real,
  // valid accounts.json plus a leftover, half-written .tmp beside it.
  const registryPath = path.join(projectRoot, 'database', 'accounts.json');
  fs.writeJsonSync(registryPath, { accounts: { default: { accountId: 'default', status: 'offline' } } });
  fs.writeFileSync(`${registryPath}.tmp`, '{"accounts": {"def'); // truncated garbage

  const mgr = new AccountManager({ projectRoot, workerEntry: path.join(SCRATCH, 'fake-worker.mjs') });
  await mgr.init();
  const ids = mgr.listAccounts().map((a) => a.accountId);
  assert.deepStrictEqual(ids, ['default'], 'init() must read the real (valid) file, never the stray .tmp');
});

// --- #11: supervisor.sock on Android shared storage ---------------------

test('ControlServer defaults to database/supervisor.sock on an ordinary filesystem', () => {
  const fakeAccountManager = { projectRoot: '/home/user/AstaBot' };
  const server = new ControlServer({ accountManager: fakeAccountManager });
  assert.strictEqual(server.socketPath, path.join('/home/user/AstaBot', 'database', 'supervisor.sock'));
});

test('ControlServer automatically falls back to $HOME/.asta/ when the project is under Android shared storage', () => {
  const fakeAccountManager = { projectRoot: '/storage/emulated/0/AstaBot' };
  const server = new ControlServer({ accountManager: fakeAccountManager });
  assert.strictEqual(server.socketPath, path.join(os.homedir(), '.asta', 'supervisor.sock'));
});

test('an explicit socketPath always overrides the automatic fallback', () => {
  const fakeAccountManager = { projectRoot: '/storage/emulated/0/AstaBot' };
  const server = new ControlServer({ accountManager: fakeAccountManager, socketPath: '/custom/path.sock' });
  assert.strictEqual(server.socketPath, '/custom/path.sock');
});

// --- #6/#7 regression guard ----------------------------------------------

test('main.js never calls terminalLogger\'s tagging functions itself (the exact Stage 6.1 bug)', () => {
  const mainJsPath = path.join(PROJECT_ROOT, 'main.js');
  const source = fs.readFileSync(mainJsPath, 'utf8');
  assert.ok(!/\bgetScopedLogger\s*\(/.test(source),
    'main.js (a Worker) must never call getScopedLogger() - its whole stdout is already re-tagged once by the Supervisor; calling this too produces "[id] [id] ..."');
  assert.ok(!/\bsetScopeThemeColor\s*\(/.test(source),
    'main.js (a Worker) must never call setScopeThemeColor() - that only affects the WORKER\'S OWN terminalLogger instance, which nothing the Supervisor prints ever goes through; the color has to be set on the Supervisor side (see AccountManager.js#_spawn)');
});

test('AccountManager.js resolves each account\'s theme color itself before spawning it', () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'core', 'account', 'AccountManager.js'), 'utf8');
  assert.ok(/setScopeThemeColor\s*\(/.test(source), 'AccountManager._spawn should set the tag color on the Supervisor side');
});

console.log(`\n${passed} passed, ${failed} failed`);
fs.removeSync(SCRATCH);
if (failed > 0) process.exit(1);
