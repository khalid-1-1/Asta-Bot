/**
 * core/welcome/welcome.selftest.mjs
 * Welcome (الترحيب) and reception (الاستقبال): independent switches and texts, variables,
 * per-group texts with an account default, restart persistence, duplicate events, several
 * members at once, failed sends, rank checks and account isolation. Scratch dirs only.
 * Run: node core/welcome/welcome.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createWelcomeStore, renderTemplate, validateTemplate } from './welcomeStore.js';
import { createWelcomeService } from './welcomeService.js';
import { runWelcomeCommand, tailAfterWords } from './welcomeCommand.js';
import { DEFAULT_WELCOME_TEMPLATE, DEFAULT_RECEPTION_TEMPLATE } from './defaultTemplates.js';

let passed = 0; let failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asta-wel-'));
const G1 = '120363000000000001@g.us';
const G2 = '120363000000000002@g.us';
const U1 = '201111111111@s.whatsapp.net';
const U2 = '201222222222@s.whatsapp.net';

function service(dir = scratch(), over = {}) {
  let t = 0;
  return { dir, svc: createWelcomeService({ dataDir: dir, sleep: async () => {}, now: () => t, log: { warn() {} }, ...over }), advance: (ms) => { t += ms; } };
}
function sockOf({ failFirst = 0, subject = 'نادي الأنمي', size = 42 } = {}) {
  const sent = []; let fails = failFirst;
  return {
    sent,
    groupMetadata: async () => ({ subject, participants: Array.from({ length: size }, (_, i) => ({ id: `${i}@s.whatsapp.net` })) }),
    sendMessage: async (jid, content) => { if (fails > 0) { fails--; throw new Error('send failed'); } sent.push({ jid, content }); },
  };
}
const join = (id, ...participants) => ({ id, action: 'add', participants });
const run = (kind, line, level, store, extra = {}) => {
  const [command, ...args] = line.split(/\s+/);
  return runWelcomeCommand({ kind, args, rawText: `.${line}`, command, level, groupJid: G1, store, ...extra });
};

// ---------------------------------------------------------------- templates
test('defaults are the exact texts main.js used to send (only the mention became {user})', () => {
  assert.ok(DEFAULT_WELCOME_TEMPLATE.includes('نـوࢪتـنـا') && DEFAULT_WELCOME_TEMPLATE.includes('{user}'));
  assert.ok(DEFAULT_RECEPTION_TEMPLATE.includes('عبي الإستمارة') && DEFAULT_RECEPTION_TEMPLATE.includes('{user}'));
  const original = fs.readFileSync(new URL('../../main.js', import.meta.url), 'utf8');
  assert.ok(!original.includes('نـوࢪتـنـا'), 'text now lives only in defaultTemplates.js');
});
test('templates: variables validated, unknown rejected, length/control chars handled, single-pass rendering', () => {
  assert.strictEqual(validateTemplate('أهلا {user} في {group} ({count}) {name}').ok, true);
  const bad = validateTemplate('hi {username} {phone}'); assert.strictEqual(bad.ok, false); assert.ok(bad.error.includes('{username}'));
  assert.strictEqual(validateTemplate('   ').ok, false);
  assert.strictEqual(validateTemplate('x'.repeat(1001)).ok, false);
  assert.strictEqual(validateTemplate('a\u202Eb\u0000c').text, 'abc');
  assert.strictEqual(renderTemplate('{group}!', { group: '{user}' }), '{user}!', 'a value containing {user} is not expanded again');
  assert.strictEqual(renderTemplate('{user} {name} {group} {count}', { user: '@1', name: 'n', group: 'g', count: 7 }), '@1 n g 7');
});

// ---------------------------------------------------------- flags / independence
test('welcome and reception switch independently and keep the legacy file format', () => {
  const dir = scratch(); const s = createWelcomeStore(dir);
  assert.strictEqual(s.setEnabled('welcome', G1), true); // toggle on
  assert.strictEqual(s.isEnabled('welcome', G1), true); assert.strictEqual(s.isEnabled('reception', G1), false);
  s.setEnabled('reception', G1, true); s.setEnabled('welcome', G1, false);
  assert.strictEqual(s.isEnabled('welcome', G1), false); assert.strictEqual(s.isEnabled('reception', G1), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'welcomeGroups.json'), 'utf8')), { [G1]: true });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'welcome.json'), 'utf8')), {});
});
test('existing welcome.json / welcomeGroups.json data keeps working and is not rewritten by reads', () => {
  const dir = scratch(); fs.writeFileSync(path.join(dir, 'welcome.json'), JSON.stringify({ [G1]: true, [G2]: true }));
  const before = fs.readFileSync(path.join(dir, 'welcome.json'), 'utf8');
  const s = createWelcomeStore(dir);
  assert.ok(s.isEnabled('welcome', G1) && s.isEnabled('welcome', G2) && !s.isEnabled('reception', G1));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'welcome.json'), 'utf8'), before);
  assert.ok(!fs.existsSync(path.join(dir, 'welcome-messages.json')));
});
test('text resolution: group > account default > built-in; reset restores; the two kinds do not mix', () => {
  const s = createWelcomeStore(scratch());
  assert.strictEqual(s.resolve('welcome', G1).source, 'builtin');
  s.setText('welcome', null, 'default {user}'); assert.deepStrictEqual([s.resolve('welcome', G1).text, s.resolve('welcome', G1).source], ['default {user}', 'account']);
  s.setText('welcome', G1, 'only g1 {user}'); assert.strictEqual(s.resolve('welcome', G1).source, 'group'); assert.strictEqual(s.resolve('welcome', G2).text, 'default {user}');
  assert.strictEqual(s.resolve('reception', G1).source, 'builtin', 'reception text untouched');
  s.resetText('welcome', G1); assert.strictEqual(s.resolve('welcome', G1).source, 'account');
  s.resetText('welcome', null); assert.strictEqual(s.resolve('welcome', G1).text, s.builtIn('welcome'));
});
test('settings survive a restart (new store/service instance on the same dir)', () => {
  const dir = scratch(); const a = createWelcomeStore(dir);
  a.setEnabled('welcome', G1, true); a.setText('welcome', G1, 'مرحبا {user}');
  const b = createWelcomeStore(dir);
  assert.ok(b.isEnabled('welcome', G1)); assert.strictEqual(b.resolve('welcome', G1).text, 'مرحبا {user}');
});
test('corrupt flag file is quarantined (not deleted) instead of crashing the join handler', async () => {
  const dir = scratch(); fs.writeFileSync(path.join(dir, 'welcome.json'), '{oops');
  const { svc } = service(dir); const sock = sockOf();
  const r = await svc.handleParticipantsUpdate(sock, join(G1, U1));
  assert.strictEqual(r.skipped, 'disabled');
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('welcome.json.corrupt.')));
});

// ---------------------------------------------------------------- service
test('join: welcome only / reception only / both, each independent, reception first', async () => {
  for (const [w, r, expect] of [[true, false, ['welcome']], [false, true, ['reception']], [true, true, ['reception', 'welcome']], [false, false, []]]) {
    const { svc } = service(); const sock = sockOf();
    svc.store.setEnabled('welcome', G1, w); svc.store.setEnabled('reception', G1, r);
    await svc.handleParticipantsUpdate(sock, join(G1, U1));
    const kinds = sock.sent.map((s) => (s.content.text.includes('عبي الإستمارة') ? 'reception' : 'welcome'));
    assert.deepStrictEqual(kinds, expect, `w=${w} r=${r}`);
  }
});
test('join: variables are filled ({user} mention, {group}, {count}); mention list carries the jid', async () => {
  const { svc } = service(); const sock = sockOf({ subject: 'مجتمع أسبادا', size: 120 });
  svc.store.setEnabled('welcome', G1, true); svc.store.setText('welcome', G1, 'أهلاً {user} في {group} — إحنا {count}');
  await svc.handleParticipantsUpdate(sock, join(G1, U1));
  assert.strictEqual(sock.sent[0].content.text, 'أهلاً @201111111111 في مجتمع أسبادا — إحنا 120');
  assert.deepStrictEqual(sock.sent[0].content.mentions, [U1]);
});
test('join: group name / member count are only looked up when the text uses them; lookup failure falls back', async () => {
  const { svc } = service(); let lookups = 0; const sock = sockOf();
  sock.groupMetadata = async () => { lookups++; throw new Error('nope'); };
  svc.store.setEnabled('welcome', G1, true); svc.store.setText('welcome', G1, 'hi {user}');
  await svc.handleParticipantsUpdate(sock, join(G1, U1)); assert.strictEqual(lookups, 0);
  svc.store.setText('welcome', G1, '{group}|{count}');
  await svc.handleParticipantsUpdate(sock, join(G1, U2));
  assert.strictEqual(lookups, 1); assert.strictEqual(sock.sent[1].content.text, 'الجروب|—');
});
test('join: several members in one event are each greeted once; objects with ids work too', async () => {
  const { svc } = service(); const sock = sockOf(); svc.store.setEnabled('welcome', G1, true);
  const r = await svc.handleParticipantsUpdate(sock, join(G1, U1, { id: U2, phoneNumber: '201222222222@s.whatsapp.net' }, U1));
  assert.strictEqual(r.sent.welcome, 2); assert.deepStrictEqual(sock.sent.map((s) => s.content.mentions[0]), [U1, U2]);
});
test('join: the same event delivered twice -> no duplicate messages; the member can be welcomed again later', async () => {
  const { svc, advance } = service(); const sock = sockOf(); svc.store.setEnabled('welcome', G1, true);
  await svc.handleParticipantsUpdate(sock, join(G1, U1));
  const again = await svc.handleParticipantsUpdate(sock, join(G1, U1));
  assert.strictEqual(again.skipped, 'duplicate'); assert.strictEqual(sock.sent.length, 1);
  await svc.handleParticipantsUpdate(sock, join(G1, U1, U2)); assert.strictEqual(sock.sent.length, 2, 'only the new member');
  advance(60_000); await svc.handleParticipantsUpdate(sock, join(G1, U1)); assert.strictEqual(sock.sent.length, 3);
});
test('join: non-add actions and other groups are ignored', async () => {
  const { svc } = service(); const sock = sockOf(); svc.store.setEnabled('welcome', G1, true);
  assert.strictEqual((await svc.handleParticipantsUpdate(sock, { id: G1, action: 'remove', participants: [U1] })).skipped, 'not_a_join');
  assert.strictEqual((await svc.handleParticipantsUpdate(sock, join(G2, U1))).skipped, 'disabled');
  assert.strictEqual(sock.sent.length, 0);
});
test('join: a failed send is retried only for 429, never blocks the others, and is reported', async () => {
  const { svc } = service(); const sock = sockOf({ failFirst: 1 }); svc.store.setEnabled('welcome', G1, true); svc.store.setEnabled('reception', G1, true);
  const r = await svc.handleParticipantsUpdate(sock, join(G1, U1, U2));
  assert.strictEqual(r.failed, 1); assert.strictEqual(r.sent.reception + r.sent.welcome, 3, 'the other messages were still sent');
  const s429 = sockOf(); let first = true; const orig = s429.sendMessage;
  s429.sendMessage = async (...a) => { if (first) { first = false; const e = new Error('rate'); e.data = 429; throw e; } return orig(...a); };
  const { svc: svc2 } = service(); svc2.store.setEnabled('welcome', G1, true);
  assert.strictEqual((await svc2.handleParticipantsUpdate(s429, join(G1, U1))).sent.welcome, 1);
});
test('join: a mass-add is capped per event', async () => {
  const { svc } = service(scratch(), { maxPerEvent: 5 }); const sock = sockOf(); svc.store.setEnabled('welcome', G1, true);
  const many = Array.from({ length: 40 }, (_, i) => `2019${String(i).padStart(7, '0')}@s.whatsapp.net`);
  const r = await svc.handleParticipantsUpdate(sock, join(G1, ...many)); assert.strictEqual(r.sent.welcome, 5);
});

// ---------------------------------------------------------------- commands
test('commands: toggle (legacy), on/off, independent per kind, replies in Arabic', () => {
  const s = createWelcomeStore(scratch());
  assert.ok(run('welcome', 'ترحيب', 1, s).text.includes('تم تفعيل الترحيب')); assert.ok(s.isEnabled('welcome', G1));
  assert.ok(run('welcome', 'ترحيب ايقاف', 1, s).text.includes('تم إيقاف الترحيب'));
  assert.ok(run('reception', 'استقبال تفعيل', 1, s).text.includes('تم تفعيل الاستقبال'));
  assert.ok(!s.isEnabled('welcome', G1) && s.isEnabled('reception', G1));
  assert.ok(run('reception', 'استقبال إيقاف', 1, s).ok && !s.isEnabled('reception', G1));
});
test('commands: edit keeps line breaks; variables validated; group vs account scope; restore', () => {
  const s = createWelcomeStore(scratch());
  const r = runWelcomeCommand({ kind: 'welcome', args: 'تعديل أهلا {user}'.split(' '), rawText: '.ترحيب تعديل أهلا {user}\nسطر ثاني   بمسافات', command: 'ترحيب', level: 1, groupJid: G1, store: s });
  assert.ok(r.ok); assert.strictEqual(s.resolve('welcome', G1).text, 'أهلا {user}\nسطر ثاني   بمسافات');
  assert.strictEqual(run('welcome', 'ترحيب تعديل hello {phone}', 1, s).ok, false);
  assert.strictEqual(run('welcome', 'ترحيب تعديل', 1, s).ok, false, 'empty text refused');
  assert.strictEqual(run('welcome', 'ترحيب تعديل عام نص للكل {group}', 1, s).ok, false, 'account default needs owner');
  assert.ok(run('welcome', 'ترحيب تعديل عام نص للكل {group}', 2, s).ok);
  assert.strictEqual(s.resolve('welcome', G2).text, 'نص للكل {group}'); assert.strictEqual(s.resolve('welcome', G1).source, 'group');
  assert.ok(run('welcome', 'ترحيب افتراضي', 1, s).ok); assert.strictEqual(s.resolve('welcome', G1).source, 'account');
  assert.strictEqual(run('welcome', 'ترحيب افتراضي عام', 1, s).ok, false);
  assert.ok(run('welcome', 'ترحيب افتراضي عام', 2, s).ok); assert.strictEqual(s.resolve('welcome', G1).source, 'builtin');
});
test('commands: reception edits do not change the welcome text and vice versa', () => {
  const s = createWelcomeStore(scratch());
  run('reception', 'استقبال تعديل نموذج {user}', 1, s);
  assert.strictEqual(s.resolve('reception', G1).text, 'نموذج {user}'); assert.strictEqual(s.resolve('welcome', G1).source, 'builtin');
});
test('commands: view / test preview / help', () => {
  const s = createWelcomeStore(scratch()); s.setText('welcome', G1, 'مرحبا {user} في {group}');
  const show = run('welcome', 'ترحيب عرض', 1, s); assert.ok(show.text.includes('مخصصة للجروب ده') && show.text.includes('❌ متوقف'));
  const t = run('welcome', 'ترحيب تجربة', 1, s, { context: { senderJid: U1, groupName: 'G', memberCount: 3 } });
  assert.strictEqual(t.text, 'مرحبا @201111111111 في G'); assert.deepStrictEqual(t.mentions, [U1]);
  const help = run('reception', 'استقبال مساعدة', 1, s); for (const v of ['{user}', '{name}', '{group}', '{count}']) assert.ok(help.text.includes(v));
});
test('commands: normal users are refused every subcommand; private chat refused for group-only ones', () => {
  const s = createWelcomeStore(scratch());
  for (const line of ['ترحيب', 'ترحيب تفعيل', 'ترحيب تعديل x', 'ترحيب افتراضي', 'ترحيب عرض']) assert.strictEqual(run('welcome', line, 0, s).ok, false, line);
  assert.ok(!s.isEnabled('welcome', G1));
  assert.strictEqual(runWelcomeCommand({ kind: 'welcome', args: ['تفعيل'], rawText: '', command: 'ترحيب', level: 1, groupJid: null, store: s }).ok, false);
});
test('tailAfterWords is exact', () => {
  assert.strictEqual(tailAfterWords('.ترحيب تعديل  a  b\nc', 'ترحيب', ['تعديل']), 'a  b\nc');
  assert.strictEqual(tailAfterWords('!ترحيب تعديل عام x', 'ترحيب', ['تعديل', 'عام']), 'x');
  assert.strictEqual(tailAfterWords('nothing', 'ترحيب', ['تعديل']), '');
});

// ---------------------------------------------------------------- isolation
test('isolation: two accounts have separate flags and texts; a command cannot name another account/group dir', () => {
  const dirA = scratch(); const a = createWelcomeStore(dirA); const b = createWelcomeStore(scratch());
  run('welcome', 'ترحيب تفعيل', 1, a); run('welcome', 'ترحيب تعديل عام نص A', 2, a); run('welcome', 'ترحيب تعديل ../../other/acc نص', 1, a);
  assert.ok(!b.isEnabled('welcome', G1)); assert.strictEqual(b.resolve('welcome', G1).source, 'builtin');
  assert.deepStrictEqual(fs.readdirSync(dirA).filter((f) => !f.endsWith('.lock')).sort(), ['welcome-messages.json', 'welcome.json'], 'the typed path is just text, never a location');
});
test('isolation: group texts of one group never reach another group; join events use only their own data', async () => {
  const { svc } = service(); const sock = sockOf();
  svc.store.setEnabled('welcome', G1, true); svc.store.setEnabled('welcome', G2, true);
  svc.store.setText('welcome', G1, 'G1 {user}');
  await svc.handleParticipantsUpdate(sock, join(G2, U1));
  assert.ok(!sock.sent[0].content.text.startsWith('G1'));
});

for (const [name, fn] of queue) {
  try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
console.log(`\nwelcome self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
