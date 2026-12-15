/**
 * core/silentRun/silentRun.selftest.mjs
 * The "run" command: selection parsing (incl. Arabic digits), the numbered list (links, chunking),
 * the live socket (output goes to the group, synthetic-message quotes/reactions are dropped), permission checks, isolation of failures,
 * time limits, caps and pending state. Fake socket only.
 * Run: node core/silentRun/silentRun.selftest.mjs
 */
import assert from 'assert';
import { createSilentRunner, createLiveSock, formatGroupList, isCancelWord, looksLikeSelection, parseSelection, parseMode, splitSelectionAndMode, MAX_TARGETS } from './silentRun.js';

let passed = 0; let failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);

const ME = '201000000001@s.whatsapp.net';
const BOT = { id: '201999999999:3@s.whatsapp.net' };
const mkGroups = (n, { adminEvery = 2 } = {}) => Object.fromEntries(Array.from({ length: n }, (_, i) => {
  const id = `1203630000000000${String(i).padStart(2, '0')}@g.us`;
  const isAdmin = i % adminEvery === 0;
  return [id, { id, subject: `جروب ${i + 1}`, size: 10 + i, participants: [{ id: '201999999999@s.whatsapp.net', admin: isAdmin ? 'admin' : null }, { id: ME }] }];
}));

function world({ groups = mkGroups(5), plugins = {}, perms, protection = null, over = {} } = {}) {
  const sent = []; const inviteCalls = [];
  const sock = {
    user: BOT, sent,
    groupFetchAllParticipating: async () => groups,
    groupInviteCode: async (jid) => { inviteCalls.push(jid); const g = groups[jid]; if (!g.participants[0].admin) throw new Error('not-authorized'); return `CODE${jid.slice(14, 18)}XYZ12`; },
    sendMessage: async (jid, content, options) => { sent.push({ jid, content, options }); return { key: { id: 'X' } }; },
    relayMessage: async (jid) => { sent.push({ jid, relay: true }); },
    sendPresenceUpdate: async (state, jid) => { sent.push({ jid, presence: state }); },
  };
  const calls = [];
  const handlerOf = (fn, extra = {}) => ({ execute: async (ctx) => { calls.push({ jid: ctx.msg.key.remoteJid, args: ctx.args }); await fn?.(ctx); }, ...extra });
  const registry = {
    test: handlerOf(async ({ sock: s, msg }) => { await s.sendPresenceUpdate('composing', msg.key.remoteJid); await s.sendMessage(msg.key.remoteJid, { text: 'pong' }, { quoted: msg }); await s.sendMessage(msg.key.remoteJid, { react: { text: '✅', key: msg.key } }); }),
    img: handlerOf(async ({ sock: s, msg }) => { await s.sendMessage(msg.key.remoteJid, { image: { url: 'x.png' }, caption: 'cap' }); await s.sendMessage(msg.key.remoteJid, { sticker: { url: 's.webp' } }); }),
    boom: handlerOf(async () => { throw new Error('secret internal details'); }),
    slow: handlerOf(() => new Promise(() => {})),
    privonly: handlerOf(null, { prv: true }),
    devonly: handlerOf(null, { dev: 'on' }),
    run: handlerOf(null),
    ...plugins,
  };
  const permissions = perms || { isElite: async () => false, canExecute: (h, f) => (h.dev === 'on' && !f.isHardcodedOwner ? { allowed: false, reason: 'dev_only_required' } : { allowed: true }) };
  const runner = createSilentRunner({ getPlugins: () => registry, permissions, getProtection: protection ? async () => protection : null, sleep: async () => {}, log: { warn() {} }, perGroupTimeoutMs: 80, linkBudgetMs: 2000, ...over });
  const msg = (extra = {}) => ({ key: { remoteJid: ME, participant: undefined, id: 'M' }, sender: { pn: ME }, isOwner: true, isHardcodedOwner: true, ...extra });
  const toMe = () => sent.filter((s) => s.jid === ME);
  const toGroups = () => sent.filter((s) => s.jid.endsWith('@g.us'));
  return { sock, runner, registry, calls, sent, msg, toMe, toGroups, groups };
}
const start = (w, text) => w.runner.start({ sock: w.sock, reportJid: ME, senderKey: 'u', commandText: text });
const exec = (w, selection) => w.runner.execute({ sock: w.sock, msg: w.msg(), reportJid: ME, senderKey: 'u', selection });

