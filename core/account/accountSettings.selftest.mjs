/**
 * core/account/accountSettings.selftest.mjs
 * Stage 9 - account-scoped bot settings: validation, allow-list, atomic
 * persistence, legacy migration input, and the Worker's live cached reader.
 * Uses a scratch directory only. Run: node core/account/accountSettings.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  validatePrefix, validateSettingsPatch, normalizeStoredSettings, readSettings, writeSettings, hasStoredSettings,
  parseLegacyConfigSource, getLiveSettings, invalidateSettingsCache, stripLegacyConsoleKeys, ACCOUNT_SETTING_DEFAULTS,
} from './accountSettings.js';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-settings-'));
const cfg = (n) => path.join(dir, n, 'config.json');
const put = (n, rec) => { fs.mkdirSync(path.join(dir, n), { recursive: true }); fs.writeFileSync(cfg(n), JSON.stringify(rec)); };

test('prefix: 1-3 visible characters are accepted', () => {
  for (const p of ['!', '.', '#', '/', 'ab', 'abc', '؟', '😀']) assert.strictEqual(validatePrefix(p).ok, true, p);
});
test('prefix: empty is accepted ("no prefix", same as the WhatsApp settings command)', () => {
  assert.strictEqual(validatePrefix('').ok, true);
});
test('prefix: too long, spaces, control/zero-width/bidi characters and non-strings are rejected', () => {
  for (const p of ['abcd', ' ', 'a b', '\t', '\n!', '\u200B', '!\u202E', '\u0000', 'a\u200Db']) assert.strictEqual(validatePrefix(p).ok, false, JSON.stringify(p));
  for (const p of [null, undefined, 5, {}, ['!']]) assert.strictEqual(validatePrefix(p).ok, false);
});
test('patch: only prefix / bot / mode are settable - theme, role, ownerUserId, accountId are rejected, not ignored', () => {
  for (const key of ['theme', 'sound', 'role', 'ownerUserId', 'accountId', 'isPrimaryOwner', '__proto__x']) {
    const r = validateSettingsPatch({ prefix: '!', [key]: 'x' });
    assert.strictEqual(r.ok, false, key);
    assert.ok(r.errors[key], `error names ${key}`);
  }
});
test('patch: a user may pick public/elite/owner (they fully control their own bot); only \'dev\' is developer-only', () => {
  assert.strictEqual(validateSettingsPatch({ mode: 'elite' }, { role: 'user' }).ok, true);
  assert.strictEqual(validateSettingsPatch({ mode: 'owner' }, { role: 'user' }).ok, true);
  assert.strictEqual(validateSettingsPatch({ mode: 'dev' }, { role: 'user' }).ok, false);
  assert.strictEqual(validateSettingsPatch({ mode: 'dev' }, { role: 'developer' }).ok, true);
  assert.strictEqual(validateSettingsPatch({ mode: 'root' }, { role: 'developer' }).ok, false);
});
test('patch: bad shapes and empty patches are rejected', () => {
  for (const bad of [null, undefined, 'x', 5, [], {}]) assert.strictEqual(validateSettingsPatch(bad).ok, false);
  assert.strictEqual(validateSettingsPatch({ bot: 'maybe' }).ok, false);
});
test('normalize: garbage on disk falls back to defaults, a legacy empty prefix is preserved', () => {
  assert.deepStrictEqual(normalizeStoredSettings(null), ACCOUNT_SETTING_DEFAULTS);
  assert.deepStrictEqual(normalizeStoredSettings({ prefix: 5, bot: 'x', mode: 'y' }), ACCOUNT_SETTING_DEFAULTS);
  assert.strictEqual(normalizeStoredSettings({ prefix: '' }).prefix, '');
  assert.strictEqual(normalizeStoredSettings({ prefix: 'a b' }).prefix, '.');
});
test('write: merges into config.json, keeps other keys, drops legacy theme/sound, is per-file', () => {
  put('a', { accountId: 'a', createdAt: 'x', theme: '3', sound: true, settings: { prefix: '!', bot: 'on', mode: 'public' } });
  put('b', { accountId: 'b', settings: { prefix: '.', bot: 'on', mode: 'public' } });
  const out = writeSettings(cfg('a'), { prefix: '#' });
  assert.strictEqual(out.prefix, '#');
  const a = JSON.parse(fs.readFileSync(cfg('a'), 'utf8'));
  assert.strictEqual(a.accountId, 'a'); assert.strictEqual(a.createdAt, 'x');
  assert.ok(!('theme' in a) && !('sound' in a));
  assert.strictEqual(readSettings(cfg('b')).prefix, '.', 'B is untouched');
});
test('write: no temp files are left behind', () => {
  writeSettings(cfg('a'), { bot: 'off' });
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'a')), ['config.json']);
});
test('hasStoredSettings / missing or corrupt file -> defaults, never a throw', () => {
  assert.strictEqual(hasStoredSettings(cfg('nope')), false);
  assert.deepStrictEqual(readSettings(cfg('nope')), ACCOUNT_SETTING_DEFAULTS);
  fs.mkdirSync(path.join(dir, 'bad')); fs.writeFileSync(cfg('bad'), '{oops');
  assert.deepStrictEqual(readSettings(cfg('bad')), ACCOUNT_SETTING_DEFAULTS);
});
test('legacy: parses prefix / bot / mode out of the old asta/config.js text', () => {
  const src = "let prefix = '!';\nexport default { botState:{ bot: 'off', mode: 'elite' } }";
  assert.deepStrictEqual(parseLegacyConfigSource(src), { prefix: '!', bot: 'off', mode: 'elite' });
  assert.strictEqual(parseLegacyConfigSource("mode: 'on'").mode, 'elite');
  assert.strictEqual(parseLegacyConfigSource("mode: 'off'").mode, 'public');
  assert.strictEqual(parseLegacyConfigSource("let prefix = '';").prefix, '');
  assert.deepStrictEqual(parseLegacyConfigSource('nothing here'), {});
});
test('stripLegacyConsoleKeys returns what it removed and is a no-op the second time', () => {
  put('c', { accountId: 'c', theme: '4', sound: false });
  assert.deepStrictEqual(stripLegacyConsoleKeys(cfg('c')), { theme: '4', sound: false });
  assert.deepStrictEqual(stripLegacyConsoleKeys(cfg('c')), {});
});
test('live reader: picks up a change to the file without a restart, and two files never mix', () => {
  put('w1', { settings: { prefix: '!' } }); put('w2', { settings: { prefix: '.' } });
  invalidateSettingsCache();
  assert.strictEqual(getLiveSettings(cfg('w1')).prefix, '!');
  writeSettings(cfg('w1'), { prefix: '#' });          // atomic rename -> new inode -> cache miss
  assert.strictEqual(getLiveSettings(cfg('w1')).prefix, '#', 'the very next read sees the new prefix');
  assert.strictEqual(getLiveSettings(cfg('w2')).prefix, '.', 'a different account file gives a different answer');
});
test('live reader: serves from cache when unchanged, invalidate forces a re-read, unreadable file keeps last good value', () => {
  put('w3', { settings: { prefix: '?' } });
  invalidateSettingsCache();
  const first = getLiveSettings(cfg('w3'));
  assert.strictEqual(getLiveSettings(cfg('w3')), first, 'same object = served from cache');
  invalidateSettingsCache();
  assert.notStrictEqual(getLiveSettings(cfg('w3')), first);
  fs.rmSync(cfg('w3'));
  assert.strictEqual(getLiveSettings(cfg('w3')).prefix, '?', 'file vanished: keep the last good settings');
});
test('live reader: no config path at all -> defaults', () => {
  assert.deepStrictEqual(getLiveSettings(null), ACCOUNT_SETTING_DEFAULTS);
});

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(dir, { recursive: true, force: true });
if (failed) process.exit(1);
