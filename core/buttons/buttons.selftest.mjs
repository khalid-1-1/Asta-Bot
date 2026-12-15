import assert from "assert";
import { ButtonsEngine, idsFromMessage, idsOf } from "./ButtonsEngine.js";
import { extractPress, createTransport } from "./transport.js";
import { registerCatalog, buildSections, needsInput } from "./catalog.js";
import { buildCard, loadChannel, resolveChannelJid } from "./card.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchers, guessCandidates, guessKeyboard, mathChoices, mathQuestionKeyboard, akinatorQuestionKeyboard, rpsKeyboard, gameIdFor } from "./games.js";

let passed = 0;
let failed = 0;
const queue = [];
function test(name, fn) {
  queue.push({ name, fn });
}

const CHAT = "1200000000001@g.us";
const OWNER_JID = "201000000001@s.whatsapp.net";
const OTHER_JID = "201000000002@s.whatsapp.net";

function makeClock() {
  const clock = { t: 1_700_000_000_000, now: () => clock.t, advance(ms) { clock.t += ms; } };
  return clock;
}

function makeTransport({ failNative = false } = {}) {
  const t = {
    modes: new Map(),
    sent: [],
    removed: [],
    modeFor(chat) { return this.modes.get(chat) || "native"; },
    setMode(chat, mode) { this.modes.set(chat, mode); },
    forceText(chat) { this.modes.set(chat, "text"); },
    async sendNative(sock, chat, view) {
      if (failNative) throw new Error("native_unsupported");
      const key = { id: `N${this.sent.length + 1}`, remoteJid: chat, fromMe: true };
      this.sent.push({ type: "native", chat, view, key });
      return { key };
    },
    async sendText(sock, chat, text) {
      const key = { id: `T${this.sent.length + 1}`, remoteJid: chat, fromMe: true };
      this.sent.push({ type: "text", chat, text, key });
      return { key };
    },
    async remove(sock, chat, key) { this.removed.push(key.id); return true; },
  };
  return t;
}

function makeSock() {
  const sock = {
    user: { id: "999999999999:1@s.whatsapp.net", lid: "888888888888:1@lid" },
    messages: [],
    emitted: [],
    ev: { emit(name, payload) { sock.emitted.push({ name, payload }); } },
    async sendMessage(chat, content) { sock.messages.push({ chat, content }); return { key: { id: `S${sock.messages.length}`, remoteJid: chat } }; },
  };
  return sock;
}

function handlers() {
  const mk = (o) => ({ description: "", elite: "off", lock: "off", dev: "off", ...o });
  return [
    mk({ command: "اكس", category: "العاب", description: "لعبة XO", usage: "اكس [@منشن | بوت]" }),
    mk({ command: "حجر", category: "العاب", description: "حجر ورقة مقص", usage: "حجر <حجر / ورقة / مقص>" }),
    mk({ command: ["ستيكر", "sticker"], category: "ادوات", description: "ملصق" }),
    mk({ command: "نخبة_امر", category: "النخبة", elite: "on", requiredLevel: "elite", description: "نخبة" }),
    mk({ command: "قفل", category: "إعدادات", lock: "on", requiredLevel: "owner", description: "مالك" }),
    mk({ command: "ريستارت", category: "المطورين", dev: "on", requiredLevel: "developer", description: "مطور" }),
    mk({ command: "سري", category: "ادوات", hidden: true, description: "مخفي" }),
    ...Array.from({ length: 14 }, (_, i) => mk({ command: `ادا${i}`, category: "ترفيه", description: `أداة ${i}` })),
  ];
}

function makeMenuData(list = handlers()) {
  const rank = { user: 0, elite: 1, owner: 2, developer: 3 };
  const levelOf = (perm) => (perm.isHardcodedOwner ? 3 : perm.isOwner ? 2 : perm.isElite ? 1 : 0);
  const need = (h) => {
    const l = String(h.requiredLevel || "").toLowerCase();
    if (h.dev === "on" || l === "developer") return 3;
    if (h.lock === "on" || l === "owner") return 2;
    if (h.elite === "on" || l === "elite") return 1;
    return rank.user;
  };
  const names = (h) => (Array.isArray(h.command) ? h.command : [h.command]);
  const md = {
    perm: { level: levelOf },
    getVisibleHandlers: () => list.filter((h) => !h.hidden),
    isVisibleTo: (h) => Boolean(h) && !h.hidden,
    canRunBy: (h, perm) => Boolean(h) && !h.hidden && levelOf(perm) >= need(h),
    primaryCommandOf: (h) => names(h)[0],
    aliasesOf: (h) => names(h).slice(1),
    permissionLabel: (h) => ["User", "Elite", "Owner", "Developer"][need(h)],
    statusSuffix: (h) => ["", " 🔰", " 🔒", " 👑"][need(h)],
    findHandlerByCommand: (n) => list.find((h) => names(h).includes(n)) || null,
    formatCommandLine: (h) => `✦ \`${names(h)[0]}\`${["", " 🔰", " 🔒", " 👑"][need(h)]}${h.description ? `\n  ╰ ${h.description}` : ""}`,
  };
  return md;
}

const USER = { isOwner: false, isHardcodedOwner: false, isElite: false };
const OWNER = { isOwner: true, isHardcodedOwner: false, isElite: true };
const DEV = { isOwner: true, isHardcodedOwner: true, isElite: true };

const CARD = { externalAdReply: { title: "ASTA", body: "x", mediaType: 1 }, cta: { label: "📢 قناة البوت", url: "https://whatsapp.com/channel/abc123" } };