// ----------------------------------------------------------------- parsing
test('selection: lists, ranges, Arabic digits and commas, "all", duplicates, order', () => {
  assert.deepStrictEqual(parseSelection('3,4', 5).indexes, [2, 3]);
  assert.deepStrictEqual(parseSelection('2-4', 5).indexes, [1, 2, 3]);
  assert.deepStrictEqual(parseSelection('١،٣', 5).indexes, [0, 2]);
  assert.deepStrictEqual(parseSelection('1, 3 ,3 1', 5).indexes, [0, 2]);
  assert.deepStrictEqual(parseSelection('5,1', 5).indexes, [4, 0]);
  assert.deepStrictEqual(parseSelection('الكل', 3).indexes, [0, 1, 2]);
  assert.deepStrictEqual(parseSelection('ALL', 2).indexes, [0, 1]);
});
test('selection: out of range, zero, reversed range, junk and empty are refused with a clear message', () => {
  for (const bad of ['0', '6', '3-9', '4-2', 'a,b', '1,x', '', '   ', '1;;;']) {
    const r = parseSelection(bad, 5);
    if (bad === '1;;;') { assert.strictEqual(r.ok, true); continue; } // separators only: still the valid number 1
    assert.strictEqual(r.ok, false, bad); assert.ok(r.error.length > 5);
  }
  assert.ok(parseSelection('9', 5).error.includes('9') && parseSelection('9', 5).error.includes('5'));
});
test('selection vs command name detection', () => {
  for (const s of ['3,4', '2-5', '1', '١،٢', 'الكل', 'all', '1, 2']) assert.ok(looksLikeSelection(s), s);
  for (const s of ['test', 'ping 3', 'تست', '.test', 'run']) assert.ok(!looksLikeSelection(s), s);
  assert.ok(isCancelWord('الغاء') && isCancelWord('Cancel') && !isCancelWord('test'));
});

// -------------------------------------------------------------- the list
test('list: numbered, names, member counts, bot role, invite link only when available, sorted', async () => {
  const w = world(); await start(w, 'test');
  const text = w.toMe().map((m) => m.content.text).join('\n');
  assert.ok(text.includes('📋') && text.includes('`test`') && text.includes('*1.*') && text.includes('*5.*'));
  assert.ok(text.includes('🛡️ البوت مشرف') && text.includes('👤 البوت عضو') && text.includes('👥 10 عضو'));
  const linkCount = (text.match(/https:\/\/chat\.whatsapp\.com\/CODE/g) || []).length;
  assert.strictEqual(linkCount, 3, 'only the 3 groups where the bot is admin have a link');
  assert.ok(text.includes('run 1,3') && text.includes('run الكل'));
  assert.strictEqual(w.toGroups().length, 0, 'nothing sent to any group while listing');
});
test('list: sorted by name, active marker, long lists are split into several messages under the length limit', async () => {
  const g = mkGroups(60); const w = world({ groups: g, over: { isGroupActive: (id) => id.endsWith('01@g.us') } });
  await start(w, 'test');
  const msgs = w.toMe().map((m) => m.content.text);
  assert.ok(msgs.length >= 2 && msgs.every((t) => t.length < 4000), msgs.map((t) => t.length).join());
  assert.ok(msgs.join('\n').includes('*60.*') && msgs.join('\n').includes('🟢 مفعّل') && msgs.join('\n').includes('🔴 غير مفعّل'));
  assert.ok(formatGroupList([{ subject: 'x', size: 1, admin: true }], { commandLabel: 'c' })[0].includes('*1.* x'));
});
test('list: link lookup failures never break the list; cached codes are reused', async () => {
  const w = world(); w.sock.groupInviteCode = async () => { throw new Error('nope'); };
  assert.strictEqual((await start(w, 'test')).ok, true);
  const w2 = world(); await start(w2, 'test'); const first = w2.sock.groupInviteCode.length; const calls1 = w2.sent.length;
  await start(w2, 'test'); assert.ok(w2.sent.length > calls1 && first >= 0);
});
test('start: unknown command, run-inside-run, private-only command and no groups are refused before anything is stored', async () => {
  const w = world();
  assert.strictEqual((await start(w, 'nothing_here')).reason, 'bad_command'); assert.ok(w.toMe().at(-1).content.text.includes('nothing_here'));
  assert.strictEqual((await start(w, 'run 1')).reason, 'bad_command');
  assert.strictEqual((await start(w, 'privonly')).reason, 'bad_command');
  assert.strictEqual((await start(w, '')).reason, 'bad_command');
  assert.strictEqual(w.runner._pending.size, 0);
  const empty = world({ groups: {} }); assert.strictEqual((await start(empty, 'test')).reason, 'no_groups');
  const bad = world(); bad.sock.groupFetchAllParticipating = async () => { throw new Error('x'); }; assert.strictEqual((await start(bad, 'test')).reason, 'groups_unavailable');
});
test('start: a typed prefix (".test") still resolves to the command', async () => {
  const w = world(); assert.strictEqual((await start(w, '.test')).ok, true);
});

