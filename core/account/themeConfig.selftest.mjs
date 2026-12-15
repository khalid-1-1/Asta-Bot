/**
 * core/account/themeConfig.selftest.mjs
 * -----------------------------------------------------------------------
 * Console theme / sound tests.
 *
 * Stage 6 stored the selected theme per ACCOUNT (accounts/<id>/config.json).
 * Stage 9 (True Multi-User SaaS) deliberately reversed that: the theme is an
 * OPERATOR / Console setting (database/console.json) and must never be part
 * of an account's own config (which is what an end user's bot settings are).
 * The assertions below replace the old per-account ones with the new rules,
 * and keep the parts that still hold (legacy migration, asset loading is
 * not exercised here, safe fallbacks).
 *
 * Uses a scratch directory under the OS temp dir - never this project's own
 * accounts/, database/ or asta/themes/.
 *
 * Run with: node core/account/themeConfig.selftest.mjs
 */

import assert from 'assert';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import {
  readThemeSoundConfig, writeThemeSoundConfig, readConsoleConfig, writeConsoleConfig,
  migrateLegacyThemeSettings, getSelectedThemeName, consoleConfigPath, isValidThemeName,
} from './themeConfig.js';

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

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-themeconfig-selftest-'));
const fresh = (name) => {
  const root = path.join(SCRATCH, name);
  fs.ensureDirSync(path.join(root, 'asta', 'themes'));
  fs.ensureDirSync(path.join(root, 'accounts'));
  return root;
};
const writeAccountConfig = (root, id, rec) => {
  fs.ensureDirSync(path.join(root, 'accounts', id));
  fs.writeJsonSync(path.join(root, 'accounts', id, 'config.json'), rec, { spaces: 2 });
};
const readAccountConfig = (root, id) => fs.readJsonSync(path.join(root, 'accounts', id, 'config.json'));
const clearEnv = () => { delete process.env.ASTA_ACCOUNT_ID; };

test('no console.json yet -> plain defaults, and reading never creates a file', () => {
  const root = fresh('defaults');
  clearEnv();
  const cfg = readThemeSoundConfig(root);
  assert.strictEqual(cfg.theme, '1');
  assert.strictEqual(cfg.sound, false);
  assert.ok(!fs.existsSync(consoleConfigPath(root)), 'a READ must not write anything');
});

test('reading the theme never touches any accounts/<id>/config.json', () => {
  const root = fresh('readonly');
  writeAccountConfig(root, 'acc_one', { accountId: 'acc_one' });
  process.env.ASTA_ACCOUNT_ID = 'acc_one';
  const before = fs.readFileSync(path.join(root, 'accounts', 'acc_one', 'config.json'), 'utf8');
  readThemeSoundConfig(root);
  clearEnv();
  assert.strictEqual(fs.readFileSync(path.join(root, 'accounts', 'acc_one', 'config.json'), 'utf8'), before);
});

test('writeThemeSoundConfig writes the OPERATOR console config, not any account config', () => {
  const root = fresh('operator-write');
  writeAccountConfig(root, 'acc_one', { accountId: 'acc_one' });
  assert.strictEqual(writeThemeSoundConfig({ theme: '5', sound: true }, root), true);
  const consoleCfg = fs.readJsonSync(consoleConfigPath(root));
  assert.strictEqual(consoleCfg.theme, '5');
  assert.strictEqual(consoleCfg.sound, true);
  const acc = readAccountConfig(root, 'acc_one');
  assert.ok(!('theme' in acc) && !('sound' in acc), 'theme/sound must not appear in an account config');
});

test('a per-account console accent is an operator override and does not leak to other accounts', () => {
  const root = fresh('accent');
  writeConsoleConfig(root, { theme: '2', accountThemes: { acc_a: '7' } });
  assert.strictEqual(getSelectedThemeName('acc_a', root), '7');
  assert.strictEqual(getSelectedThemeName('acc_b', root), '2');
  process.env.ASTA_ACCOUNT_ID = 'acc_b';
  assert.strictEqual(readThemeSoundConfig(root).theme, '2');
  process.env.ASTA_ACCOUNT_ID = 'acc_a';
  assert.strictEqual(readThemeSoundConfig(root).theme, '7');
  clearEnv();
  writeConsoleConfig(root, { accountThemes: { acc_a: null } });
  assert.strictEqual(getSelectedThemeName('acc_a', root), '2', 'removing the override falls back to the console default');
});