const xoLikeSpec = (board, over, owners, turnIds) => ({
  gameId: "xo-like",
  owners,
  turnIds,
  title: "board",
  body: "b",
  listTitle: "اختر",
  options: board.map((v, i) => (v ? null : { label: `خانة ${i + 1}`, text: String(i + 1) })).filter(Boolean),
  controls: over ? [{ label: "🎮 الألعاب", menu: "c:العاب" }] : [{ label: "🏳 استسلام", text: "استسلام" }, { label: "⛔ إنهاء", text: ".الغاء" }, { label: "🎮 الألعاب", menu: "c:العاب" }],
});

function fresh({ failNative = false, perm, withCard = false } = {}) {
  const clock = makeClock();
  const transport = makeTransport({ failNative });
  const sock = makeSock();
  const md = makeMenuData();
  const engine = new ButtonsEngine({
    accountId: "acc-a",
    transport,
    now: clock.now,
    startSweeper: false,
    getPrefix: () => ".",
    canRun: async (cmd, p) => md.canRunBy(md.findHandlerByCommand(cmd), p),
    getCard: () => (withCard ? CARD : null),
  });
  registerCatalog(engine, { menuData: md, launchers });
  return { engine, transport, sock, clock, md };
}

const userMsg = (jid = OWNER_JID, id = "P1", extra = {}) => ({
  key: { remoteJid: CHAT, participant: jid, fromMe: false, id, ...extra },
  pushName: "tester",
  message: {},
});

async function openMenu(ctx, perm = USER, jid = OWNER_JID, card = false) {
  const msg = userMsg(jid, `O${Math.random()}`);
  return ctx.engine.openMenu({ sock: ctx.sock, msg, chatId: CHAT, ids: idsFromMessage(msg, ctx.sock), perm, card });
}

const lastView = (ctx) => ctx.transport.sent[ctx.transport.sent.length - 1];
const idOf = (view, label) => {
  const all = [...(view.view?.quick || []), ...(view.view?.list?.sections.flatMap((s) => s.rows) || [])];
  const hit = all.find((r) => r.label.includes(label));
  assert.ok(hit, `button "${label}" not found in ${all.map((r) => r.label).join(" | ")}`);
  return hit.id;
};
const press = (ctx, id, { jid = OWNER_JID, msgId, perm = USER, quotedId, chatId = CHAT } = {}) => {
  const msg = userMsg(jid, msgId || `PR${Math.random()}`);
  msg.key.remoteJid = chatId;
  return ctx.engine.handlePress({
    sock: ctx.sock,
    msg,
    chatId,
    press: { id, quotedId: quotedId === undefined ? lastView(ctx).key.id : quotedId },
    ids: idsFromMessage(msg, ctx.sock),
    perm,
  });
};

test("ids: signed ids verify, tampering and other accounts are rejected", async () => {
  const a = fresh().engine;
  const id = a.makeId("abcd1234", "3");
  assert.deepStrictEqual(a.parseId(id), { sid: "abcd1234", key: "3" });
  assert.strictEqual(a.parseId(id.slice(0, -1) + (id.endsWith("0") ? "1" : "0")).forged, true);
  assert.strictEqual(a.parseId("ab.abcd1234.3"), null);
  assert.strictEqual(a.parseId("something-else"), null);
  const b = new ButtonsEngine({ accountId: "acc-b", transport: makeTransport(), startSweeper: false });
  assert.strictEqual(b.parseId(id).forged, true);
  const sameAccountOtherProcess = new ButtonsEngine({ accountId: "acc-a", transport: makeTransport(), startSweeper: false });
  assert.strictEqual(sameAccountOtherProcess.parseId(id).forged, true);
});

test("main menu: a user sees only categories holding commands they can run, and every list section holds at most 10 rows", async () => {
  const ctx = fresh();
  await openMenu(ctx, USER);
  const v = lastView(ctx);
  assert.strictEqual(v.type, "native");
  const rows = v.view.list.sections.flatMap((s) => s.rows);
  const labels = rows.map((r) => r.label).join("|");
  assert.ok(labels.includes("الألعاب") && labels.includes("الأدوات"));
  assert.ok(!labels.includes("التالي") && !labels.includes("السابق"));
  assert.ok(!labels.includes("المطورين"));
  assert.ok(v.view.quick.length <= 3);
  assert.ok(v.view.list.sections.every((s) => s.rows.length <= 10));

  const ctx2 = fresh();
  await openMenu(ctx2, DEV);
  const rows2 = lastView(ctx2).view.list.sections.flatMap((s) => s.rows).map((r) => r.label).join("|");
  assert.ok(rows2.includes("أوامر المطورين") && rows2.includes("أوامر المالك") && rows2.includes("أوامر النخبة"));
});

test("hidden commands never appear anywhere", async () => {
  const md = makeMenuData();
  for (const perm of [USER, OWNER, DEV]) {
    const all = buildSections(md, perm).flatMap((s) => s.handlers);
    assert.ok(!all.some((h) => h.hidden));
  }
});

test("navigation: section -> command -> back -> home -> close", async () => {
  const ctx = fresh();
  await openMenu(ctx);
  let v = lastView(ctx);
  assert.strictEqual((await press(ctx, idOf(v, "الألعاب"))).status, "ok");
  v = lastView(ctx);
  assert.ok(v.view.text.includes("الألعاب"));
  assert.ok(v.view.list.sections[0].rows.some((r) => r.label.includes("اكس")));
  ctx.clock.advance(1000);
  await press(ctx, idOf(v, "اكس"));
  v = lastView(ctx);
  assert.ok(v.view.text.includes("اكس"));
  assert.ok(v.view.quick.some((q) => q.label.includes("إدخال")));
  assert.ok(!v.view.quick.some((q) => q.label.includes("ضد البوت")));
  ctx.clock.advance(1000);
  await press(ctx, idOf(v, "رجوع"));
  v = lastView(ctx);
  assert.ok(v.view.text.includes("الألعاب"));
  ctx.clock.advance(1000);
  await press(ctx, idOf(v, "الرئيسية"));
  v = lastView(ctx);
  assert.ok(v.view.text.includes("𝑨𝑺𝑻𝑨"));
  ctx.clock.advance(1000);
  assert.strictEqual((await press(ctx, idOf(v, "إغلاق"))).status, "closed");
  assert.strictEqual(ctx.engine.stats().sessions, 0);
  assert.strictEqual(ctx.transport.removed.length, 0);
});