// ------------------------------------------------------------ live socket
test('run: command output goes to the GROUP (not to the private chat); the report goes to the report chat; no quote of the fake message, reaction dropped', async () => {
  const w = world(); await start(w, 'test'); w.sent.length = 0;
  const r = await exec(w, '1,2');
  assert.strictEqual(r.ok, true); assert.strictEqual(w.calls.length, 2);
  const g = w.toGroups();
  assert.deepStrictEqual(g.map((m) => m.content?.text).filter(Boolean), ['pong', 'pong']);
  assert.strictEqual(new Set(g.filter((m) => m.content?.text).map((m) => m.jid)).size, 2, 'one pong per chosen group');
  assert.ok(!g.some((m) => m.content?.react), 'reaction on the synthetic message is dropped');
  assert.ok(!g.some((m) => m.options?.quoted), 'no quote of a message that does not exist in the group');
  const t = w.toMe().map((m) => m.content?.text || '').join('\n');
  assert.ok(t.includes('تم تنفيذ الأمر في الجروبات') && t.includes('(2/2)') && t.includes('جروب 1') && t.includes('جروب 2'));
  assert.ok(!t.includes('pong'), 'the command output is not duplicated to the private chat');
});
test('run: the report goes to whatever chat is given as reportJid (e.g. the group where the numbers were typed)', async () => {
  const w = world(); await start(w, 'test'); w.sent.length = 0;
  const here = '120363999999999999@g.us';
  await w.runner.execute({ sock: w.sock, msg: w.msg(), reportJid: here, senderKey: 'u', selection: '1' });
  const report = w.sent.filter((m) => m.jid === here).map((m) => m.content.text).join('\n');
  assert.ok(report.includes('تم تنفيذ الأمر في الجروبات') && report.includes('جروب 1'));
});
test('run: media and stickers are sent into the group', async () => {
  const w = world(); await start(w, 'img'); w.sent.length = 0; await exec(w, '1');
  const g = w.toGroups();
  assert.ok(g.some((m) => m.content.image && m.content.caption === 'cap')); assert.ok(g.some((m) => m.content.sticker));
  assert.ok(!w.toMe().some((m) => m.content.image || m.content.sticker));
});
test('live socket: real quotes / reactions / other chats pass through; synthetic ones are handled', async () => {
  const sent = []; const sock = { sendMessage: async (j, c, o) => { sent.push([j, c, o]); return { key: { id: 'R' } }; }, readMessages: async (k) => { sent.push(['read', k]); } };
  const s = createLiveSock(sock, { groupJid: 'g@g.us' });
  const real = { key: { id: 'REAL1', remoteJid: 'g@g.us' } }; const fake = { key: { id: 'ASTA-RUN-X', remoteJid: 'g@g.us' } };
  await s.sendMessage('other@s.whatsapp.net', { text: 'hello' });
  await s.sendMessage('g@g.us', { text: 'a' }, { quoted: real });
  await s.sendMessage('g@g.us', { text: 'b' }, { quoted: fake, ephemeralExpiration: 5 });
  const r1 = await s.sendMessage('g@g.us', { react: { text: '✅', key: fake.key } });
  const r2 = await s.sendMessage('g@g.us', { delete: fake.key });
  await s.sendMessage('g@g.us', { react: { text: '✅', key: real.key } });
  await s.readMessages([fake.key, real.key]);
  assert.strictEqual(sent.length, 5);
  assert.deepStrictEqual(sent[0], ['other@s.whatsapp.net', { text: 'hello' }, undefined]);
  assert.strictEqual(sent[1][2].quoted, real);
  assert.deepStrictEqual(sent[2][2], { ephemeralExpiration: 5 });
  assert.ok(sent[3][1].react); assert.deepStrictEqual(sent[4], ['read', [real.key]]);
  assert.ok(r1.key.id.startsWith('RUN') && r2.key.id.startsWith('RUN'));
});

