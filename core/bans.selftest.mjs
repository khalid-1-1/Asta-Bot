/**
 * core/bans.selftest.mjs - the "حظر" command (deny-list), its storage and how it combines with "حصر".
 * REAL: core/bans.js, core/restrictions.js (real checkRestriction), plugins/إعدادات/ban.js execute(), files in a temp dir.
 * FAKE: WhatsApp socket and the plugin map.
 * Run: node core/bans.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-ban-'));
process.env.ASTA_ACCOUNT_DATA_DIR = dir;
const bans = await import('./bans.js');
const restr = await import('./restrictions.js');
const ban = await import('../plugins/إعدادات/ban.js');

let passed = 0; let failed = 0;
async function test(name, fn) { try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; } }

const G1 = '120363000000000001@g.us';
const G2 = '120363000000000002@g.us';
const mk = (name, category) => ({ command: [name], category, execute() {} });
const games = mk('تخمين', 'العاب'); const games2 = mk('نرد', 'العاب');
const tools = mk('ستيكر', 'ادوات'); const fun = mk('نكتة', 'ترفيه'); const dev = mk('سيرفر', 'المطورين');
const plugins = { تخمين: games, نرد: games2, ستيكر: tools, نكتة: fun, سيرفر: dev, حظر: mk('حظر', 'إعدادات') };
ban.deps.loadPlugins = async () => plugins;

function fakeSock() { const sent = []; return { sent, async sendMessage(jid, c) { sent.push({ jid, ...c }); return { key: { id: 'x' } }; } }; }
const run = async (args, { chat = G1, owner = true, fromMe = false } = {}) => {
  const sock = fakeSock();
  await ban.execute({ sock, msg: { key: { remoteJid: chat, fromMe, participant: '201000000005@s.whatsapp.net' }, isOwner: owner }, args });
  return sock.sent.map((m) => m.text || `react:${m.react?.text}`).join('\n');
};
const allowed = (handler, command, { chat = G1, level = 0 } = {}) => {
  const r = restr.checkRestriction({ chatId: chat, senderIds: [], handler, command, level });
  const b = bans.checkBan({ chatId: chat, handler, command, level });
  return !r.blocked && !b.blocked;
};

await test('حظر جروب العاب: the games category is blocked in this group, other categories keep working', async () => {
  const out = await run(['جروب', 'العاب']);
  assert.match(out, /تم حظر/);
  assert.equal(allowed(games, 'تخمين'), false);
  assert.equal(allowed(games2, 'نرد'), false);
  assert.equal(allowed(tools, 'ستيكر'), true);
  assert.equal(allowed(fun, 'نكتة'), true);
  assert.equal(allowed(dev, 'سيرفر'), true);
});

await test('it is the INVERSE of حصر: restriction blocks everything else, ban blocks only the listed', async () => {
  restr.setGroupRestriction(G2, ['ادوات']);
  assert.equal(allowed(tools, 'ستيكر', { chat: G2 }), true);
  assert.equal(allowed(games, 'تخمين', { chat: G2 }), false, 'حصر: everything outside the allow-list is blocked');
  restr.clearGroupRestriction(G2);
  assert.equal(allowed(games, 'تخمين', { chat: G2 }), true);
});

await test('more than one category per command; adding keeps what was banned before (no data lost)', async () => {
  await run(['جروب', 'ترفيه']);
  assert.deepEqual(bans.getGroupBan(G1).deny.sort(), ['العاب', 'ترفيه'].sort());
  assert.equal(allowed(fun, 'نكتة'), false);
  const again = await run(['جروب', 'العاب', 'ادوات']);
  assert.match(again, /ادوات/);
  assert.deepEqual(bans.getGroupBan(G1).deny.sort(), ['العاب', 'ادوات', 'ترفيه'].sort());
});

await test('command names work too, and unknown names are refused without changing anything', async () => {
  await run(['فك', 'جروب']);
  await run(['جروب', 'ستيكر']);
  assert.equal(allowed(tools, 'ستيكر'), false);
  assert.equal(allowed(fun, 'نكتة'), true);
  const before = JSON.stringify(bans.getBans());
  const out = await run(['جروب', 'مش_موجود']);
  assert.match(out, /مش موجود/);
  assert.equal(JSON.stringify(bans.getBans()), before);
});

await test('per-group isolation: banning in G1 does not touch G2 (also with an explicit JID from another chat)', async () => {
  await run(['فك', 'جروب']);
  await run(['جروب', 'العاب']);
  assert.equal(allowed(games, 'تخمين', { chat: G2 }), true);
  await run(['جروب', 'ترفيه', G2], { chat: G1 });
  assert.equal(allowed(fun, 'نكتة', { chat: G2 }), false);
  assert.equal(allowed(fun, 'نكتة', { chat: G1 }), true, 'G1 still only has العاب');
});

await test('ban and restriction together: the command must pass both', async () => {
  restr.setGroupRestriction(G1, ['العاب', 'ادوات']);
  assert.equal(allowed(games, 'تخمين'), false, 'allowed by حصر but banned');
  assert.equal(allowed(tools, 'ستيكر'), true, 'allowed by حصر and not banned');
  assert.equal(allowed(fun, 'نكتة'), false, 'outside حصر');
  const out = await run(['جروب', 'ادوات']);
  assert.match(out, /الحصر والحظر شغالين مع بعض/, 'the overlap is explained');
  restr.clearGroupRestriction(G1);
});

await test('owner, developer and the bot number are never banned', () => {
  assert.equal(bans.checkBan({ chatId: G1, handler: games, command: 'تخمين', level: 2 }).blocked, false);
  assert.equal(bans.checkBan({ chatId: G1, handler: games, command: 'تخمين', level: 3 }).blocked, false);
  assert.equal(bans.checkBan({ chatId: G1, handler: games, command: 'تخمين', level: 1 }).blocked, true, 'elite is still a normal member here');
});

await test('lifting: one category, then everything; listing and categories commands', async () => {
  await run(['فك', 'جروب']);
  await run(['جروب', 'العاب', 'ترفيه']);
  assert.match(await run(['قائمة']), /العاب/);
  assert.match(await run(['الفئات']), /ترفيه/);
  const part = await run(['فك', 'جروب', 'العاب']);
  assert.match(part, /لسه محظور/);
  assert.equal(allowed(games, 'تخمين'), true);
  assert.equal(allowed(fun, 'نكتة'), false);
  const notBanned = await run(['فك', 'جروب', 'ادوات']);
  assert.match(notBanned, /مش محظور/);
  assert.match(await run(['فك', 'جروب']), /تم فك كل الحظر/);
  assert.equal(allowed(fun, 'نكتة'), true);
  assert.match(await run(['فك', 'جروب']), /مفيهوش حظر/);
  await run(['فك', 'جروب', G2]); // G2 still holds the ban made in the isolation test
  assert.match(await run(['قائمة']), /مفيش أي حظر/);
});

await test('storage is separate: restrictions.json is never created or changed by حظر; legacy data stays intact', async () => {
  restr.setGroupRestriction(G2, ['ادوات'], 'legacy');
  const file = path.join(dir, 'restrictions.json');
  const before = fs.readFileSync(file, 'utf8');
  await run(['جروب', 'العاب']);
  await run(['فك', 'جروب']);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.ok(fs.existsSync(path.join(dir, 'bans.json')));
  restr.clearGroupRestriction(G2);
});

await test('only owners/developer can use the command; a normal member just gets a reaction', async () => {
  const out = await run(['جروب', 'العاب'], { owner: false });
  assert.equal(out, 'react:🚫');
  assert.equal(bans.getGroupBan(G1), null);
});

await test('outside a group without a JID: asks for the group; a corrupt bans.json is ignored, not fatal', async () => {
  assert.match(await run(['جروب', 'العاب'], { chat: '201000000001@s.whatsapp.net' }), /جوه الجروب/);
  fs.writeFileSync(path.join(dir, 'bans.json'), '{not json');
  const origErr = console.error; console.error = () => {};
  try { assert.equal(bans.checkBan({ chatId: G1, handler: games, command: 'تخمين', level: 0 }).blocked, false); } finally { console.error = origErr; }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
