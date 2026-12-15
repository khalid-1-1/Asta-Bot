/**
 * core/protectedCommands.selftest.mjs
 * Protected commands (recovery commands, the developer command المطور, everything in
 * plugins/الزرف/): ONLY the developer may disable/enable them; a user or manager is
 * refused, and a stale/edited pluginState.json cannot take them down. Ordinary
 * plugins can still be toggled by anybody (for their own bot). Uses a scratch account data directory.
 * Run: node core/protectedCommands.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-protected-'));
process.env.ASTA_ACCOUNT_ID = 'acc_protected_test';
process.env.ASTA_ACCOUNT_DATA_DIR = dataDir; // pluginState reads this at import time

const rules = await import('./protectedCommands.js');
const state = await import('../handlers/pluginState.js');
const { summarizePlugins } = await import('../dashboard/lib/plugin-summary.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
const writeState = (plugins) => fs.writeFileSync(path.join(dataDir, 'pluginState.json'), JSON.stringify({ plugins }));

test('the developer command and the recovery commands are protected; an ordinary command is not', () => {
  for (const c of ['المطور', 'اعدادات', 'bot', 'تفعيل', 'on', 'ON']) assert.strictEqual(rules.hasProtectedCommand([c]), true, c);
  for (const c of ['ping', 'menu', 'sticker', 'اونر']) assert.strictEqual(rules.hasProtectedCommand([c]), false, c);
});
test('everything under plugins/الزرف/ is protected by FOLDER, whatever its command is called', () => {
  for (const id of ['الزرف/boom.js', 'الزرف/finish.js', 'الزرف/nested/x.js']) assert.strictEqual(rules.isProtectedPluginId(id), true, id);
  for (const id of ['ادوات/menu.js', 'المطورين/Owner.js', 'x/الزرف/a.js', '', null, undefined]) assert.strictEqual(rules.isProtectedPluginId(id), false, String(id));
  assert.strictEqual(rules.isProtectedPlugin('الزرف/boom.js', ['totally-new-command']), true);
});
test('WITHOUT developer rights (a user, a manager) setDisabled refuses the developer command', () => {
  const r = state.setDisabled('المطورين/Owner.js', true, { commands: ['المطور'], admin: 'someone' });
  assert.deepStrictEqual(r, { ok: false, reason: 'protected_plugin' });
  assert.strictEqual(state.isDisabled('المطورين/Owner.js', ['المطور']), false);
});
test('WITHOUT developer rights every zarf plugin is refused, even with an unrelated command name', () => {
  for (const f of ['3dd', 'boom', 'finish', 'jids', 'kickall', 'mazrofin', 'zarf']) {
    const r = state.setDisabled(`الزرف/${f}.js`, true, { commands: ['some-command'], admin: 'a' });
    assert.strictEqual(r.reason, 'protected_plugin', f);
    assert.strictEqual(state.isDisabled(`الزرف/${f}.js`, ['some-command']), false, f);
  }
});
test('WITHOUT developer rights the recovery commands are refused too', () => {
  for (const c of ['اعدادات', 'bot', 'تفعيل', 'on']) assert.strictEqual(state.setDisabled(`x/${c}.js`, true, { commands: [c] }).ok, false, c);
});
test('the DEVELOPER (allowProtected) can disable and re-enable ANY command, protected ones included', () => {
  const cases = [['المطورين/Owner.js', ['المطور']], ['الزرف/boom.js', ['boom']], ['x/settings.js', ['اعدادات']], ['x/on.js', ['on']]];
  for (const [id, cmds] of cases) {
    assert.deepStrictEqual(state.setDisabled(id, true, { commands: cmds, admin: 'dev', allowProtected: true }), { ok: true }, id);
    assert.strictEqual(state.isDisabled(id, cmds), true, `${id} is really off`);
    assert.deepStrictEqual(state.setDisabled(id, false, { commands: cmds, admin: 'dev', allowProtected: true }), { ok: true }, id);
    assert.strictEqual(state.isDisabled(id, cmds), false, `${id} is back on`);
  }
});
test('once the developer switched a protected command off, a user/manager cannot switch it back on', () => {
  state.setDisabled('المطورين/Owner.js', true, { commands: ['المطور'], allowProtected: true });
  assert.strictEqual(state.setDisabled('المطورين/Owner.js', false, { commands: ['المطور'] }).reason, 'protected_plugin');
  assert.strictEqual(state.isDisabled('المطورين/Owner.js', ['المطور']), true, 'still off');
  state.setDisabled('المطورين/Owner.js', false, { commands: ['المطور'], allowProtected: true });
});
test('an ordinary plugin can be disabled and re-enabled by anybody', () => {
  assert.deepStrictEqual(state.setDisabled('ادوات/menu.js', true, { commands: ['menu'], admin: 'u' }), { ok: true });
  assert.strictEqual(state.isDisabled('ادوات/menu.js', ['menu']), true);
  assert.deepStrictEqual(state.setDisabled('ادوات/menu.js', false, { commands: ['menu'] }), { ok: true });
  assert.strictEqual(state.isDisabled('ادوات/menu.js', ['menu']), false);
});
test('a stale / hand-edited state file that merely says "disabled" cannot take a protected command down', () => {
  state.importAll({ 'الزرف/boom.js': { disabled: true }, 'المطورين/Owner.js': { disabled: true }, 'ادوات/menu.js': { disabled: true } });
  assert.strictEqual(state.isDisabled('الزرف/boom.js', ['boom']), false);
  assert.strictEqual(state.isDisabled('المطورين/Owner.js', ['المطور']), false);
  assert.strictEqual(state.isDisabled('ادوات/menu.js', ['menu']), true, 'ordinary plugins keep their state');
});
test('...but a deliberate developer switch-off (marker) survives a backup export/import round trip', () => {
  state.setDisabled('الزرف/finish.js', true, { commands: ['finish'], allowProtected: true });
  const exported = state.exportAll();
  assert.strictEqual(exported['الزرف/finish.js'].protectedOverride, true);
  state.importAll({});
  state.importAll(exported);
  assert.strictEqual(state.isDisabled('الزرف/finish.js', ['finish']), true);
  state.setDisabled('الزرف/finish.js', false, { commands: ['finish'], allowProtected: true });
});
test('the Dashboard summary marks the protected ones and reports the state it is given', () => {
  const plugins = {
    'المطور': { command: 'المطور', execute() {}, filePath: '/p/plugins/المطورين/Owner.js', pluginId: 'المطورين/Owner.js' },
    boom: { command: 'boom', execute() {}, filePath: '/p/plugins/الزرف/boom.js', pluginId: 'الزرف/boom.js' },
    menu: { command: 'menu', execute() {}, filePath: '/p/plugins/ادوات/menu.js', pluginId: 'ادوات/menu.js' },
  };
  const list = summarizePlugins(plugins, { getPluginStateInfo: (c) => ({ pluginId: plugins[c].pluginId, disabled: c === 'menu' }) });
  const by = Object.fromEntries(list.map((p) => [p.command, p]));
  assert.strictEqual(by['المطور'].protected, true);
  assert.strictEqual(by.boom.protected, true);
  assert.strictEqual(by.menu.protected, false);
  assert.strictEqual(by.menu.disabled, true);
  assert.strictEqual(by.boom.disabled, false);
});
test('the summary falls back to the file path when a handler has no pluginId', () => {
  const list = summarizePlugins({ z: { command: 'z', execute() {}, filePath: '/x/plugins/الزرف/zarf.js' } });
  assert.strictEqual(list[0].protected, true);
});

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(dataDir, { recursive: true, force: true });
if (failed) process.exit(1);