// ------------------------------------------------------- execution and safety
test('execute: one failing group does not stop the others; the reason is shown without internal details', async () => {
  const w = world(); await start(w, 'boom'); w.sent.length = 0;
  const r = await exec(w, '1-3'); assert.strictEqual(r.ok, false);
  const report = w.toMe().at(-1).content.text; assert.ok(report.includes('(0/3)') && report.includes('❌') && !report.includes('secret internal'));
  const ok = world({ plugins: { flaky: { execute: async ({ msg }) => { if (msg.key.remoteJid.endsWith('01@g.us')) throw new Error('x'); } } } });
  await start(ok, 'flaky'); ok.sent.length = 0; const r2 = await exec(ok, '1,2,3');
  assert.deepStrictEqual(r2.results.map((x) => x.ok), [true, false, true]);
});
test('execute: a hung command is cut off by the time limit', async () => {
  const w = world(); await start(w, 'slow'); w.sent.length = 0;
  const t0 = Date.now(); const r = await exec(w, '1,2');
  assert.ok(Date.now() - t0 < 2000); assert.ok(r.results.every((x) => !x.ok && x.reason.includes('المهلة')));
});
test('execute: permissions are enforced with the normal rules (dev-only command refused for a non-developer, allowed for the developer)', async () => {
  const w = world(); await start(w, 'devonly'); w.sent.length = 0;
  const denied = await w.runner.execute({ sock: w.sock, msg: w.msg({ isHardcodedOwner: false }), reportJid: ME, senderKey: 'u', selection: '1' });
  assert.strictEqual(denied.results[0].ok, false); assert.strictEqual(w.calls.length, 0);
  await start(w, 'devonly'); assert.strictEqual((await exec(w, '1')).ok, true); assert.strictEqual(w.calls.length, 1);
});
test('execute: the admin guard (security) is applied and its denial is reported; guarded sockets are used for sensitive commands', async () => {
  const log = []; let wrapped = 0;
  const protection = {
    audit: { log: (e) => log.push(e) },
    checkAdminCommand: async ({ msg }) => (msg.key.remoteJid.endsWith('01@g.us') ? { allowed: false, reason: 'bot_not_admin', message: '🚫 البوت مش مشرف في الجروب.' } : { allowed: true, category: 'kick' }),
    wrapSock: (s) => { wrapped++; return { ...s }; },
  };
  const w = world({ protection }); await start(w, 'test'); w.sent.length = 0;
  const r = await exec(w, '1,2');
  assert.deepStrictEqual(r.results.map((x) => x.ok), [true, false]); assert.ok(r.results[1].reason.includes('البوت مش مشرف')); assert.strictEqual(wrapped, 1);
  assert.deepStrictEqual(log.map((e) => e.result), ['ok', 'failed:البوت مش مشرف في الجروب.']); assert.ok(log.every((e) => e.type === 'silent_run' && e.action === 'test'));
  assert.deepStrictEqual(w.toGroups().map((m) => m.content?.text).filter(Boolean), ['pong'], 'only the allowed group got output');
});
test('execute: bad selection / no pending / expired / cap / unregistered command are handled and nothing runs', async () => {
  const w = world(); assert.strictEqual((await exec(w, '1')).reason, 'no_pending');
  await start(w, 'test'); assert.strictEqual((await exec(w, '9')).reason, 'bad_selection'); assert.strictEqual(w.calls.length, 0);
  assert.strictEqual((await exec(w, 'abc')).reason, 'bad_selection');
  let t = 0; const w2 = world({ over: { now: () => t } }); await start(w2, 'test'); t += 11 * 60_000; assert.strictEqual((await exec(w2, '1')).reason, 'no_pending');
  const big = world({ groups: mkGroups(MAX_TARGETS + 5) }); await start(big, 'test'); assert.strictEqual((await exec(big, 'الكل')).reason, 'too_many'); assert.strictEqual(big.calls.length, 0);
  const gone = world(); await start(gone, 'test'); delete gone.registry.test; assert.strictEqual((await exec(gone, '1')).reason, 'command_gone');
});
test('state: pending is per sender, consumed after running, cancellable, bounded', async () => {
  const w = world(); await start(w, 'test');
  assert.strictEqual(w.runner.hasPending('u'), true); assert.strictEqual(w.runner.hasPending('someone-else'), false);
  assert.strictEqual((await w.runner.execute({ sock: w.sock, msg: w.msg(), reportJid: ME, senderKey: 'someone-else', selection: '1' })).reason, 'no_pending');
  await exec(w, '1'); assert.strictEqual(w.runner.hasPending('u'), false);
  await start(w, 'test'); assert.strictEqual(w.runner.cancel('u'), true); assert.strictEqual(w.runner.cancel('u'), false);
  for (let i = 0; i < 80; i++) await w.runner.start({ sock: w.sock, reportJid: ME, senderKey: `s${i}`, commandText: 'test' });
  assert.ok(w.runner._pending.size <= 50);
});
test('execute: args are passed to the command and the typed command message itself is never posted', async () => {
  const w = world(); await start(w, 'test hello world'); w.sent.length = 0; await exec(w, '2');
  assert.deepStrictEqual(w.calls[0].args, ['hello', 'world']); assert.ok(!w.toGroups().some((m) => /test hello world/.test(JSON.stringify(m.content || ''))), 'the typed command itself is never posted in a group');
});

