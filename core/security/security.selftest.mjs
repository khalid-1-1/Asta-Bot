/**
 * core/security/security.selftest.mjs
 * Protection system: link analysis, message inspection, rate limiting, per-account settings and
 * isolation, the engine (fake socket), command rate limits, admin guard, audit log, the Arabic
 * command's permission checks. No WhatsApp, no network; scratch directories only.
 * Run: node core/security/security.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

import { analyzeText, normalizeDomain, hostMatches } from './linkGuard.js';
import { detectContacts, extractTexts, isSystemMessage, normalizeForRepeat } from './messageInspector.js';
import { SlidingWindowLimiter, RepeatTracker, PunishmentLedger } from './rateLimiter.js';
import { createSecurityStore, defaultConfig, resolveSettings, sanitizeConfig } from './securityConfig.js';
import { createAuditLog, maskId } from './auditLog.js';
import { createProtection } from './protection.js';
import { classifyHandler, isBotAdminIn } from './adminGuard.js';
import { runSecurityCommand } from './securityCommand.js';
import { createJsonStore } from '../jsonStore.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let passed = 0; let failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asta-sec-'));

const GROUP = '120363000000000001@g.us';
const BOT = { id: '201000000001:5@s.whatsapp.net', lid: '99999999999:5@lid' };
const USER = '201111111111@s.whatsapp.net';
const ADMIN = '201222222222@s.whatsapp.net';
const ELITE = '201333333333@s.whatsapp.net';

const links = (text, policy) => analyzeText(text, policy).links;
const verdicts = (text, policy) => links(text, policy).map((l) => l.verdict);

// ================================================================ link analysis
test('links: ordinary link is neutral, not harmful by default', () => {
  assert.deepStrictEqual(verdicts('شوف https://example.com/page'), ['neutral']);
});
test('links: allow-list matches sub-domains but not look-alikes', () => {
  const p = { allowDomains: ['example.com'] };
  assert.deepStrictEqual(verdicts('https://a.b.example.com/x', p), ['allowed']);
  assert.deepStrictEqual(verdicts('https://evil-example.com', p), ['neutral']);
  assert.deepStrictEqual(verdicts('https://example.com.evil.com', p), ['neutral']);
});
test('links: block-list beats allow-list and catches sub-domains', () => {
  const p = { allowDomains: ['bad.org'], blockDomains: ['bad.org'] };
  assert.deepStrictEqual(verdicts('x https://sub.bad.org/a', p), ['blocked']);
});
test('links: shortener, IP host, userinfo, punycode, brand look-alike are suspicious', () => {
  for (const t of ['bit.ly/abc', 'http://192.168.1.5/admin', 'https://google.com@evil.com/x', 'http://xn--pple-43d.com', 'paypal-secure-login.com']) {
    assert.deepStrictEqual(verdicts(t), ['suspicious'], t);
  }
});
test('links: hidden forms (hxxp, [.], (dot), zero-width, percent-encoded, spaced domain) are found', () => {
  for (const t of ['hxxps://evil[.]com/login', 'evil(dot)com', 'ex\u200Bample.top', 'https%3A%2F%2Fevil.com%2Fx', 'pizza . com', 'ｈｔｔｐｓ：／／evil.com']) {
    const r = links(t);
    assert.ok(r.length >= 1, `not found: ${t}`);
  }
  assert.deepStrictEqual(verdicts('hxxps://evil[.]com/login'), ['suspicious']);
});
test('links: open-redirect parameter is judged by its destination', () => {
  assert.deepStrictEqual(verdicts('https://www.google.com/url?q=https://evil.xyz/phish'), ['suspicious']);
  const p = { blockDomains: ['evil.xyz'] };
  assert.deepStrictEqual(verdicts('https://www.google.com/url?q=https://evil.xyz/phish', p), ['blocked']);
});
test('links: files, e-mails, versions and abbreviations are NOT links', () => {
  assert.deepStrictEqual(links('README.md node.js file.py e.g. 3.14 user@example.com v1.2.3'), []);
});
test('links: Arabic direction marks are not treated as obfuscation', () => {
  assert.deepStrictEqual(verdicts('أهلاً \u200f https://example.org'), ['neutral']);
});
test('links: dangerous schemes are flagged, WhatsApp invites are marked', () => {
  assert.deepStrictEqual(verdicts('javascript:alert(1)'), ['suspicious']);
  assert.strictEqual(links('chat.whatsapp.com/AbCdEf123')[0].isInvite, true);
});
test('links: analysis never touches the network', () => {
  const real = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('network used'); };
  try { analyzeText('https://bit.ly/x http://evil.xyz'); } finally { globalThis.fetch = real; }
});
test('links: domain helpers', () => {
  assert.strictEqual(normalizeDomain('https://WWW.Example.COM/path?q=1'), 'example.com');
  assert.strictEqual(normalizeDomain('not a domain'), '');
  assert.ok(hostMatches('a.example.com', 'example.com') && !hostMatches('badexample.com', 'example.com'));
});

// ============================================================ message inspection
test('inspector: contacts (single, array, vcf document, pasted vcard, wrapped)', () => {
  assert.strictEqual(detectContacts({ contactMessage: { displayName: 'x' } }).count, 1);
  assert.strictEqual(detectContacts({ contactsArrayMessage: { contacts: [{}, {}, {}] } }).count, 3);
  assert.strictEqual(detectContacts({ documentMessage: { mimetype: 'text/vcard', fileName: 'a.vcf' } }).count, 1);
  assert.strictEqual(detectContacts({ conversation: 'BEGIN:VCARD\nEND:VCARD' }).count, 1);
  assert.strictEqual(detectContacts({ ephemeralMessage: { message: { viewOnceMessage: { message: { contactMessage: {} } } } } }).count, 1);
  assert.strictEqual(detectContacts({ conversation: 'hello' }).count, 0);
});
test('inspector: text sources include captions, previews, polls and invite cards', () => {
  const t = extractTexts({ extendedTextMessage: { text: 'a', matchedText: 'https://m.com', canonicalUrl: 'https://c.com' }, });
  assert.ok(t.includes('https://m.com') && t.includes('https://c.com'));
  assert.ok(extractTexts({ imageMessage: { caption: 'cap bit.ly/x' } }).join().includes('bit.ly'));
  assert.ok(extractTexts({ pollCreationMessage: { name: 'q', options: [{ optionName: 'https://p.com' }] } }).includes('https://p.com'));
  assert.ok(extractTexts({ groupInviteMessage: { inviteCode: 'ABC' } })[0].includes('chat.whatsapp.com/ABC'));
});
test('inspector: system messages are ignored; repeat normalization', () => {
  assert.ok(isSystemMessage({ protocolMessage: {} }) && isSystemMessage({ reactionMessage: {} }));
  assert.ok(!isSystemMessage({ conversation: 'x' }));
  assert.strictEqual(normalizeForRepeat('Hello!!  هلا'), normalizeForRepeat('hello هلا'));
});

// ================================================================== rate limiting
test('limiter: window, expiry, bounded size, sweep', () => {
  let t = 0; const l = new SlidingWindowLimiter({ now: () => t, maxKeys: 50 });
  for (let i = 0; i < 3; i++) assert.strictEqual(l.hit('k', { limit: 3, windowMs: 1000 }).limited, false);
  assert.strictEqual(l.hit('k', { limit: 3, windowMs: 1000 }).limited, true);
  t = 2000; assert.strictEqual(l.hit('k', { limit: 3, windowMs: 1000 }).limited, false);
  for (let i = 0; i < 500; i++) l.hit(`u${i}`, { limit: 1, windowMs: 1000 });
  assert.ok(l.size <= 50, `size ${l.size}`);
  t = 10_000; l.sweep(); assert.strictEqual(l.size, 0);
});
test('repeat tracker + ledger: once-only claims, strikes fade, message seen once', () => {
  let t = 0; const r = new RepeatTracker({ now: () => t });
  assert.deepStrictEqual([1, 2, 3].map(() => r.record('k', 'h', 1000)), [1, 2, 3]);
  t = 5000; assert.strictEqual(r.record('k', 'h', 1000), 1);
  const l = new PunishmentLedger({ now: () => t });
  assert.strictEqual(l.claim('kick', 1000), true); assert.strictEqual(l.claim('kick', 1000), false);
  assert.strictEqual(l.seen('m1'), false); assert.strictEqual(l.seen('m1'), true);
  assert.strictEqual(l.addStrike('u', 1000), 1); assert.strictEqual(l.addStrike('u', 1000), 2);
  t += 2000; assert.strictEqual(l.addStrike('u', 1000), 1);
});

// ============================================================== settings & storage
test('config: defaults are safe (protection OFF, no auto kick), bad values are repaired', () => {
  const d = defaultConfig();
  assert.strictEqual(d.enabled, false); assert.strictEqual(d.punishments.kickAt, 0);
  const s = sanitizeConfig({ enabled: 'yes', links: { mode: 'weird', allowDomains: ['ok.com', 'bad domain', 5] }, spam: { maxMessages: -5 }, groups: { 'x': {}, [GROUP]: { enabled: false } } });
  assert.strictEqual(s.enabled, false); assert.strictEqual(s.links.mode, 'suspicious');
  assert.deepStrictEqual(s.links.allowDomains, ['ok.com']); assert.ok(s.spam.maxMessages >= 2);
  assert.deepStrictEqual(Object.keys(s.groups), [GROUP]);
});
test('config: per-group override replaces, account value is the fallback', () => {
  const c = sanitizeConfig({ enabled: true, links: { mode: 'all', allowDomains: ['a.com'] }, groups: { [GROUP]: { links: { mode: 'off' }, contacts: { mode: 'block' } } } });
  const eff = resolveSettings(c, GROUP);
  assert.strictEqual(eff.links.mode, 'off'); assert.deepStrictEqual(eff.links.allowDomains, ['a.com']); assert.strictEqual(eff.contacts.mode, 'block');
  assert.strictEqual(resolveSettings(c, '120363999@g.us').links.mode, 'all');
});
test('store: survives restart, corrupt file is quarantined not deleted', () => {
  const dir = scratch();
  createSecurityStore(dir).updateSync((d) => { d.enabled = true; d.links.blockDomains.push('x.com'); });
  const again = createSecurityStore(dir).read();
  assert.strictEqual(again.enabled, true); assert.deepStrictEqual(again.links.blockDomains, ['x.com']);
  fs.writeFileSync(path.join(dir, 'security.json'), '{broken');
  assert.strictEqual(createSecurityStore(dir).read().enabled, false);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('security.json.corrupt.')));
});
test('store: simultaneous edits from many callers all land (no lost update, no corruption)', async () => {
  const dir = scratch(); const store = createSecurityStore(dir);
  await Promise.all(Array.from({ length: 40 }, (_, i) => Promise.resolve().then(() => store.updateSync((d) => { d.exempt.trusted.push(`20100000${String(i).padStart(4, '0')}`); }))));
  assert.strictEqual(store.read().exempt.trusted.length, 40);
  JSON.parse(fs.readFileSync(path.join(dir, 'security.json'), 'utf8'));
});
test('store: edits from SEPARATE processes do not overwrite each other', () => {
  const dir = scratch(); const file = path.join(dir, 'c.json');
  const script = `import { createJsonStore } from ${JSON.stringify(path.join(HERE, '..', 'jsonStore.js'))};
    const s = createJsonStore(${JSON.stringify(file)}, { defaults: { n: [] } });
    for (let i = 0; i < 25; i++) s.updateSync((d) => { d.n.push(process.pid + ':' + i); });`;
  const procs = [0, 1, 2, 3].map(() => spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }));
  procs.forEach((p) => assert.strictEqual(p.status, 0, p.stderr));
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).n.length, 100);
});
test('isolation: two accounts never share settings, counters or audit', () => {
  const a = scratch(); const b = scratch();
  const pa = createProtection({ dataDir: a, permissions: {} }); const pb = createProtection({ dataDir: b, permissions: {} });
  pa.store.updateSync((d) => { d.enabled = true; d.links.blockDomains.push('only-a.com'); });
  assert.strictEqual(pb.settings().enabled, false); assert.deepStrictEqual(pb.settings().links.blockDomains, []);
  pa.audit.log({ type: 'x' }); assert.strictEqual(pb.audit.readRecent(5).length, 0);
  assert.ok(fs.existsSync(path.join(a, 'security.json')) && !fs.existsSync(path.join(b, 'security.json')));
});

// ================================================================= audit log
test('audit: records event/time/action/result, drops secrets and message text, rotates, never throws', () => {
  const dir = scratch(); const log = createAuditLog(dir, { maxBytes: 600 });
  const e = log.log({ type: 'violation', group: GROUP, actor: `${USER}`, action: 'links_blocked', result: 'deleted', details: { host: 'x.com', password: 'p', apiKey: 'k', nested: { token: 't', ok: 1 } } });
  assert.ok(e.ts && e.type === 'violation' && e.result === 'deleted');
  const raw = fs.readFileSync(log.file, 'utf8');
  assert.ok(!/"password"|"apiKey"|"token"/.test(raw) && raw.includes('"ok":1'));
  for (let i = 0; i < 20; i++) log.log({ type: 'filler', details: { i } });
  assert.ok(fs.existsSync(path.join(dir, 'security-audit.1.jsonl')));
  assert.ok(log.readRecent(3).length >= 1 && log.readRecent(3).every((x) => x.type === 'filler'));
  const blocker = path.join(scratch(), 'a-file'); fs.writeFileSync(blocker, 'x');
  assert.strictEqual(createAuditLog(path.join(blocker, 'sub')).log({ type: 'x' }), null, 'an unwritable directory must not throw');
  assert.strictEqual(maskId(USER), '2011****1111');
});

// ============================================================== protection engine
function fakeSock({ botAdmin = true, members } = {}) {
  const sent = []; const calls = [];
  const participants = members || [
    { id: BOT.id.replace(':5', ''), admin: botAdmin ? 'admin' : null }, { id: ADMIN, admin: 'admin' }, { id: ELITE }, { id: USER },
  ];
  return {
    user: BOT, sent, calls,
    groupMetadata: async () => ({ subject: 'G', participants }),
    sendMessage: async (jid, content) => { sent.push({ jid, content }); return {}; },
    groupParticipantsUpdate: async (jid, ids, action) => { calls.push({ jid, ids: [...ids], action }); return ids.map((id) => ({ status: '200', jid: id })); },
    groupSettingUpdate: async () => {},
  };
}
const permissions = { getTargetLevel: async ({ id }) => (String(id).startsWith('201333') ? 1 : String(id).startsWith('2010') ? 2 : 0) };
const gmsg = (id, from, message) => ({ key: { remoteJid: GROUP, fromMe: false, id, participant: from }, message });
const text = (t) => ({ conversation: t });

function engine(cfg = {}, opts = {}) {
  const dir = scratch(); let t = 1_000_000;
  const p = createProtection({ dataDir: dir, permissions, now: () => t, sleep: async () => {}, log: { warn() {}, error() {} }, isGroupActive: () => true, ...opts });
  p.store.updateSync((d) => { d.enabled = true; Object.assign(d, cfg.top || {}); for (const [k, v] of Object.entries(cfg)) if (k !== 'top') d[k] = { ...d[k], ...v }; });
  return { p, dir, tick: (ms) => { t += ms; } };
}

test('engine: does nothing while disabled (default)', async () => {
  const dir = scratch(); const p = createProtection({ dataDir: dir, permissions });
  const sock = fakeSock();
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg('1', USER, text('https://bit.ly/x')) })).handled, false);
  assert.strictEqual(sock.sent.length, 0);
});
test('engine: ordinary link allowed in suspicious mode, blocked domain deleted with explanation + audit', async () => {
  const { p } = engine({ links: { mode: 'suspicious', blockDomains: ['bad.com'] } });
  const sock = fakeSock();
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg('1', USER, text('https://example.com')) })).handled, false);
  const r = await p.inspectGroupMessage({ sock, msg: gmsg('2', USER, text('see https://bad.com/x')) });
  assert.strictEqual(r.handled, true);
  assert.ok(sock.sent.some((s) => s.content.delete?.id === '2'));
  const notice = sock.sent.find((s) => s.content.text);
  assert.ok(notice.content.text.includes('السبب') && notice.content.mentions[0] === USER);
  const ev = p.audit.readRecent(5).find((e) => e.type === 'violation');
  assert.ok(ev.ts && ev.result === 'deleted' && ev.action === 'links_blocked' && ev.details.host === 'bad.com');
});
test('engine: suspicious link is deleted but is NOT a strike', async () => {
  const { p } = engine({ links: { mode: 'suspicious' } });
  const sock = fakeSock();
  const r = await p.inspectGroupMessage({ sock, msg: gmsg('1', USER, text('bit.ly/abc')) });
  assert.strictEqual(r.handled, true); assert.strictEqual(r.strikes, 0);
});
test('engine: "all" mode blocks any link except allow-listed; a command that accepts links keeps its link', async () => {
  const { p } = engine({ links: { mode: 'all', allowDomains: ['youtube.com'] } });
  const sock = fakeSock();
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg('1', USER, text('https://youtu.be.example.org/a')) })).handled, true);
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg('2', USER, text('https://www.youtube.com/watch')) })).handled, false);
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg('3', USER, text('.تحميل فيديو https://example.org/v')), acceptsLinks: true })).handled, false);
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg('4', USER, text('.تحميل فيديو https://bit.ly/v')), acceptsLinks: true })).handled, true);
});
test('engine: WhatsApp invite links only blocked when asked', async () => {
  const sock = fakeSock();
  const off = engine({ links: { mode: 'suspicious', blockInvites: false } });
  assert.strictEqual((await off.p.inspectGroupMessage({ sock, msg: gmsg('1', USER, text('chat.whatsapp.com/AbC123')) })).handled, false);
  const on = engine({ links: { mode: 'suspicious', blockInvites: true } });
  assert.strictEqual((await on.p.inspectGroupMessage({ sock, msg: gmsg('2', USER, text('chat.whatsapp.com/AbC123')) })).handled, true);
});
test('engine: contact sharing blocked when enabled, allowed when off, several contacts handled', async () => {
  const sock = fakeSock();
  const on = engine({ contacts: { mode: 'block' } });
  assert.strictEqual((await on.p.inspectGroupMessage({ sock, msg: gmsg('1', USER, { contactsArrayMessage: { contacts: [{}, {}] } }) })).handled, true);
  assert.ok(sock.sent.some((s) => /جهات الاتصال/.test(s.content.text || '')));
  const off = engine({ contacts: { mode: 'off' } });
  assert.strictEqual((await off.p.inspectGroupMessage({ sock, msg: gmsg('2', USER, { contactMessage: {} }) })).handled, false);
});
test('engine: flooding -> one strike per run, later messages deleted silently', async () => {
  const { p, tick } = engine({ spam: { enabled: true, maxMessages: 3, windowSeconds: 10 }, repeat: { enabled: false } });
  const sock = fakeSock(); const out = [];
  for (let i = 0; i < 8; i++) { out.push(await p.inspectGroupMessage({ sock, msg: gmsg(`m${i}`, USER, text(`msg number ${i}`)) })); tick(100); }
  assert.deepStrictEqual(out.map((o) => o.handled), [false, false, false, true, true, true, true, true]);
  assert.strictEqual(sock.sent.filter((s) => s.content.text).length, 1, 'only one notice');
  assert.strictEqual(p.audit.readRecent(50).filter((e) => e.type === 'violation' && e.details.counted).length, 1);
});
test('engine: normal fast typing below the limit and different texts are not punished', async () => {
  const { p, tick } = engine({ spam: { enabled: true, maxMessages: 8, windowSeconds: 10 } });
  const sock = fakeSock();
  for (let i = 0; i < 6; i++) { assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg(`n${i}`, USER, text(`hello ${i} friend`)) })).handled, false); tick(500); }
  tick(11_000);
  for (const w of ['ok', 'ok', 'ok', 'ok', 'ok']) assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg(`s${Math.random()}`, USER, text(w)) })).handled, false, 'short texts are not repeat-checked');
});
test('engine: repeated identical text is detected', async () => {
  const { p } = engine({ repeat: { enabled: true, maxRepeats: 3, windowSeconds: 60, minLength: 6 }, spam: { enabled: false } });
  const sock = fakeSock(); const out = [];
  for (let i = 0; i < 4; i++) out.push((await p.inspectGroupMessage({ sock, msg: gmsg(`r${i}`, USER, text('buy my stuff now!')) })).handled);
  assert.deepStrictEqual(out, [false, false, true, true]);
});
test('engine: exempt = group admin, elite rank, trusted number, the bot; not-exempt gets punished', async () => {
  const { p } = engine({ links: { mode: 'all' }, exempt: { groupAdmins: true, minLevel: 'elite', trusted: ['201444444444'] } });
  const sock = fakeSock();
  const spamLink = text('https://example.org/x');
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg('a', ADMIN, spamLink) })).handled, false, 'group admin');
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg('b', ELITE, spamLink) })).handled, false, 'elite');
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg('c', '201444444444@s.whatsapp.net', spamLink) })).handled, false, 'trusted');
  const own = gmsg('d', USER, spamLink); own.key.fromMe = true;
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: own })).handled, false, 'bot itself');
  assert.strictEqual((await p.inspectGroupMessage({ sock, msg: gmsg('e', USER, spamLink) })).handled, true, 'regular user');
  assert.ok(p.audit.readRecent(20).some((e) => /^exempt:/.test(e.result)));
});
test('engine: the same message delivered twice is punished once', async () => {
  const { p } = engine({ links: { mode: 'all' } });
  const sock = fakeSock();
  await p.inspectGroupMessage({ sock, msg: gmsg('dup', USER, text('https://example.org')) });
  await p.inspectGroupMessage({ sock, msg: gmsg('dup', USER, text('https://example.org')) });
  assert.strictEqual(sock.sent.filter((s) => s.content.delete).length, 1);
});
test('engine: bot not admin -> cannot delete, says so once in the log, message is not "handled"', async () => {
  const { p } = engine({ links: { mode: 'all' } });
  const sock = fakeSock({ botAdmin: false });
  const r = await p.inspectGroupMessage({ sock, msg: gmsg('1', USER, text('https://example.org')) });
  assert.strictEqual(r.handled, false); assert.strictEqual(sock.sent.length, 0);
  assert.ok(p.audit.readRecent(5).some((e) => e.result === 'not_deleted:bot_not_admin'));
});
test('engine: auto-kick is off by default; with kickAt it needs repeated strikes and kicks once', async () => {
  const dflt = engine({ links: { mode: 'all' } }); const s1 = fakeSock();
  for (let i = 0; i < 6; i++) await dflt.p.inspectGroupMessage({ sock: s1, msg: gmsg(`x${i}`, USER, text('https://example.org')) });
  assert.strictEqual(s1.calls.length, 0, 'default never kicks');
  const k = engine({ links: { mode: 'all' }, punishments: { kickAt: 3, warnAt: 2, strikeWindowMinutes: 60 } }); const s2 = fakeSock();
  for (let i = 0; i < 2; i++) await k.p.inspectGroupMessage({ sock: s2, msg: gmsg(`y${i}`, USER, text('https://example.org')) });
  assert.strictEqual(s2.calls.length, 0, 'not yet');
  for (let i = 2; i < 6; i++) await k.p.inspectGroupMessage({ sock: s2, msg: gmsg(`y${i}`, USER, text('https://example.org')) });
  assert.strictEqual(s2.calls.filter((c) => c.action === 'remove').length, 1, 'kicked exactly once');
});
test('engine: scope active-groups respects inactive groups; per-group override can disable', async () => {
  const sock = fakeSock();
  const inactive = engine({ links: { mode: 'all' } }, { isGroupActive: () => false });
  assert.strictEqual((await inactive.p.inspectGroupMessage({ sock, msg: gmsg('1', USER, text('https://example.org')) })).handled, false);
  const g = engine({ links: { mode: 'all' } });
  g.p.store.updateSync((d) => { d.groups[GROUP] = { enabled: false }; });
  assert.strictEqual((await g.p.inspectGroupMessage({ sock, msg: gmsg('2', USER, text('https://example.org')) })).handled, false);
});
test('engine: memory stays bounded under a flood from thousands of senders', async () => {
  const { p } = engine({ spam: { enabled: true, maxMessages: 100, windowSeconds: 10 }, repeat: { enabled: true, maxRepeats: 50, windowSeconds: 60, minLength: 3 } });
  const sock = fakeSock();
  for (let i = 0; i < 12_000; i++) await p.inspectGroupMessage({ sock, msg: gmsg(`f${i}`, `2012${String(i).padStart(8, '0')}@s.whatsapp.net`, text(`hello number ${i}`)) });
  const { limiter, repeats } = p._internals;
  assert.ok(limiter.size <= 5000 && repeats.size <= 5000, `${limiter.size}/${repeats.size}`);
});

// ====================================================== command rate limits
test('commands: flood limited, heavy command stricter, elite/owner/trusted exempt, notice once', () => {
  const { p, tick } = engine({ commands: { enabled: true, maxPerWindow: 4, windowSeconds: 10, heavyNames: ['تحميل'], heavyMax: 2, heavyWindowSeconds: 60 } });
  const m = (id = USER) => ({ key: { remoteJid: GROUP, participant: id, fromMe: false } });
  const res = Array.from({ length: 6 }, () => p.checkCommandRate({ msg: m(), chatId: GROUP, command: 'menu', level: 0 }));
  assert.deepStrictEqual(res.map((r) => r.limited), [false, false, false, false, true, true]);
  assert.deepStrictEqual(res.filter((r) => r.limited).map((r) => r.notify), [true, false]);
  tick(11_000);
  const heavy = Array.from({ length: 3 }, () => p.checkCommandRate({ msg: m('201555555555@s.whatsapp.net'), chatId: GROUP, command: 'تحميل', level: 0 }));
  assert.deepStrictEqual(heavy.map((r) => r.limited), [false, false, true]);
  for (let i = 0; i < 20; i++) assert.strictEqual(p.checkCommandRate({ msg: m(ELITE), chatId: GROUP, command: 'menu', level: 1 }).limited, false);
});
test('commands: disabled protection never limits', () => {
  const p = createProtection({ dataDir: scratch(), permissions });
  for (let i = 0; i < 50; i++) assert.strictEqual(p.checkCommandRate({ msg: { key: { participant: USER } }, chatId: GROUP, command: 'x', level: 0 }).limited, false);
});

// ============================================================ admin guard
const H = (pluginId, extra = {}) => ({ pluginId, ...extra });
test('admin guard: sensitive plugins are classified (also after renames), others are not', () => {
  assert.strictEqual(classifyHandler(H('الزرف/kickall.js')).category, 'mass');
  assert.strictEqual(classifyHandler(H('جروب/admin.js')).minLevel, 2);
  assert.strictEqual(classifyHandler(H('جروب/tayer.js')).category, 'kick');
  assert.strictEqual(classifyHandler(H('ادوات/menu.js')), null);
  assert.strictEqual(classifyHandler(H('x/y.js', { sensitive: 'mass' })).minLevel, 3);
});
test('admin guard: bot admin detection matches pn / lid / device-suffixed ids', () => {
  const meta = { participants: [{ id: '99999999999@lid', phoneNumber: '201000000001@s.whatsapp.net', admin: 'admin' }] };
  assert.ok(isBotAdminIn(meta, BOT));
  assert.ok(!isBotAdminIn({ participants: [{ id: '201000000001@s.whatsapp.net' }] }, BOT));
});
test('admin guard: unauthorized rank, bot-not-admin, mass kill switch are denied with Arabic reasons and audited', async () => {
  const { p, tick } = engine({});
  const msg = { key: { remoteJid: GROUP, participant: USER } };
  const sock = fakeSock();
  let r = await p.checkAdminCommand({ sock, msg, handler: H('الزرف/kickall.js'), command: 'فنش', senderLevel: 1 });
  assert.strictEqual(r.allowed, false); assert.strictEqual(r.reason, 'insufficient_level');
  r = await p.checkAdminCommand({ sock: fakeSock({ botAdmin: false }), msg, handler: H('جروب/tayer.js'), command: 'طرد', senderLevel: 1 });
  assert.strictEqual(r.reason, 'bot_not_admin'); assert.ok(/مشرف/.test(r.message));
  tick(30_000); // group metadata is cached for a few seconds
  p.store.updateSync((d) => { d.adminGuard.massOps = false; });
  r = await p.checkAdminCommand({ sock, msg, handler: H('الزرف/kickall.js'), command: 'فنش', senderLevel: 3 });
  assert.strictEqual(r.reason, 'mass_ops_disabled');
  p.store.updateSync((d) => { d.adminGuard.massOps = true; });
  r = await p.checkAdminCommand({ sock, msg, handler: H('الزرف/kickall.js'), command: 'فنش', senderLevel: 3 });
  assert.strictEqual(r.allowed, true);
  const types = p.audit.readRecent(10).map((e) => e.result);
  assert.ok(types.includes('denied:insufficient_level') && types.includes('allowed'));
});
test('admin guard: non-sensitive commands and a disabled guard are untouched', async () => {
  const { p } = engine({ adminGuard: { enabled: false } });
  const sock = fakeSock({ botAdmin: false }); const msg = { key: { remoteJid: GROUP, participant: USER } };
  assert.strictEqual((await p.checkAdminCommand({ sock, msg, handler: H('الزرف/kickall.js'), command: 'x', senderLevel: 0 })).allowed, true);
  const e2 = engine({}); assert.strictEqual((await e2.p.checkAdminCommand({ sock, msg, handler: H('ادوات/menu.js'), command: 'x', senderLevel: 0 })).allowed, true);
});
test('admin guard: wrapped socket batches big participant updates, caps, audits; kill switch blocks mass calls', async () => {
  const { p } = engine({ adminGuard: { batchSize: 10, batchDelayMs: 0, maxTargets: 35, massThreshold: 5 } });
  const sock = fakeSock(); const w = p.wrapSock(sock, { command: 'فنش', chatId: GROUP, actor: USER, category: 'mass' });
  const ids = Array.from({ length: 50 }, (_, i) => `2019${String(i).padStart(7, '0')}@s.whatsapp.net`);
  const res = await w.groupParticipantsUpdate(GROUP, ids, 'remove');
  assert.deepStrictEqual(sock.calls.map((c) => c.ids.length), [10, 10, 10, 5]); assert.strictEqual(res.length, 35);
  const log = p.audit.readRecent(10); assert.ok(log.some((e) => e.result === 'truncated') && log.some((e) => e.type === 'group_operation' && e.result === 'ok'));
  p.store.updateSync((d) => { d.adminGuard.massOps = false; });
  await assert.rejects(() => w.groupParticipantsUpdate(GROUP, ids.slice(0, 20), 'remove'));
  await w.groupParticipantsUpdate(GROUP, ids.slice(0, 2), 'promote'); // small operation is still fine
  const failing = { ...fakeSock(), groupParticipantsUpdate: async () => { throw new Error('boom'); } };
  await assert.rejects(() => p.wrapSock(failing, { command: 'x', chatId: GROUP, actor: USER, category: 'kick' }).groupParticipantsUpdate(GROUP, [USER], 'remove'));
  assert.ok(p.audit.readRecent(5).some((e) => /^error/.test(e.result)));
});
test('admin watch: records admin changes, flags a burst once, never punishes', () => {
  const { p } = engine({ adminGuard: { burstThreshold: 5 } });
  const sock = fakeSock();
  p.onParticipantsUpdate(sock, { id: GROUP, action: 'promote', author: USER, participants: [ELITE] });
  const a = p.onParticipantsUpdate(sock, { id: GROUP, action: 'remove', author: USER, participants: Array.from({ length: 6 }, (_, i) => `20199${i}@s.whatsapp.net`) });
  const b = p.onParticipantsUpdate(sock, { id: GROUP, action: 'demote', author: USER, participants: [ADMIN] });
  assert.strictEqual(a.flagged, true); assert.strictEqual(b.flagged, false);
  const log = p.audit.readRecent(20);
  assert.ok(log.some((e) => e.type === 'admin_change' && e.action === 'promote') && log.filter((e) => e.type === 'suspicious_admin_burst').length === 1);
  assert.strictEqual(p.onParticipantsUpdate(sock, { id: GROUP, action: 'remove', author: BOT.id, participants: [USER] }).flagged, false);
  assert.strictEqual(sock.calls.length, 0);
});

// ====================================================== Arabic command + permissions
function cmd(args, level, groupJid = GROUP, store, audit = { readRecent: () => [] }) {
  return runSecurityCommand({ args: args.split(' '), level, groupJid, store, audit });
}
test('command: a normal user cannot run it at all; elite can view but not change; owner can change', () => {
  const store = createSecurityStore(scratch());
  assert.strictEqual(cmd('عرض', 0, GROUP, store).ok, false);
  assert.strictEqual(cmd('عرض', 1, GROUP, store).ok, true);
  const r = cmd('تفعيل', 1, GROUP, store); assert.strictEqual(r.ok, false); assert.ok(/للأونر/.test(r.text));
  assert.strictEqual(store.read().enabled, false);
  assert.strictEqual(cmd('تفعيل', 2, GROUP, store).ok, true); assert.strictEqual(store.read().enabled, true);
  assert.strictEqual(cmd('تفعيل', 3, GROUP, store).ok, true);
});
test('command: settings, lists, trusted, per-group scope', () => {
  const store = createSecurityStore(scratch());
  assert.ok(cmd('روابط الكل', 2, GROUP, store).ok); assert.strictEqual(store.read().links.mode, 'all');
  assert.ok(cmd('سماح https://www.YouTube.com/x', 2, GROUP, store).ok); assert.deepStrictEqual(store.read().links.allowDomains, ['youtube.com']);
  assert.ok(cmd('حظر bad.com', 2, GROUP, store).ok); assert.ok(cmd('حظر youtube.com', 2, GROUP, store).ok);
  assert.deepStrictEqual([store.read().links.allowDomains, store.read().links.blockDomains], [[], ['bad.com', 'youtube.com']]);
  assert.ok(cmd('ازالة bad.com', 2, GROUP, store).ok);
  assert.ok(cmd('جهات منع', 2, GROUP, store).ok); assert.strictEqual(store.read().contacts.mode, 'block');
  assert.ok(cmd('سبام حد 5 20', 2, GROUP, store).ok); assert.deepStrictEqual([store.read().spam.maxMessages, store.read().spam.windowSeconds], [5, 20]);
  assert.strictEqual(cmd('سبام حد 5000 20', 2, GROUP, store).ok, false);
  assert.ok(cmd('موثوق 201000000009', 2, GROUP, store).ok); assert.deepStrictEqual(store.read().exempt.trusted, ['201000000009']);
  assert.strictEqual(cmd('موثوق abc', 2, GROUP, store).ok, false);
  assert.ok(cmd('طرد 3', 2, GROUP, store).ok); assert.strictEqual(store.read().punishments.kickAt, 3);
  assert.ok(cmd('هنا روابط ايقاف', 2, GROUP, store).ok);
  assert.strictEqual(resolveSettings(store.read(), GROUP).links.mode, 'off'); assert.strictEqual(store.read().links.mode, 'all');
  assert.ok(cmd('هنا افتراضي', 2, GROUP, store).ok); assert.strictEqual(resolveSettings(store.read(), GROUP).links.mode, 'all');
  assert.strictEqual(cmd('هنا روابط الكل', 2, null, store).ok, false, '"هنا" needs a group');
  assert.strictEqual(cmd('هنا طرد 3', 2, GROUP, store).ok, false, 'account-only setting refused for a group scope');
});
test('command: hamza/ta-marbuta spellings work; junk is refused without changing anything', () => {
  const store = createSecurityStore(scratch());
  assert.ok(cmd('روابط مشبوهة', 2, GROUP, store).ok && cmd('إيقاف', 2, GROUP, store).ok);
  const before = JSON.stringify(store.read());
  for (const bad of ['روابط شي_غريب', 'سماح not_a_domain', 'غريب', 'سبام']) assert.strictEqual(cmd(bad, 2, GROUP, store).ok, false, bad);
  assert.strictEqual(JSON.stringify(store.read()), before);
});
test('command: cannot reach another account - there is no account argument, only this store is touched', () => {
  const mine = createSecurityStore(scratch()); const other = createSecurityStore(scratch());
  cmd('تفعيل acc_other ../../other', 3, GROUP, mine);
  cmd('موثوق 201000000001 ../../../other', 3, GROUP, mine);
  assert.strictEqual(other.read().enabled, false);
  assert.ok(!fs.existsSync(other.filePath));
});
test('command: audit view shows masked ids', () => {
  const dir = scratch(); const audit = createAuditLog(dir); audit.log({ type: 'violation', actor: USER, action: 'links_blocked', result: 'deleted' });
  const r = runSecurityCommand({ args: ['سجل'], level: 1, groupJid: GROUP, store: createSecurityStore(dir), audit });
  assert.ok(r.text.includes('2011****1111') && !r.text.includes(USER.split('@')[0]));
});

// ================================================================== runner
for (const [name, fn] of queue) {
  try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
console.log(`\nsecurity self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
