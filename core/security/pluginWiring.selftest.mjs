/**
 * core/security/pluginWiring.selftest.mjs
 * Runs the REAL plugin files (ترحيب / استقبال / حماية / تحميل) the way the bot does, as two separate
 * processes that each represent one account (own ASTA_ACCOUNT_DATA_DIR), with stand-ins for the npm
 * packages a bare checkout lacks (core/security/stubs.mjs) and a fake WhatsApp socket.
 * Also loads the real plugin loader (handlers/plugins.js) and checks the commands register.
 * Run: node core/security/pluginWiring.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor < 20) { console.log('SKIP - module hooks need Node >= 20'); process.exit(0); }

const G = '120363000000000001@g.us';
const driver = `
import { register } from 'node:module';
register(${JSON.stringify(new URL(`file://${HERE}/stubs.mjs`).href)});
const root = ${JSON.stringify(ROOT)};
const load = (p) => import(root + '/plugins/' + p).then((m) => m.default);
const [tar7eb, form, security] = await Promise.all([load('النقابات/tar7eb.js'), load('النقابات/form.js'), load('حماية/security.js')]);
const steps = JSON.parse(process.env.STEPS);
const out = [];
for (const s of steps) {
  const sent = [];
  const sock = { user: { id: '201000000001:1@s.whatsapp.net' }, sendMessage: async (j, c) => { sent.push(c); }, groupMetadata: async () => ({ subject: 'G', participants: [] }),
    isElite: async () => s.elite === true };
  const msg = { key: { remoteJid: s.chat || '${G}', participant: '201111111111@s.whatsapp.net', fromMe: false, id: 'X' }, command: s.plugin === 'security' ? 'حماية' : s.plugin === 'form' ? 'استقبال' : 'ترحيب',
    isOwner: s.owner === true, isHardcodedOwner: false, message: { conversation: '.' + s.line }, sender: { pn: '201111111111@s.whatsapp.net' } };
  const mod = { tar7eb, form, security }[s.plugin];
  await mod.execute({ sock, msg, args: s.line.split(/\\s+/).slice(1) });
  out.push(sent.map((c) => c.text || ''));
}
console.log('@@RESULT@@' + JSON.stringify(out));
`;

function account(dir, steps) {
  fs.mkdirSync(dir, { recursive: true });
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', driver], {
    encoding: 'utf8', env: { ...process.env, ASTA_ACCOUNT_ID: path.basename(dir), ASTA_ACCOUNT_DATA_DIR: dir, STEPS: JSON.stringify(steps) },
  });
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  return JSON.parse(r.stdout.split('@@RESULT@@')[1]);
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asta-wire-'));
const read = (dir, f) => (fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) : null);

let passed = 0; let failed = 0;
const test = (name, fn) => { try { fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; } };

test('real loader registers تحميل (it was silently skipped before), ترحيب, استقبال and حماية', () => {
  const probe = `
    import { register } from 'node:module';
    register(${JSON.stringify(new URL(`file://${HERE}/stubs.mjs`).href)});
    const m = await import(${JSON.stringify(`file://${ROOT}/handlers/plugins.js`)});
    await m.loadPlugins('#00ff00'); const p = m.getPlugins();
    console.log('@@R@@' + JSON.stringify(['تحميل','ترحيب','استقبال','حماية','حمايه'].map((c) => [c, Boolean(p[c]), p[c]?.requiredLevel ?? null])));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', cwd: ROOT, env: { ...process.env, ASTA_ACCOUNT_DATA_DIR: tmp() } });
  const rows = JSON.parse(r.stdout.split('@@R@@')[1]);
  for (const [name, ok] of rows) assert.ok(ok, `${name} not registered`);
});

test('welcome/reception plugins: normal user refused, elite toggles + edits, owner edits the account default; nothing leaks to another account', () => {
  const a = tmp(); const b = tmp();
  const ra = account(a, [
    { plugin: 'tar7eb', line: 'ترحيب تفعيل' },                         // plain user
    { plugin: 'tar7eb', line: 'ترحيب تفعيل', elite: true },
    { plugin: 'form', line: 'استقبال تفعيل', elite: true },
    { plugin: 'tar7eb', line: 'ترحيب تعديل أهلا {user} في {group}', elite: true },
    { plugin: 'tar7eb', line: 'ترحيب تعديل عام نص عام {user}', elite: true },   // elite cannot edit account default
    { plugin: 'tar7eb', line: 'ترحيب تعديل عام نص عام {user}', owner: true },
    { plugin: 'form', line: 'استقبال ايقاف', elite: true },
    { plugin: 'tar7eb', line: 'ترحيب عرض', elite: true },
  ]);
  assert.ok(ra[0][0].includes('غير مصرح')); assert.ok(ra[1][0].includes('تم تفعيل الترحيب')); assert.ok(ra[2][0].includes('تم تفعيل الاستقبال'));
  assert.ok(ra[4][0].includes('للأونر')); assert.ok(ra[5][0].includes('تم تعديل')); assert.ok(ra[7][0].includes('مخصصة للجروب ده'));
  assert.deepStrictEqual(read(a, 'welcome.json'), { [G]: true }); assert.deepStrictEqual(read(a, 'welcomeGroups.json'), {});
  const msgs = read(a, 'welcome-messages.json');
  assert.strictEqual(msgs.welcome.groups[G], 'أهلا {user} في {group}'); assert.strictEqual(msgs.welcome.default, 'نص عام {user}');
  const rb = account(b, [{ plugin: 'tar7eb', line: 'ترحيب عرض', elite: true }]);
  assert.ok(rb[0][0].includes('❌ متوقف') && rb[0][0].includes('الأصلية'));
  assert.strictEqual(read(b, 'welcome-messages.json'), null);
});

test('protection plugin: user refused, elite views only, owner changes; settings stay in this account', () => {
  const a = tmp(); const b = tmp();
  const ra = account(a, [
    { plugin: 'security', line: 'حماية تفعيل', chat: '201111111111@s.whatsapp.net' },
    { plugin: 'security', line: 'حماية تفعيل', elite: true, chat: '201111111111@s.whatsapp.net' },
    { plugin: 'security', line: 'حماية عرض', elite: true, chat: '201111111111@s.whatsapp.net' },
    { plugin: 'security', line: 'حماية تفعيل', owner: true, chat: '201111111111@s.whatsapp.net' },
    { plugin: 'security', line: 'حماية جهات منع', owner: true, chat: '201111111111@s.whatsapp.net' },
    { plugin: 'security', line: 'حماية هنا روابط الكل', owner: true },
  ]);
  assert.ok(ra[0][0].includes('غير مصرح')); assert.ok(ra[1][0].includes('للأونر')); assert.ok(ra[2][0].includes('الحالة العامة'));
  assert.ok(ra[3][0].includes('تم تفعيل')); assert.ok(ra[5][0].includes('للجروب ده'));
  const cfg = read(a, 'security.json'); assert.strictEqual(cfg.enabled, true); assert.strictEqual(cfg.contacts.mode, 'block'); assert.strictEqual(cfg.groups[G].links.mode, 'all');
  account(b, [{ plugin: 'security', line: 'حماية عرض', elite: true, chat: '201111111111@s.whatsapp.net' }]);
  assert.strictEqual(read(b, 'security.json'), null, 'the other account has no settings file at all');
});

console.log(`\nplugin wiring self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