test("no pagination: all 14 commands of a category are buttons in one list", async () => {
  const ctx = fresh();
  await openMenu(ctx);
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "الترفيه"));
  const v = lastView(ctx);
  const rows = v.view.list.sections.flatMap((s) => s.rows);
  assert.strictEqual(rows.length, 14);
  assert.ok(v.view.list.sections.every((s) => s.rows.length <= 10));
  assert.ok(!rows.some((r) => /التالي|السابق/.test(r.label)));
  assert.ok(!v.view.text.includes("( 2 / 3 )"));
});

test("security: other users, stale buttons, wrong chat, duplicates, forged ids", async () => {
  const ctx = fresh();
  await openMenu(ctx);
  const v = lastView(ctx);
  const id = idOf(v, "الألعاب");
  assert.strictEqual((await press(ctx, id, { jid: OTHER_JID })).status, "forbidden");
  assert.strictEqual((await press(ctx, id, { quotedId: "SOMETHING_ELSE" })).status, "stale");
  assert.strictEqual((await press(ctx, id, { chatId: "1200000000999@g.us" })).status, "wrong-chat");
  assert.strictEqual((await press(ctx, id.slice(0, -1) + (id.endsWith("a") ? "b" : "a"))).status, "forged");
  assert.strictEqual((await press(ctx, "garbage")).status, "invalid");
  assert.strictEqual((await press(ctx, id, { msgId: "DUP1" })).status, "ok");
  assert.strictEqual((await press(ctx, id, { msgId: "DUP1" })).status, "duplicate");
});

test("another account's engine cannot use this account's buttons", async () => {
  const a = fresh();
  await openMenu(a);
  const id = idOf(lastView(a), "الألعاب");
  const b = fresh();
  await openMenu(b);
  const result = await press(b, id);
  assert.ok(["forged", "invalid"].includes(result.status));
});

test("expiry: sessions expire, notify once, and sweeper cleans memory", async () => {
  const ctx = fresh();
  await openMenu(ctx);
  const id = idOf(lastView(ctx), "الألعاب");
  ctx.clock.advance(5 * 60 * 1000 + 1);
  const r = await press(ctx, id);
  assert.strictEqual(r.status, "expired");
  assert.strictEqual(ctx.sock.messages.filter((m) => String(m.content.text).includes("انتهت")).length, 1);
  assert.strictEqual((await press(ctx, id)).status, "expired");
  assert.strictEqual(ctx.sock.messages.filter((m) => String(m.content.text).includes("انتهت")).length, 1);

  const c2 = fresh();
  await openMenu(c2);
  c2.engine.setPending({ chatId: CHAT, ids: [OWNER_JID], command: "اكس" });
  c2.engine.seenPress("X1");
  c2.clock.advance(6 * 60 * 1000);
  await c2.engine.sweep();
  assert.deepStrictEqual(c2.engine.stats(), { sessions: 0, seen: 0, pending: 0, notified: 0 });
});

test("permission is re-checked on every press (privilege drop after menu opened)", async () => {
  const ctx = fresh();
  await openMenu(ctx, OWNER);
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "أوامر المالك"), { perm: OWNER });
  let v = lastView(ctx);
  ctx.clock.advance(1000);
  await press(ctx, idOf(v, "قفل"), { perm: OWNER });
  v = lastView(ctx);
  const runId = idOf(v, "تنفيذ");
  ctx.clock.advance(1000);
  const r = await press(ctx, runId, { perm: USER });
  assert.strictEqual(r.status, "denied");
  assert.strictEqual(ctx.sock.emitted.length, 0);
});

test("sensitive command needs confirmation, then injects as the presser", async () => {
  const ctx = fresh();
  await openMenu(ctx, OWNER);
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "أوامر المالك"), { perm: OWNER });
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "قفل"), { perm: OWNER });
  ctx.clock.advance(1000);
  assert.strictEqual((await press(ctx, idOf(lastView(ctx), "تنفيذ"), { perm: OWNER })).status, "confirm");
  assert.strictEqual(ctx.sock.emitted.length, 0);
  ctx.clock.advance(1000);
  assert.strictEqual((await press(ctx, idOf(lastView(ctx), "تأكيد"), { perm: OWNER })).status, "ok");
  assert.strictEqual(ctx.sock.emitted.length, 1);
  const m = ctx.sock.emitted[0].payload.messages[0];
  assert.strictEqual(ctx.sock.emitted[0].name, "messages.upsert");
  assert.strictEqual(m.message.conversation, ".قفل");
  assert.strictEqual(m.key.participant, OWNER_JID);
  assert.strictEqual(m.key.remoteJid, CHAT);
  assert.strictEqual(m.__astaButton, true);
  assert.ok(/^ASTABTN/.test(m.key.id));
  assert.strictEqual(ctx.engine.stats().sessions, 0);
});