test('theme names are restricted to a safe token (no path traversal)', () => {
  assert.strictEqual(isValidThemeName('3'), true);
  assert.strictEqual(isValidThemeName('../../etc'), false);
  assert.strictEqual(isValidThemeName('a/b'), false);
  assert.strictEqual(isValidThemeName(''), false);
  assert.strictEqual(isValidThemeName(7), false);
  const root = fresh('traversal');
  writeConsoleConfig(root, { theme: '../../evil', accountThemes: { acc_a: '../x' } });
  const cfg = readConsoleConfig(root);
  assert.strictEqual(cfg.theme, '1', 'an invalid theme is ignored, not stored');
  assert.deepStrictEqual(cfg.accounts, {});
  // even a hand-edited console.json with a bad value is neutralised on read
  fs.writeJsonSync(consoleConfigPath(root), { theme: '../../evil', sound: 'yes', accounts: { acc_a: { theme: '../x' } } });
  const hand = readConsoleConfig(root);
  assert.strictEqual(hand.theme, '1');
  assert.strictEqual(hand.sound, false);
  assert.deepStrictEqual(hand.accounts, {});
});

test('migration: legacy per-account theme/sound are moved to console.json and REMOVED from account configs', () => {
  const root = fresh('migrate');
  writeAccountConfig(root, 'default', { accountId: 'default', theme: '2', sound: true });
  writeAccountConfig(root, 'acc_a', { accountId: 'acc_a', theme: '5', sound: false });
  writeAccountConfig(root, 'acc_b', { accountId: 'acc_b', theme: '2' });
  const report = migrateLegacyThemeSettings(root, ['default', 'acc_a', 'acc_b']);
  assert.strictEqual(report.seeded, true);
  const cfg = readConsoleConfig(root);
  assert.strictEqual(cfg.theme, '2', 'console default comes from the original default account');
  assert.strictEqual(cfg.sound, true);
  assert.deepStrictEqual(cfg.accounts, { acc_a: { theme: '5' } }, 'only accounts that differed keep an accent');
  for (const id of ['default', 'acc_a', 'acc_b']) {
    const rec = readAccountConfig(root, id);
    assert.ok(!('theme' in rec) && !('sound' in rec), `${id} config.json must no longer carry theme/sound`);
    assert.strictEqual(rec.accountId, id, 'the rest of the account config is preserved');
  }
});

test('migration is idempotent and never overwrites an existing console.json', () => {
  const root = fresh('idempotent');
  writeConsoleConfig(root, { theme: '4', sound: true });
  writeAccountConfig(root, 'default', { accountId: 'default', theme: '2', sound: false });
  migrateLegacyThemeSettings(root, ['default']);
  const cfg = readConsoleConfig(root);
  assert.strictEqual(cfg.theme, '4', 'an operator choice already on disk wins');
  assert.strictEqual(cfg.sound, true);
  const again = migrateLegacyThemeSettings(root, ['default']);
  assert.strictEqual(again.seeded, false);
  assert.deepStrictEqual(again.stripped, []);
  assert.deepStrictEqual(readConsoleConfig(root), cfg);
});

test('migration of a pre-Stage-6 install: seeds from asta/themes/settings.txt + soundState.txt', () => {
  const root = fresh('very-old');
  fs.writeFileSync(path.join(root, 'asta', 'themes', 'settings.txt'), '[6]');
  fs.writeFileSync(path.join(root, 'asta', 'themes', 'soundState.txt'), '[on]');
  writeAccountConfig(root, 'default', { accountId: 'default' });
  migrateLegacyThemeSettings(root, ['default']);
  const cfg = readConsoleConfig(root);
  assert.strictEqual(cfg.theme, '6');
  assert.strictEqual(cfg.sound, true);
});

test('a corrupt console.json is treated as defaults, never a crash', () => {
  const root = fresh('corrupt');
  fs.ensureDirSync(path.join(root, 'database'));
  fs.writeFileSync(consoleConfigPath(root), '{not json');
  const cfg = readConsoleConfig(root);
  assert.strictEqual(cfg.theme, '1');
});

test('with no projectRoot, reads are defaults and writes are a safe no-op', () => {
  clearEnv();
  const cfg = readThemeSoundConfig(undefined);
  assert.strictEqual(cfg.theme, '1');
  assert.strictEqual(writeThemeSoundConfig({ theme: '9' }, undefined), false);
});

console.log(`\n${passed} passed, ${failed} failed`);
fs.removeSync(SCRATCH);
if (failed > 0) process.exit(1);
