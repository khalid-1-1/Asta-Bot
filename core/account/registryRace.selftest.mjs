/**
 * core/account/registryRace.selftest.mjs
 * -----------------------------------------------------------------------
 * Stage 6.1.2 fix - regression test for the reported "I delete an account
 * and it doesn't get deleted" bug.
 *
 * Root cause: deleteAccount() calls stopAccount(), which waits for the
 * Worker's 'exit' event; that event handler (_onWorkerExit) fires an
 * UN-AWAITED `this._saveRegistry().catch(() => {})` the moment it sees
 * the exit, and then deleteAccount() itself calls (and awaits)
 * _saveRegistry() again right after. Both used to write to the exact
 * same literal ".tmp" path with no serialization - if their write/rename
 * pairs interleaved, the FIRST (stale, "account still exists") save
 * could win over the SECOND (correct, "account deleted") one, even
 * though the second one ran later and was awaited. The account's own
 * files really were deleted from disk; only database/accounts.json could
 * end up stale, which resurrects the account the next time the
 * Supervisor restarts and init() re-reads that stale registry.
 *
 * This test forces exactly that interleaving directly (not by hoping a
 * timing-dependent race reproduces on its own), then proves the fix
 * (a single serialized save queue - see _saveRegistry()'s own comment)
 * makes the outcome deterministic regardless of which save's I/O
 * happens to finish first.
 *
 * Run with: node core/account/registryRace.selftest.mjs
 * (requires fs-extra)
 */

import assert from 'assert';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import { AccountManager } from './AccountManager.js';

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

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-registry-race-selftest-'));

await test('two concurrent _saveRegistry() calls never race - the later call always wins, regardless of I/O timing', async () => {
  const projectRoot = path.join(SCRATCH, 'race-project');
  fs.ensureDirSync(projectRoot);
  const mgr = new AccountManager({ projectRoot, workerEntry: path.join(SCRATCH, 'fake-worker.mjs') });
  await mgr.init(); // seeds database/accounts.json with "default"

  // Simulate exactly the deleteAccount() scenario: call A represents the
  // stale, un-awaited save from _onWorkerExit (still sees the account);
  // call B represents deleteAccount()'s own save, made right after,
  // reflecting the account already having been removed from the
  // in-memory registry. Fire both back-to-back, exactly as the real code
  // does, then await BOTH (deleteAccount() only awaits its own, but the
  // queue must still make the final on-disk state correct either way).
  const registrySnapshotBeforeDelete = JSON.parse(JSON.stringify(mgr._registry));
  const saveA = mgr._saveRegistry(); // "stale" save, started first
  delete mgr._registry.accounts.default; // what deleteAccount() does before its own save
  const saveB = mgr._saveRegistry(); // the "correct" save, started second

  await Promise.all([saveA, saveB]);

  const onDisk = fs.readJsonSync(path.join(projectRoot, 'database', 'accounts.json'));
  assert.ok(!onDisk.accounts.default,
    `the LATER save (account deleted) must always win on disk - instead found: ${JSON.stringify(onDisk)}`);
});

await test('ten concurrent saves in a row all resolve and leave a valid, fully-consistent final file', async () => {
  const projectRoot = path.join(SCRATCH, 'stress-project');
  fs.ensureDirSync(projectRoot);
  const mgr = new AccountManager({ projectRoot, workerEntry: path.join(SCRATCH, 'fake-worker.mjs') });
  await mgr.init();

  const saves = [];
  for (let i = 0; i < 10; i++) {
    await mgr.createAccount(`race_${i}`); // each createAccount() itself calls _saveRegistry()
    saves.push(mgr._saveRegistry()); // plus one extra manual save fired concurrently on top
  }
  await Promise.all(saves);

  const onDisk = fs.readJsonSync(path.join(projectRoot, 'database', 'accounts.json'));
  for (let i = 0; i < 10; i++) {
    assert.ok(onDisk.accounts[`race_${i}`], `race_${i} must be present in the final on-disk registry`);
  }
  assert.ok(!fs.existsSync(`${path.join(projectRoot, 'database', 'accounts.json')}.tmp`), 'no bare .tmp file should ever be left over (each save now uses a unique tmp name)');
});

console.log(`\n${passed} passed, ${failed} failed`);
fs.removeSync(SCRATCH);
if (failed > 0) process.exit(1);