test("commands needing input: prompt, capture, mention context kept, cancel, expiry, real commands pass", async () => {
  const ctx = fresh();
  await openMenu(ctx);
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "الألعاب"));
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "اكس"));
  ctx.clock.advance(1000);
  assert.strictEqual((await press(ctx, idOf(lastView(ctx), "إدخال"))).status, "input");
  assert.strictEqual(ctx.engine.stats().pending, 1);
  assert.ok(ctx.engine.hasActivity(CHAT));

  const typed = userMsg(OWNER_JID, "T1");
  typed.message = { extendedTextMessage: { text: "@صديقي", contextInfo: { mentionedJid: [OTHER_JID] } } };
  const out = await ctx.engine.handleText({ sock: ctx.sock, msg: typed, chatId: CHAT, ids: idsFromMessage(typed), text: "@صديقي", perm: USER });
  assert.strictEqual(out.consumed, true);
  const m = ctx.sock.emitted[0].payload.messages[0];
  assert.strictEqual(m.message.extendedTextMessage.text, ".اكس @صديقي");
  assert.deepStrictEqual(m.message.extendedTextMessage.contextInfo.mentionedJid, [OTHER_JID]);
  assert.strictEqual(ctx.engine.stats().pending, 0);

  ctx.engine.setPending({ chatId: CHAT, ids: [OWNER_JID], command: "اكس" });
  const cancel = await ctx.engine.handleText({ sock: ctx.sock, msg: userMsg(), chatId: CHAT, ids: [idsOf([OWNER_JID])[0]], text: "إلغاء", perm: USER });
  assert.strictEqual(cancel.status, "cancelled");

  ctx.engine.setPending({ chatId: CHAT, ids: [OWNER_JID], command: "اكس" });
  const realCmd = await ctx.engine.handleText({ sock: ctx.sock, msg: userMsg(), chatId: CHAT, ids: idsOf([OWNER_JID]), text: ".ستيكر", perm: USER });
  assert.strictEqual(realCmd.consumed, false);
  assert.strictEqual(ctx.engine.stats().pending, 0);

  ctx.engine.setPending({ chatId: CHAT, ids: [OWNER_JID], command: "اكس" });
  ctx.clock.advance(91 * 1000);
  const late = await ctx.engine.handleText({ sock: ctx.sock, msg: userMsg(), chatId: CHAT, ids: idsOf([OWNER_JID]), text: "@x", perm: USER });
  assert.strictEqual(late.consumed, false);

  ctx.engine.setPending({ chatId: CHAT, ids: [OTHER_JID], command: "اكس" });
  const stranger = await ctx.engine.handleText({ sock: ctx.sock, msg: userMsg(), chatId: CHAT, ids: idsOf([OWNER_JID]), text: "@x", perm: USER });
  assert.strictEqual(stranger.consumed, false);
});

test("input prompt is refused when the command is not allowed for the presser", async () => {
  const ctx = fresh();
  ctx.engine.setPending({ chatId: CHAT, ids: [OWNER_JID], command: "قفل" });
  const out = await ctx.engine.handleText({ sock: ctx.sock, msg: userMsg(), chatId: CHAT, ids: idsOf([OWNER_JID]), text: "x", perm: USER });
  assert.strictEqual(out.status, "denied");
  assert.strictEqual(ctx.sock.emitted.length, 0);
});

test("fallback: native failure downgrades the chat to numbered text and numbers work", async () => {
  const ctx = fresh({ failNative: true });
  await openMenu(ctx);
  const v = lastView(ctx);
  assert.strictEqual(v.type, "text");
  assert.strictEqual(ctx.transport.modeFor(CHAT), "text");
  assert.ok(/\*1\.\*/.test(v.text) && v.text.includes("اكتب رقم الخيار"));
  assert.ok(ctx.engine.hasActivity(CHAT));

  const msg = userMsg(OWNER_JID, "NUM1");
  const stranger = await ctx.engine.handleText({ sock: ctx.sock, msg: userMsg(OTHER_JID), chatId: CHAT, ids: idsOf([OTHER_JID]), text: "1", perm: USER });
  assert.strictEqual(stranger.consumed, false);
  const mine = await ctx.engine.handleText({ sock: ctx.sock, msg, chatId: CHAT, ids: idsOf([OWNER_JID]), text: "1", perm: USER });
  assert.strictEqual(mine.consumed, true);
  assert.ok(lastView(ctx).text.length > 0);
  const out = await ctx.engine.handleText({ sock: ctx.sock, msg, chatId: CHAT, ids: idsOf([OWNER_JID]), text: "99", perm: USER });
  assert.strictEqual(out.consumed, false);
});

test("concurrency: busy lock and throttle stop repeated execution", async () => {
  const ctx = fresh();
  await openMenu(ctx);
  const id = idOf(lastView(ctx), "الألعاب");
  const [a, b] = await Promise.all([press(ctx, id, { msgId: "C1" }), press(ctx, id, { msgId: "C2" })]);
  const statuses = [a.status, b.status];
  assert.strictEqual(statuses.filter((x) => x === "ok").length, 1);
  assert.ok(statuses.some((x) => x === "busy" || x === "throttled"));
  assert.strictEqual(ctx.engine.stats().sessions, 1);
});

test("one menu per user per chat, many users isolated, cap enforced", async () => {
  const ctx = fresh();
  await openMenu(ctx, USER, OWNER_JID);
  await openMenu(ctx, USER, OWNER_JID);
  assert.strictEqual(ctx.engine.stats().sessions, 1);
  await openMenu(ctx, USER, OTHER_JID);
  assert.strictEqual(ctx.engine.stats().sessions, 2);

  const small = new ButtonsEngine({ transport: makeTransport(), startSweeper: false, options: { maxSessions: 3 } });
  registerCatalog(small, { menuData: makeMenuData() });
  const sock = makeSock();
  for (let i = 0; i < 6; i++) {
    const jid = `20100000${1000 + i}@s.whatsapp.net`;
    const msg = userMsg(jid, `Q${i}`);
    await small.openMenu({ sock, msg, chatId: CHAT, ids: idsFromMessage(msg, sock), perm: USER });
  }
  assert.ok(small.stats().sessions <= 3);
});

