/**
 * utils/runtime.selftest.mjs
 * -----------------------------------------------------------------------
 * Stage 6.1, item #15 - Termux/Linux/PM2/SSH detection tests.
 * Dependency-free (no fs-extra) - manipulates process.env directly and
 * always restores it afterwards.
 *
 * Run with: node utils/runtime.selftest.mjs
 */

import assert from 'assert';
import { isInteractiveMode } from './runtime.js';
import { isTermux, isPM2, isAndroidSharedStoragePath, isLikelyVPS } from './environment.js';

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

const ENV_KEYS = ['FORCE_THEME', 'TERMUX_VERSION', 'PREFIX', 'PM2_HOME', 'pm_id', 'PM2_USAGE'];
function withEnv(vars, fn) {
  const prev = {};
  for (const k of ENV_KEYS) prev[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const k of ENV_KEYS) delete process.env[k];
    for (const k of ENV_KEYS) if (prev[k] !== undefined) process.env[k] = prev[k];
  }
}

// isTTY can't be reassigned on the real process.stdout in every environment,
// so these tests only cover the env-var paths of isInteractiveMode() -
// the isTTY path is exercised implicitly by every terminalLogger test that
// forces ASTA_LOG_FORMAT instead of relying on auto-detection.

test('plain Linux/VPS/SSH with none of the opt-in signals is NOT interactive (when not an actual TTY)', () => {
  withEnv({}, () => {
    if (!process.stdout.isTTY) {
      assert.strictEqual(isInteractiveMode(), false);
    }
  });
});

test('FORCE_THEME=true forces interactive mode even without a TTY', () => {
  withEnv({ FORCE_THEME: 'true' }, () => {
    assert.strictEqual(isInteractiveMode(), true);
  });
});

test('FORCE_THEME=false (or anything but the string "true") does not force it on', () => {
  withEnv({ FORCE_THEME: 'false' }, () => {
    if (!process.stdout.isTTY) assert.strictEqual(isInteractiveMode(), false);
  });
  withEnv({ FORCE_THEME: '1' }, () => {
    if (!process.stdout.isTTY) assert.strictEqual(isInteractiveMode(), false);
  });
});

test('TERMUX_VERSION alone is enough to force interactive mode', () => {
  withEnv({ TERMUX_VERSION: '0.118' }, () => {
    assert.strictEqual(isInteractiveMode(), true);
    assert.strictEqual(isTermux(), true);
  });
});

test('PREFIX containing com.termux is also recognized as Termux', () => {
  withEnv({ PREFIX: '/data/data/com.termux/files/usr' }, () => {
    assert.strictEqual(isTermux(), true);
  });
});

test('a plain Linux box is not mistaken for Termux', () => {
  withEnv({}, () => {
    assert.strictEqual(isTermux(), false);
  });
});

test('PM2 env vars are detected without needing FORCE_THEME (item #4: PM2 logs stay plain by default)', () => {
  withEnv({ PM2_HOME: '/home/user/.pm2' }, () => {
    assert.strictEqual(isPM2(), true);
    // Being under PM2 must NOT by itself force interactive/themed mode -
    // only an explicit FORCE_THEME=true or Termux does that (item #4's
    // pseudocode has no PM2 branch on purpose).
    if (!process.stdout.isTTY) assert.strictEqual(isInteractiveMode(), false);
  });
});

test('isAndroidSharedStoragePath recognizes /storage/emulated/<n>/... and /sdcard/...', () => {
  assert.strictEqual(isAndroidSharedStoragePath('/storage/emulated/0/AstaBot/database/supervisor.sock'), true);
  assert.strictEqual(isAndroidSharedStoragePath('/sdcard/AstaBot/database/supervisor.sock'), true);
  assert.strictEqual(isAndroidSharedStoragePath('/home/user/AstaBot/database/supervisor.sock'), false);
  assert.strictEqual(isAndroidSharedStoragePath('/data/data/com.termux/files/home/.asta/supervisor.sock'), false);
});

test('isLikelyVPS is true for a plain Linux box, false under Termux', () => {
  withEnv({}, () => {
    assert.strictEqual(isLikelyVPS(), true);
  });
  withEnv({ TERMUX_VERSION: '0.118' }, () => {
    assert.strictEqual(isLikelyVPS(), false);
  });
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
