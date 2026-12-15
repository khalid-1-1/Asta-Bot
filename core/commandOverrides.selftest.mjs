/**
 * core/commandOverrides.selftest.mjs
 * Command Control: the developer changes names / aliases / category / description / usage /
 * access level / scope / cooldown / visibility of any command from the Dashboard, stored as
 * data (database/command-overrides.json) - never in the plugin files.
 *
 * Validation, effective metadata, the whole-state safety checks, history/undo, import and the
 * storage are exercised here; the level semantics are checked against the REAL
 * handlers/permissions.js canExecute() (skipped, and reported as SKIP, if its dependencies
 * are not installed). Scratch directory only.
 * Run: node core/commandOverrides.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import * as co from './commandOverrides.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0, skipped = 0;
function test(name, fn) { try { fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; } }
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-cmdov-'));

let permissions = null;
try { const m = await import('../handlers/permissions.js'); permissions = m.default || m; } catch (e) { permissions = null; }

// a plugin the way a file defines it
const mk = (o = {}) => ({ pluginId: 'ادوات/menu.js', command: ['menu', 'قائمة'], category: 'ادوات', description: 'shows the menu', usage: 'menu', execute() {}, ...o });
const load = (h, data) => co.applyToHandler(h, Array.isArray(h.command) ? h.command : [h.command], data);
const data = (plugins = {}, categories = {}) => ({ ...co.emptyOverrides(), plugins, categories });

// ---------------------------------------------------------------- validation
test('names: a comma/Arabic-comma string or a list; trimmed, de-duplicated (case-insensitive), 1-8 items', () => {
  assert.deepStrictEqual(co.validateField('names', ' menu , قائمة،Menu ,help').value, ['menu', 'قائمة', 'help']);
  assert.deepStrictEqual(co.validateField('names', ['a', 'b']).value, ['a', 'b']);
  for (const bad of ['', ' , ', [], ['a b'], ['x'.repeat(33)], ['a\u200Bb'], ['ok', 5], 5, ['1', '2', '3', '4', '5', '6', '7', '8', '9']]) assert.ok(co.validateField('names', bad).error, JSON.stringify(bad));
});
test('category / description / usage: length limits, control and bidi characters stripped', () => {
  assert.strictEqual(co.validateField('category', '  أدوات ').value, 'أدوات');
  assert.ok(co.validateField('category', '').error && co.validateField('category', 'x'.repeat(41)).error && co.validateField('category', 5).error);
  assert.strictEqual(co.validateField('description', 'a\u0000b\u202Ec').value, 'abc');
  assert.strictEqual(co.validateField('description', '').value, '', 'an empty description is a valid override (it blanks the text)');
  assert.ok(co.validateField('usage', 'x'.repeat(401)).error);
});
test('level / scope / cooldownMs / hidden: only the allowed values', () => {
  for (const l of co.LEVELS) assert.strictEqual(co.validateField('level', l).value, l);
  for (const l of ['admin', 'user', 'DEVELOPER', '', null, 1]) if (l !== null) assert.ok(co.validateField('level', l).error, String(l));
  for (const s of co.SCOPES) assert.strictEqual(co.validateField('scope', s).value, s);
  assert.ok(co.validateField('scope', 'groups').error);
  assert.strictEqual(co.validateField('cooldownMs', '3000').value, 3000);
  for (const c of [-1, 1.5, 3_600_001, 'abc', {}]) assert.ok(co.validateField('cooldownMs', c).error, String(c));
  assert.strictEqual(co.validateField('hidden', true).value, true);
  assert.ok(co.validateField('hidden', 'yes').error);
});
test('patch: unknown fields are rejected (not ignored), null resets, an empty patch is an error', () => {
  const bad = co.validatePatch({ level: 'elite', file: 'x.js', pluginId: 'y' });
  assert.strictEqual(bad.ok, false); assert.ok(bad.errors.file && bad.errors.pluginId);
  const ok = co.validatePatch({ level: 'elite', description: null });
  assert.deepStrictEqual([ok.ok, ok.set, ok.unset], [true, { level: 'elite' }, ['description']]);
  assert.strictEqual(co.validatePatch({}).ok, false);
  assert.strictEqual(co.validatePatch([]).ok, false);
  assert.strictEqual(co.validatePatch({ names: ['a'] }, { allowed: co.BULK_FIELDS }).ok, false, 'bulk edits cannot rename');
});

// ---------------------------------------------------------------- effective metadata
test('legacy flags map to levels/scopes the way permissions.canExecute reads them', () => {
  assert.strictEqual(co.deriveLevel({}), 'public');
  assert.strictEqual(co.deriveLevel({ elite: 'on' }), 'elite');
  assert.strictEqual(co.deriveLevel({ dev: 'on', elite: 'on' }), 'developer');
  assert.strictEqual(co.deriveLevel({ requiredLevel: 'owner' }), 'owner');
  assert.strictEqual(co.deriveLevel({ requiredLevel: 'user', elite: 'on' }), 'public', 'requiredLevel wins over elite, like canExecute');
  assert.strictEqual(co.deriveScope({ group: true }), 'group');
  assert.strictEqual(co.deriveScope({ prv: true }), 'private');
  assert.strictEqual(co.deriveScope({}), 'both');
});
test('an override changes only what it names; everything else stays as the file says', () => {
  const h = mk({ elite: 'on', group: true, cooldown: 2000 });
  const names = load(h, data({ 'ادوات/menu.js': { description: 'new text' } }));
  assert.deepStrictEqual(names, ['menu', 'قائمة']);
  assert.strictEqual(h.description, 'new text'); assert.strictEqual(h.usage, 'menu');
  assert.strictEqual(h.elite, 'on'); assert.strictEqual(h.group, true); assert.strictEqual(h.cooldown, 2000);
});
test('names: the first is the command, the rest are aliases; the handler is re-registered under them', () => {
  const h = mk();
  assert.deepStrictEqual(load(h, data({ 'ادوات/menu.js': { names: ['قايمة', 'menu'] } })), ['قايمة', 'menu']);
  assert.deepStrictEqual(h.command, ['قايمة', 'menu']);
});
test('category: a per-command category beats the category rename, which beats the folder', () => {
  const a = mk(), b = mk(), c = mk();
  load(a, data({}, { ادوات: 'أدواتي' })); assert.strictEqual(a.category, 'أدواتي');
  load(b, data({ 'ادوات/menu.js': { category: 'خاص' } }, { ادوات: 'أدواتي' })); assert.strictEqual(b.category, 'خاص');
  load(c, data()); assert.strictEqual(c.category, 'ادوات');
});
test('hidden, cooldown and blank description/usage overrides apply; base values return when the override goes away', () => {
  const h = mk({ cooldown: 1000 });
  load(h, data({ 'ادوات/menu.js': { hidden: true, cooldownMs: 0, description: '', usage: '' } }));
  assert.strictEqual(h.hidden, true); assert.strictEqual(h.cooldown, 0); assert.strictEqual(h.description, ''); assert.strictEqual(h.usage, '');
  load(h, data());
  assert.strictEqual(h.hidden, undefined); assert.strictEqual(h.cooldown, 1000); assert.strictEqual(h.description, 'shows the menu'); assert.strictEqual(h.usage, 'menu');
});
test('applying is idempotent and always starts from the file\'s own metadata (__base is private to the handler)', () => {
  const h = mk({ elite: 'on' });
  load(h, data({ 'ادوات/menu.js': { level: 'owner' } }));
  const once = JSON.stringify([h.requiredLevel, h.dev, h.elite, h.lock]);
  load(h, data({ 'ادوات/menu.js': { level: 'owner' } }));
  assert.strictEqual(JSON.stringify([h.requiredLevel, h.dev, h.elite, h.lock]), once);
  load(h, data());
  assert.strictEqual(h.elite, 'on'); assert.strictEqual(h.requiredLevel, undefined);
  assert.ok(!Object.keys(h).includes('__base') && h.__base.names[0] === 'menu');
});
test('PROTECTED commands keep their original names even if the file says otherwise (recovery can never be renamed away)', () => {
  const h = mk({ pluginId: 'المطورين/Owner.js', command: 'المطور' });
  const names = load(h, data({ 'المطورين/Owner.js': { names: ['dev'] } }));
  assert.deepStrictEqual(names, ['dev', 'المطور']);
  const z = mk({ pluginId: 'الزرف/boom.js', command: 'boom' });
  assert.deepStrictEqual(load(z, data({ 'الزرف/boom.js': { names: ['x', 'y'] } })), ['x', 'y', 'boom']);
  const plain = mk();
  assert.deepStrictEqual(load(plain, data({ 'ادوات/menu.js': { names: ['x'] } })), ['x'], 'an ordinary command may drop its old name');
});

// ---------------------------------------------------------------- levels & scope against the REAL permission code
const senders = { public: {}, elite: { isElite: true }, owner: { isOwner: true }, developer: { isHardcodedOwner: true } };
const allowed = (h, who) => permissions.canExecute(h, senders[who]).allowed;
const matrix = (h) => Object.fromEntries(Object.keys(senders).map((w) => [w, allowed(h, w)]));
const tests2 = [
  ['public', { public: true, elite: true, owner: true, developer: true }],
  ['elite', { public: false, elite: true, owner: true, developer: true }],
  ['owner', { public: false, elite: false, owner: true, developer: true }],
  ['developer', { public: false, elite: false, owner: false, developer: true }],
];
for (const [level, expected] of tests2) {
  if (!permissions) { console.log(`SKIP - level "${level}" behaves correctly in the real canExecute() :: handlers/permissions.js dependencies are not installed`); skipped++; continue; }
  test(`level "${level}": who can run it in the REAL canExecute() - whatever legacy flags the file had (elite / dev / lock / requiredLevel)`, () => {
    for (const legacy of [{}, { elite: 'on' }, { dev: 'on' }, { lock: 'on' }, { requiredLevel: 'developer', dev: 'on' }, { requiredLevel: 'owner' }, { elite: 'on', requiredLevel: 'user' }]) {
      const h = mk(legacy); load(h, data({ 'ادوات/menu.js': { level } }));
      assert.deepStrictEqual(matrix(h), expected, `${level} over ${JSON.stringify(legacy)} -> ${JSON.stringify(matrix(h))}`);
      assert.notStrictEqual(h.lock, 'on', 'an explicit level replaces the old lock flag');
    }
  });
}
if (permissions) test('without a level override the file\'s own restriction is untouched', () => {
  const h = mk({ elite: 'on' }); load(h, data({ 'ادوات/menu.js': { description: 'x' } }));
  assert.deepStrictEqual(matrix(h), { public: false, elite: true, owner: true, developer: true });
});
// the two scope gates in handlers/messages.js, applied to the flags an override produces
const gate = (h, isGroup) => !((h.group === true && !isGroup) || (h.prv === true && isGroup));
test('the scope gates in messages.js are exactly the ones the override flags feed', () => {
  const src = fs.readFileSync(path.join(ROOT, 'handlers', 'messages.js'), 'utf8');
  assert.ok(src.includes('handler.group === true && !isGroup') && src.includes('handler.prv === true && isGroup'));
});
test('scope: both = groups and private, group = groups only, private = private only (whatever the file said)', () => {
  for (const legacy of [{}, { group: true }, { prv: true }]) {
    for (const [scope, g, p] of [['both', true, true], ['group', true, false], ['private', false, true]]) {
      const h = mk(legacy); load(h, data({ 'ادوات/menu.js': { scope } }));
      assert.strictEqual(gate(h, true), g, `${scope} in a group`); assert.strictEqual(gate(h, false), p, `${scope} in private`);
    }
  }
});

// ---------------------------------------------------------------- editing + whole-state checks
const baseOf = (id, names, extra = {}) => ({ pluginId: id, base: co.snapshotBase({ category: 'c', ...extra }, names) });
test('mergeOverride drops values equal to the file, and removes the entry when nothing is left', () => {
  const b = co.snapshotBase(mk({ elite: 'on', group: true }), ['menu', 'قائمة']);
  let ov = co.mergeOverride(null, { set: { level: 'owner', scope: 'group', description: 'shows the menu' }, unset: [] }, b);
  assert.deepStrictEqual(ov, { level: 'owner' }, 'scope=group and the same description equal the file');
  ov = co.mergeOverride(ov, { set: {}, unset: ['level'] }, b);
  assert.strictEqual(ov, null);
  assert.strictEqual(co.mergeOverride(null, { set: { level: 'elite' }, unset: [] }, b), null, 'elite is what the file already says');
  assert.deepStrictEqual(co.mergeOverride(null, { set: { level: 'elite' }, unset: [] }, co.snapshotBase(mk({ lock: 'on' }), ['a'])), { level: 'elite' }, 'but not over a "lock" file');
});
test('checkState: a NEW duplicate name/alias (any case) is a problem; old duplicates in the files are not blamed on the edit', () => {
  const list = [baseOf('a.js', ['ping']), baseOf('b.js', ['pong', 'p']), baseOf('c.js', ['dup']), baseOf('d.js', ['dup'])];
  const before = data();
  assert.deepStrictEqual(co.checkState(list, before, before), []);
  assert.strictEqual(co.checkState(list, before, data({ 'a.js': { names: ['PONG'] } })).length, 1);
  assert.strictEqual(co.checkState(list, before, data({ 'a.js': { names: ['ping', 'p'] } })).length, 1);
  assert.deepStrictEqual(co.checkState(list, before, data({ 'a.js': { names: ['ping', 'fresh'] } })), []);
  assert.deepStrictEqual(co.checkState(list, before, data({ 'a.js': { description: 'x' } })), [], 'the pre-existing dup/dup is not reported');
});
test('checkState: a protected command that lost an original name is a problem', () => {
  const list = [baseOf('المطورين/Owner.js', ['المطور']), baseOf('x/y.js', ['y'])];
  assert.strictEqual(co.checkState(list, data(), data({ 'المطورين/Owner.js': { names: ['dev'] } })).length, 1);
  assert.deepStrictEqual(co.checkState(list, data(), data({ 'المطورين/Owner.js': { names: ['dev', 'المطور'] } })), []);
  assert.deepStrictEqual(co.checkState(list, data(), data({ 'x/y.js': { names: ['z'] } })), []);
});

// ---------------------------------------------------------------- catalog
test('buildCatalog: file values vs current values, modified/protected flags, folder, sorted', () => {
  const a = mk({ elite: 'on' }), b = mk({ pluginId: 'الزرف/boom.js', command: 'boom', category: 'الزرف' });
  const d = data({ 'ادوات/menu.js': { level: 'owner', names: ['m'] } }, { الزرف: 'Z' });
  load(a, d); load(b, d);
  const cat = co.buildCatalog([a, b], d);
  const ma = cat.find((c) => c.pluginId === 'ادوات/menu.js'), mb = cat.find((c) => c.pluginId === 'الزرف/boom.js');
  assert.deepStrictEqual([ma.base.level, ma.effective.level, ma.base.names[0], ma.effective.names[0], ma.modified, ma.protected, ma.folder], ['elite', 'owner', 'menu', 'm', true, false, 'ادوات']);
  assert.deepStrictEqual([mb.base.category, mb.effective.category, mb.modified, mb.protected], ['الزرف', 'Z', true, true]);
  assert.deepStrictEqual(cat.map((c) => c.pluginId), [...cat.map((c) => c.pluginId)].sort((x, y) => x.localeCompare(y)));
  assert.deepStrictEqual(co.findOrphans(data({ 'gone.js': { level: 'elite' }, 'ادوات/menu.js': { level: 'owner' } }), ['ادوات/menu.js']), ['gone.js']);
});

// ---------------------------------------------------------------- history / undo
test('history: every change is recorded with who/when; undo restores the previous state; entries are capped', () => {
  let cur = co.emptyOverrides();
  const step = (mut, action = 'update') => { const next = JSON.parse(JSON.stringify(cur)); mut(next); const e = co.commit(cur, next, { by: 'dev', action }); if (e) cur = next; return e; };
  const e1 = step((d) => { d.plugins['a.js'] = { level: 'elite' }; });
  const e2 = step((d) => { d.plugins['a.js'] = { level: 'owner', hidden: true }; d.categories.x = 'X'; });
  assert.ok(e1.id && e1.by === 'dev' && e1.at && cur.history.length === 2);
  assert.strictEqual(step((d) => { d.plugins['a.js'] = { level: 'owner', hidden: true }; }), null, 'no change -> no entry');
  const back = co.revertEntry(cur, e2.id);
  assert.deepStrictEqual(back.plugins['a.js'], { level: 'elite' }); assert.strictEqual(back.categories.x, undefined);
  assert.deepStrictEqual(co.revertEntry(cur, e1.id).plugins['a.js'], undefined);
  assert.strictEqual(co.revertEntry(cur, 'nope'), null);
  assert.deepStrictEqual(co.summarizeEntry(e2).fields.sort(), ['category-rename', 'hidden', 'level']);
  for (let i = 0; i < 130; i++) step((d) => { d.plugins['n.js'] = { cooldownMs: i + 1 }; });
  assert.strictEqual(cur.history.length, co.MAX_HISTORY);
});

// ---------------------------------------------------------------- normalizing / import
test('a hand-edited or corrupt file can never inject invalid values: bad entries are dropped, good ones kept', () => {
  const n = co.normalizeData({ plugins: { 'a.js': { level: 'god', names: ['ok'], cooldownMs: -5, evil: 1 }, '../x.js': { level: 'elite' }, 'b.js': 'str', 'c.js': { hidden: true } }, categories: { x: 'ok', y: 5, '': 'z' }, history: 'no' });
  assert.deepStrictEqual(n.plugins, { 'a.js': { names: ['ok'] }, 'c.js': { hidden: true } });
  assert.deepStrictEqual(n.categories, { x: 'ok' });
  assert.deepStrictEqual(co.normalizeData(null), co.emptyOverrides()); assert.deepStrictEqual(co.normalizeData('x'), co.emptyOverrides());
});
test('import: size and shape are checked, only plugins + categories are taken (never history/updatedBy)', () => {
  assert.strictEqual(co.parseImport('{oops').ok, false);
  assert.strictEqual(co.parseImport('[]').ok, false);
  assert.strictEqual(co.parseImport(JSON.stringify({ hello: 1 })).ok, false);
  assert.strictEqual(co.parseImport('x'.repeat(co.MAX_IMPORT_BYTES + 1)).ok, false);
  const r = co.parseImport(JSON.stringify({ plugins: { 'a.js': { level: 'elite' }, 'b.js': { level: 'bogus' } }, categories: { c: 'C' }, history: [{ id: 'h', changes: [] }], updatedBy: 'evil' }));
  assert.deepStrictEqual([r.ok, r.data.plugins, r.data.categories, r.data.history, r.data.updatedBy, r.dropped], [true, { 'a.js': { level: 'elite' } }, { c: 'C' }, [], null, 1]);
});

// ---------------------------------------------------------------- storage
test('storage: missing file = empty; write/read round trip; no temp file left; a corrupt file is ignored (and reported)', () => {
  const root = fs.mkdtempSync(path.join(scratch, 'store-'));
  assert.deepStrictEqual(co.readOverrides(root), { overrides: co.emptyOverrides(), error: null });
  const d = data({ 'a.js': { level: 'elite' } }, { c: 'C' });
  co.writeOverrides(root, d);
  assert.deepStrictEqual(co.readOverrides(root).overrides.plugins, { 'a.js': { level: 'elite' } });
  assert.deepStrictEqual(fs.readdirSync(path.join(root, 'database')), ['command-overrides.json']);
  fs.writeFileSync(co.overridesPath(root), '{corrupt');
  const r = co.readOverrides(root);
  assert.ok(r.error && Object.keys(r.overrides.plugins).length === 0);
});
test('storage: every change can be backed up; only the newest 20 backups are kept', () => {
  const root = fs.mkdtempSync(path.join(scratch, 'bk-'));
  assert.strictEqual(co.backupOverrides(root), null, 'nothing to back up yet');
  co.writeOverrides(root, data({ 'a.js': { level: 'elite' } }));
  for (let i = 0; i < 25; i++) co.backupOverrides(root);
  const files = fs.readdirSync(path.join(root, 'database', 'backups')).filter((f) => f.startsWith('command-overrides-'));
  assert.strictEqual(files.length, co.BACKUPS_KEPT);
});

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
fs.rmSync(scratch, { recursive: true, force: true });
if (failed) process.exit(1);