test("game keyboard: owners only, turn enforcement, injection, replacement, cleanup", async () => {
  const ctx = fresh();
  const board = Array(9).fill(null);
  const spec = () => xoLikeSpec(board, false, [OWNER_JID, OTHER_JID], [OWNER_JID]);
  await ctx.engine.gameKeyboard(ctx.sock, CHAT, spec());
  let v = lastView(ctx);
  const cellRows = v.view.list.sections[0].rows;
  assert.strictEqual(cellRows.length, 9);
  assert.ok(v.view.quick.length <= 3);
  const cell5 = cellRows.find((r) => r.label.includes("خانة 5")).id;

  assert.strictEqual((await press(ctx, cell5, { jid: "201000000777@s.whatsapp.net" })).status, "forbidden");
  ctx.clock.advance(1000);
  assert.strictEqual((await press(ctx, cell5, { jid: OTHER_JID })).status, "not-turn");
  assert.strictEqual(ctx.sock.emitted.length, 0);
  ctx.clock.advance(1000);
  assert.strictEqual((await press(ctx, cell5, { jid: OWNER_JID })).status, "ok");
  const m = ctx.sock.emitted[0].payload.messages[0];
  assert.strictEqual(m.message.conversation, "5");
  assert.strictEqual(m.key.participant, OWNER_JID);
  assert.strictEqual(ctx.engine.stats().sessions, 1);

  board[4] = "❎";
  await ctx.engine.gameKeyboard(ctx.sock, CHAT, xoLikeSpec(board, false, [OWNER_JID, OTHER_JID], [OTHER_JID]));
  assert.strictEqual(ctx.engine.stats().sessions, 1);
  assert.strictEqual(lastView(ctx).view.list.sections[0].rows.length, 8);

  await ctx.engine.closeGame(ctx.sock, CHAT, "xo-like");
  assert.strictEqual(ctx.engine.stats().sessions, 0);
});

test("game keyboard: stale keyboard cannot be used after a newer one was sent", async () => {
  const ctx = fresh();
  const board = Array(9).fill(null);
  const mk = () => xoLikeSpec(board, false, [OWNER_JID], [OWNER_JID]);
  await ctx.engine.gameKeyboard(ctx.sock, CHAT, mk());
  const oldId = lastView(ctx).view.list.sections[0].rows[0].id;
  const oldMsgKey = lastView(ctx).key.id;
  await ctx.engine.gameKeyboard(ctx.sock, CHAT, mk());
  ctx.clock.advance(1000);
  const r = await press(ctx, oldId, { quotedId: oldMsgKey });
  assert.ok(["expired", "stale"].includes(r.status));
  assert.deepStrictEqual(ctx.transport.removed, []);
  assert.strictEqual(ctx.sock.emitted.length, 0);
});

test("game keyboard is skipped in text mode (original text game keeps working)", async () => {
  const ctx = fresh();
  ctx.transport.setMode(CHAT, "text");
  const out = await ctx.engine.gameKeyboard(ctx.sock, CHAT, rpsKeyboard({ owners: [OWNER_JID] }));
  assert.strictEqual(out, null);
  assert.strictEqual(ctx.transport.sent.length, 0);
});

test("rps / akinator keyboards run commands through the normal pipeline", async () => {
  const ctx = fresh();
  await ctx.engine.gameKeyboard(ctx.sock, CHAT, rpsKeyboard({ owners: [OWNER_JID] }));
  ctx.clock.advance(1000);
  const v = lastView(ctx);
  const r = await press(ctx, idOf(v, "مقص"), { perm: USER });
  assert.strictEqual(r.status, "ok");
  assert.strictEqual(ctx.sock.emitted[0].payload.messages[0].message.conversation, ".حجر مقص");
  assert.strictEqual(ctx.engine.stats().sessions, 1);
  const stranger = await press(ctx, idOf(v, "ورقة"), { perm: USER, jid: OTHER_JID });
  assert.strictEqual(stranger.status, "forbidden");
  assert.strictEqual(gameIdFor("rps", [OWNER_JID]), `rps:${OWNER_JID}`);

  const spec = akinatorQuestionKeyboard({ owners: [OWNER_JID], step: 0, question: "هل شخصيتك حقيقية؟" });
  assert.strictEqual(spec.options.length, 5);
  assert.ok(spec.controls.length <= 3);
});

test("catalog keeps working for future plugins (unknown category appears automatically)", async () => {
  const list = [...handlers(), { command: "جديد", category: "ميزة_جديدة", description: "x", elite: "off", lock: "off", dev: "off" }];
  const md = makeMenuData(list);
  const sections = buildSections(md, USER);
  assert.ok(sections.some((s) => s.name === "ميزة_جديدة"));
  assert.ok(sections.find((s) => s.name === "ميزة_جديدة").handlers.some((h) => h.command === "جديد"));
});

test("needsInput reads usage metadata", () => {
  assert.strictEqual(needsInput({ usage: "اكس [@منشن | بوت]" }), true);
  assert.strictEqual(needsInput({ usage: "حجر <حجر / ورقة / مقص>" }), true);
  assert.strictEqual(needsInput({ usage: "" }), false);
  assert.strictEqual(needsInput({}), false);
});

test("games: guess candidates stay inside range and never exceed 6", () => {
  for (const [lo, hi] of [[1, 100], [40, 60], [7, 9], [50, 50]]) {
    const c = guessCandidates(lo, hi);
    assert.ok(c.length >= 1 && c.length <= 6);
    assert.ok(c.every((n) => n >= lo && n <= hi));
  }
  assert.deepStrictEqual(guessCandidates(5, 3), []);
  assert.ok(guessKeyboard({ owners: [OWNER_JID], lo: 1, hi: 100 }).options.length <= 6);
});