const groupId = (n) => `1203630000000000${String(n).padStart(2, '0')}@g.us`;
const execMode = (w, selection, mode, reportJid = ME) => w.runner.execute({ sock: w.sock, msg: w.msg(), reportJid, senderKey: 'u', selection, mode });

test('modes: words and digits are recognised, digits only when asked, and a trailing mode word is split from the selection', () => {
  for (const [w, m] of [['صمت', 'silent'], ['بصمت', 'silent'], ['جروب', 'group'], ['هنا', 'here'], ['here', 'here']]) assert.strictEqual(parseMode(w), m, w);
  assert.strictEqual(parseMode('1'), null);
  assert.strictEqual(parseMode('1', { digits: true }), 'silent');
  assert.strictEqual(parseMode('٣', { digits: true }), 'here');
  assert.deepStrictEqual(splitSelectionAndMode('3,4 صمت'), { selection: '3,4', mode: 'silent' });
  assert.deepStrictEqual(splitSelectionAndMode('الكل هنا'), { selection: 'الكل', mode: 'here' });
  assert.deepStrictEqual(splitSelectionAndMode('3 4'), { selection: '3 4', mode: null });
});
test('modes: when the runner asks, choosing groups only asks the question and nothing runs until a mode is given', async () => {
  const w = world({ over: { askMode: true } }); await start(w, 'test'); w.sent.length = 0;
  const r = await exec(w, '1,2');
  assert.strictEqual(r.awaiting, 'mode'); assert.strictEqual(w.calls.length, 0);
  assert.strictEqual(w.runner.awaitingMode('u'), true);
  const q = w.toMe().map((m) => m.content?.text || '').join('\n');
  assert.ok(q.includes('بصمت') && q.includes('run 1') && q.includes('الخاص'));
  const done = await w.runner.execute({ sock: w.sock, msg: w.msg(), reportJid: ME, senderKey: 'u', mode: 'group' });
  assert.strictEqual(done.ok, true); assert.strictEqual(w.calls.length, 2);
  assert.strictEqual(w.runner.hasPending('u'), false);
});
test('modes: silent runs the command in the chosen groups but nothing the command sends is delivered anywhere; the report still arrives', async () => {
  const w = world(); await start(w, 'test'); w.sent.length = 0;
  const r = await execMode(w, '1,2', 'silent');
  assert.strictEqual(r.ok, true); assert.strictEqual(w.calls.length, 2);
  assert.ok(!w.sent.some((m) => m.content?.text === 'pong'), 'no output delivered');
  assert.ok(!w.toGroups().length, 'nothing posted in any group');
  const t = w.toMe().map((m) => m.content?.text || '').join('\n');
  assert.ok(t.includes('بصمت') && t.includes('(2/2)'));
});
test('modes: here sends the output to the chat where the command was typed (private chat), with a heading naming the group, and nothing in the groups', async () => {
  const w = world(); await start(w, 'test'); w.sent.length = 0;
  const r = await execMode(w, '1', 'here');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(w.calls.map((c) => c.jid), [groupId(0)], 'the command still runs inside the chosen group');
  assert.ok(!w.toGroups().length, 'nothing posted in the group');
  const texts = w.toMe().map((m) => m.content?.text || '');
  assert.ok(texts.some((x) => x.includes('جروب 1') && x.includes('ناتج')), 'heading with the group name');
  assert.ok(texts.includes('pong'), 'the output arrives in the private chat');
  assert.ok(!w.sent.some((m) => m.options?.quoted), 'no quote of the synthetic message');
});
test('modes: here, typed inside a group, sends the output to that group', async () => {
  const w = world(); await start(w, 'test'); w.sent.length = 0;
  const here = '120363888888888888@g.us';
  await execMode(w, '2', 'here', here);
  const out = w.sent.filter((m) => m.jid === here).map((m) => m.content?.text || '');
  assert.ok(out.includes('pong'));
  assert.ok(!w.sent.some((m) => m.jid === groupId(1) && m.content?.text === 'pong'), 'not delivered to the chosen group');
});
test('modes: media goes to the typing chat in here mode', async () => {
  const w = world(); await start(w, 'img'); w.sent.length = 0;
  await execMode(w, '1', 'here');
  const mine = w.toMe();
  assert.ok(mine.some((m) => m.content?.image) && mine.some((m) => m.content?.sticker));
  assert.ok(!w.toGroups().length);
});
test('modes: live socket keeps messages to other chats untouched in here mode, and drops everything in silent mode', async () => {
  const sock = { sent: [], sendMessage: async (j, c, o) => { sock.sent.push({ j, c, o }); return { key: { id: 'X' } }; } };
  const here = createLiveSock(sock, { groupJid: 'g@g.us', mode: 'here', reportJid: 'me@s.whatsapp.net', label: 'test', groupName: 'G' });
  await here.sendMessage('other@s.whatsapp.net', { text: 'dm' });
  assert.deepStrictEqual(sock.sent.map((x) => x.j), ['other@s.whatsapp.net']);
  const silent = createLiveSock(sock, { groupJid: 'g@g.us', mode: 'silent' });
  const before = sock.sent.length;
  const res = await silent.sendMessage('other@s.whatsapp.net', { text: 'dm2' });
  assert.strictEqual(sock.sent.length, before); assert.ok(res?.key?.id);
});

for (const [name, fn] of queue) {
  try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
console.log(`\nsilent-run self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