test("games: math choices include the right answer exactly once with 4 unique options", () => {
  for (let i = 0; i < 200; i++) {
    const answer = String(Math.floor(Math.random() * 90));
    const c = mathChoices(answer);
    assert.strictEqual(c.length, 4);
    assert.strictEqual(new Set(c).size, 4);
    assert.strictEqual(c.filter((x) => x === answer).length, 1);
  }
  assert.deepStrictEqual(mathChoices("abc"), []);
  const k = mathQuestionKeyboard({ owners: [OWNER_JID], question: "2 + 2", choices: ["4", "5", "6", "7"] });
  assert.strictEqual(k.options.length, 4);
});

test("games: every game keyboard compiles within WhatsApp row/button limits", async () => {
  const ctx = fresh();
  const specs = [
    xoLikeSpec(Array(9).fill(null), false, [OWNER_JID], [OWNER_JID]),
    xoLikeSpec(Array(9).fill("❎"), true, [OWNER_JID]),
    guessKeyboard({ owners: [OWNER_JID], lo: 1, hi: 100 }),
    mathQuestionKeyboard({ owners: [OWNER_JID], question: "1+1", choices: ["1", "2", "3", "4"] }),
    akinatorQuestionKeyboard({ owners: [OWNER_JID], step: 3, question: "؟" }),
    rpsKeyboard({ owners: [OWNER_JID] }),
  ];
  for (const spec of specs) {
    await ctx.engine.gameKeyboard(ctx.sock, CHAT, spec);
    const view = lastView(ctx).view;
    const rows = (view.list?.sections || []).flatMap((s) => s.rows);
    assert.ok(rows.length <= 10, `${spec.gameId} rows ${rows.length}`);
    assert.ok(view.quick.length <= 3, `${spec.gameId} quick ${view.quick.length}`);
    assert.ok(view.quick.every((q) => Array.from(q.label).length <= 20));
    assert.ok(rows.every((r) => Array.from(r.label).length <= 24));
  }
});

test("transport: extractPress understands native flow, list, buttons, template and rejects junk", () => {
  const native = { interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: JSON.stringify({ id: "ab.x" }) }, contextInfo: { stanzaId: "Q1" } } };
  assert.deepStrictEqual(extractPress(native), { id: "ab.x", quotedId: "Q1", via: "native" });
  assert.strictEqual(extractPress({ ephemeralMessage: { message: native } }).id, "ab.x");
  assert.strictEqual(extractPress({ viewOnceMessage: { message: native } }).id, "ab.x");
  assert.strictEqual(extractPress({ listResponseMessage: { singleSelectReply: { selectedRowId: "r1" } } }).id, "r1");
  assert.strictEqual(extractPress({ buttonsResponseMessage: { selectedButtonId: "b1" } }).id, "b1");
  assert.strictEqual(extractPress({ templateButtonReplyMessage: { selectedId: "t1" } }).id, "t1");
  assert.strictEqual(extractPress({ interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: "{bad" } } }), null);
  assert.strictEqual(extractPress({ interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: JSON.stringify({ id: 5 }) } } }), null);
  assert.strictEqual(extractPress({ conversation: "hi" }), null);
  assert.strictEqual(extractPress(null), null);
});

test("transport: native message uses interactive native-flow with business nodes and no fake text buttons", async () => {
  const relayed = [];
  const generated = [];
  const fakeBaileys = {
    proto: { Message: { InteractiveMessage: { create: (x) => x } } },
    generateWAMessageFromContent: (jid, content, opts) => {
      generated.push({ jid, content, opts });
      return { key: { id: "GEN1", remoteJid: jid }, message: content };
    },
  };
  const transport = createTransport({ loadBaileys: async () => fakeBaileys });
  const sock = { user: { id: "1:1@s.whatsapp.net" }, relayMessage: async (jid, message, opts) => relayed.push({ jid, message, opts }) };
  const view = {
    text: "t",
    footer: "f",
    quick: [{ label: "A", id: "ab.1" }],
    list: { title: "📋", sections: [{ title: "s", rows: [{ label: "r", description: "d", id: "ab.2" }] }] },
  };
  await transport.sendNative(sock, CHAT, view, {});
  const inter = relayed[0].message.viewOnceMessage.message.interactiveMessage;
  assert.deepStrictEqual(inter.nativeFlowMessage.buttons.map((b) => b.name), ["quick_reply", "single_select"]);
  assert.strictEqual(JSON.parse(inter.nativeFlowMessage.buttons[0].buttonParamsJson).id, "ab.1");
  assert.strictEqual(JSON.parse(inter.nativeFlowMessage.buttons[1].buttonParamsJson).sections[0].rows[0].id, "ab.2");
  assert.strictEqual(relayed[0].opts.additionalNodes[0].tag, "biz");
  assert.strictEqual(relayed[0].opts.additionalNodes.length, 1);
  await transport.sendNative(sock, "201000000009@s.whatsapp.net", view, {});
  assert.strictEqual(relayed[1].opts.additionalNodes.some((n) => n.tag === "bot"), true);
  await assert.rejects(() => transport.sendNative(sock, CHAT, { text: "x", quick: [], list: null }, {}), /no_buttons/);
});

test("transport: chat mode switching and deletion helper", async () => {
  const t = createTransport({ loadBaileys: async () => ({}) });
  assert.strictEqual(t.modeFor("a"), "native");
  t.setMode("a", "text");
  assert.strictEqual(t.modeFor("a"), "text");
  t.setMode("a", "native");
  assert.strictEqual(t.modeFor("a"), "native");
  t.forceText("b");
  assert.strictEqual(t.modeFor("b"), "text");
  const calls = [];
  assert.strictEqual(await t.remove({ sendMessage: async (...a) => calls.push(a) }, "a", { id: "K" }), true);
  assert.strictEqual(await t.remove({ sendMessage: async () => { throw new Error("x"); } }, "a", { id: "K" }), false);
  assert.strictEqual(await t.remove({}, "a", null), false);
});

test("identity: group participant, private chat, fromMe", () => {
  const sock = { user: { id: "999999999999:5@s.whatsapp.net", lid: "888888888888:5@lid" } };
  assert.deepStrictEqual(idsFromMessage({ key: { remoteJid: CHAT, participant: "201000000001@s.whatsapp.net" } }, sock), ["201000000001"]);
  assert.deepStrictEqual(idsFromMessage({ key: { remoteJid: "201000000003@s.whatsapp.net" } }, sock), ["201000000003"]);
  assert.deepStrictEqual(idsFromMessage({ key: { remoteJid: CHAT, fromMe: true } }, sock), ["999999999999", "888888888888"]);
  assert.deepStrictEqual(idsFromMessage({ key: { remoteJid: CHAT, participant: "5@lid", participantAlt: "201000000001@s.whatsapp.net" } }, sock), ["201000000001"]);
});


test("professional menu: new header format with buttons only for categories and commands", async () => {
  const ctx = fresh();
  await openMenu(ctx);
  const v = lastView(ctx).view;
  assert.ok(v.text.includes("𝑨𝑺𝑻𝑨 𝑩𝑶𝑻") && v.text.includes("نوع البوت") && v.text.includes("اسم البوت") && v.text.includes("الرتبة"));
  assert.ok(v.text.includes("إجمالي عدد الأوامر") && v.text.includes("اختر من الأزرار"));
  assert.ok(!/\*1\* ⟫/.test(v.text));
  assert.ok(v.list.sections[0].rows.length >= 3);
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "الألعاب"));
  const section = lastView(ctx).view;
  assert.ok(section.text.includes("📂 *الفئة:*") && section.text.includes("𝑲𝒉𝒂𝒍𝒊𝒅"));
  assert.ok(!section.text.includes("╰ لعبة XO"));
  assert.ok(section.text.length < 3600);
});

test("the engine never deletes messages (navigation, close, replace, expiry, sweep)", async () => {
  const ctx = fresh();
  await openMenu(ctx);
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "الألعاب"));
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "الرئيسية"));
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "إغلاق"));
  await openMenu(ctx);
  await openMenu(ctx);
  ctx.clock.advance(6 * 60 * 1000);
  await ctx.engine.sweep();
  assert.deepStrictEqual(ctx.transport.removed, []);
  assert.ok(!ctx.sock.messages.some((m) => m.content.delete));
});

test("old (non-latest) message buttons are refused politely, once", async () => {
  const ctx = fresh();
  await openMenu(ctx);
  const first = lastView(ctx);
  const oldId = idOf(first, "الألعاب");
  ctx.clock.advance(1000);
  await press(ctx, oldId, { msgId: "A1" });
  ctx.clock.advance(1000);
  const r1 = await press(ctx, oldId, { msgId: "A2", quotedId: first.key.id });
  assert.strictEqual(r1.status, "stale");
  assert.strictEqual(ctx.sock.messages.filter((m) => String(m.content.text || "").includes("رسالة قديمة")).length, 1);
  const r2 = await press(ctx, oldId, { msgId: "A3", quotedId: first.key.id });
  assert.strictEqual(r2.status, "stale");
  assert.strictEqual(ctx.sock.messages.filter((m) => String(m.content.text || "").includes("رسالة قديمة")).length, 1);
});

test("card: attached only to menu sessions, channel button on the main screen, link in text fallback", async () => {
  const ctx = fresh({ withCard: true });
  await openMenu(ctx, USER, OWNER_JID, true);
  const v = lastView(ctx).view;
  assert.deepStrictEqual(v.card, CARD);
  assert.strictEqual(v.cta.url, "https://whatsapp.com/channel/abc123");

  const plain = fresh({ withCard: true });
  await openMenu(plain, USER, OWNER_JID, false);
  assert.strictEqual(lastView(plain).view.card, null);
  assert.strictEqual(lastView(plain).view.cta, null);

  const fallback = fresh({ withCard: true, failNative: true });
  await openMenu(fallback, USER, OWNER_JID, true);
  assert.ok(lastView(fallback).text.includes("https://whatsapp.com/channel/abc123"));

  await ctx.engine.gameKeyboard(ctx.sock, CHAT, rpsKeyboard({ owners: [OWNER_JID] }));
  assert.strictEqual(lastView(ctx).view.card, null);
});

test("card.js: channel settings are validated and the card is built from asta files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-card-"));
  fs.mkdirSync(path.join(dir, "asta"));
  fs.writeFileSync(path.join(dir, "asta", "image.jpeg"), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(dir, "asta", "config.js"), "export default { astaInfo: { name: 'Bot', description: 'D', media: true, verification: false }, other: 1 };");
  fs.writeFileSync(path.join(dir, "asta", "channel.json"), JSON.stringify({ jid: "120363000000000000@newsletter", name: "قناة", url: "https://whatsapp.com/channel/xyz" }));
  const card = buildCard({ cwd: dir, env: {} });
  assert.strictEqual(card.externalAdReply.title, "Bot");
  assert.deepStrictEqual([...card.externalAdReply.thumbnail], [1, 2, 3]);
  assert.strictEqual(card.quoted, undefined);
  assert.strictEqual(card.forwardedNewsletterMessageInfo.newsletterJid, "120363000000000000@newsletter");
  assert.strictEqual(card.cta.url, "https://whatsapp.com/channel/xyz");

  const bad = loadChannel(dir, { ASTA_CHANNEL_JID: "javascript:alert(1)", ASTA_CHANNEL_URL: "http://evil.example/x" });
  assert.strictEqual(bad.jid, "120363000000000000@newsletter");
  fs.writeFileSync(path.join(dir, "asta", "channel.json"), JSON.stringify({ jid: "nope", url: "https://evil.example/x" }));
  const none = loadChannel(dir, {});
  assert.deepStrictEqual({ jid: none.jid, url: none.url }, { jid: "", url: "" });
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "asta-card-empty-"));
  assert.ok(buildCard({ cwd: empty, env: {} }).quoted);
});

test("transport: card becomes contextInfo (ad card, channel forward, manual quote) and cta_url button", async () => {
  const relayed = [];
  const fakeBaileys = {
    proto: { Message: { InteractiveMessage: { create: (x) => x } } },
    generateWAMessageFromContent: (jid, content, opts) => ({ key: { id: "G1", remoteJid: jid }, message: content, opts }),
  };
  const transport = createTransport({ loadBaileys: async () => fakeBaileys });
  const sock = { user: { id: "1:1@s.whatsapp.net" }, relayMessage: async (jid, message, opts) => relayed.push({ jid, message, opts }) };
  const card = {
    externalAdReply: { title: "T", body: "B", mediaType: 1 },
    forwardedNewsletterMessageInfo: { newsletterJid: "1@newsletter", newsletterName: "N", serverMessageId: -1 },
    quoted: { key: { fromMe: false, participant: "0@s.whatsapp.net", remoteJid: "0@s.whatsapp.net" }, message: { conversation: "x" } },
  };
  const view = { text: "t", footer: "", quick: [{ label: "A", id: "ab.1" }], list: null, cta: { label: "📢", url: "https://whatsapp.com/channel/abc" }, card };
  await transport.sendNative(sock, CHAT, view, { quoted: { key: { id: "Q", participant: OWNER_JID }, message: { conversation: "q" } } });
  const inter = relayed[0].message.viewOnceMessage.message.interactiveMessage;
  assert.deepStrictEqual(inter.nativeFlowMessage.buttons.map((b) => b.name), ["quick_reply", "cta_url"]);
  assert.strictEqual(JSON.parse(inter.nativeFlowMessage.buttons[1].buttonParamsJson).url, "https://whatsapp.com/channel/abc");
  assert.strictEqual(inter.contextInfo.externalAdReply.title, "T");
  assert.strictEqual(inter.contextInfo.isForwarded, true);
  assert.strictEqual(inter.contextInfo.forwardedNewsletterMessageInfo.newsletterJid, "1@newsletter");
  assert.strictEqual(inter.contextInfo.participant, "0@s.whatsapp.net");
  assert.strictEqual(inter.contextInfo.quotedMessage.conversation, "x");

  await transport.sendNative(sock, CHAT, { text: "t", footer: "", quick: [{ label: "A", id: "ab.1" }], list: null }, { quoted: { key: { id: "Q", participant: OWNER_JID }, message: { conversation: "q" } } });
  const plain = relayed[1].message.viewOnceMessage.message.interactiveMessage;
  assert.strictEqual(plain.contextInfo.stanzaId, "Q");
  assert.strictEqual(plain.contextInfo.participant, OWNER_JID);
});

test("XO has no buttons: no launcher and a normal input flow in the menu", async () => {
  assert.strictEqual(launchers["اكس"], undefined);
  const ctx = fresh();
  await openMenu(ctx);
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "الألعاب"));
  ctx.clock.advance(1000);
  await press(ctx, idOf(lastView(ctx), "اكس"));
  const v = lastView(ctx).view;
  assert.strictEqual(v.quick[0].label.includes("إدخال"), true);
  ctx.clock.advance(1000);
  await press(ctx, v.quick[0].id);
  const typed = userMsg(OWNER_JID, "TX");
  const out = await ctx.engine.handleText({ sock: ctx.sock, msg: typed, chatId: CHAT, ids: idsOf([OWNER_JID]), text: "بوت", perm: USER });
  assert.strictEqual(out.consumed, true);
  assert.strictEqual(ctx.sock.emitted[0].payload.messages[0].message.conversation, ".اكس بوت");
});

test("channel jid is resolved once from the invite link and saved", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-chan-"));
  fs.mkdirSync(path.join(dir, "asta"));
  fs.writeFileSync(path.join(dir, "asta", "channel.json"), JSON.stringify({ url: "https://whatsapp.com/channel/0029VbDWluYJJhzW8sTiof28" }));
  let calls = 0;
  const sock = { newsletterMetadata: async (type, key) => { calls++; assert.strictEqual(type, "invite"); assert.strictEqual(key, "0029VbDWluYJJhzW8sTiof28"); return { id: "120363111111111111@newsletter", name: "قناة" }; } };
  assert.strictEqual(await resolveChannelJid(sock, { cwd: dir, env: {} }), "120363111111111111@newsletter");
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "asta", "channel.json"), "utf8"));
  assert.strictEqual(saved.jid, "120363111111111111@newsletter");
  assert.strictEqual(saved.url, "https://whatsapp.com/channel/0029VbDWluYJJhzW8sTiof28");
  assert.strictEqual(await resolveChannelJid(sock, { cwd: dir, env: {} }), null);
  assert.strictEqual(calls, 1);
  assert.strictEqual(buildCard({ cwd: dir, env: {} }).forwardedNewsletterMessageInfo.newsletterJid, "120363111111111111@newsletter");
});

for (const { name, fn } of queue) {
  try {
    await fn();
    console.log(`PASS - ${name}`);
    passed++;
  } catch (e) {
    console.log(`FAIL - ${name}: ${e?.stack || e}`);
    failed++;
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
