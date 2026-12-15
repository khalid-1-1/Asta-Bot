import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "asta-perm-"));
const dataDir = path.join(tmp, "data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.ASTA_ACCOUNT_DATA_DIR = dataDir;
process.env.DASHBOARD_DATA_DIR = path.join(tmp, "dash-default");
process.env.ASTA_ACCOUNT_ID = "acc_sub1";
process.env.DEV_NUMBERS = "201000000001";
process.env.DEV_LIDS = "";

const DEV = "201000000001";
const BOTNUM = "201099999999";
const OWNER_USER = "201000000002";
const ELITE_USER = "201000000003";
const DYN_OWNER = "201000000004";
const PLAIN = "201000000005";
const PLAIN2 = "201000000006";
const LID = (n) => `9${n}@lid`;
const PN = (n) => `${n}@s.whatsapp.net`;
const GROUP = "120363000000000001@g.us";

fs.writeFileSync(path.join(dataDir, "owner-pro.json"), JSON.stringify({ jids: [PN(DYN_OWNER)], lids: [LID(DYN_OWNER)] }));
fs.writeFileSync(path.join(dataDir, "elite-pro.json"), JSON.stringify({ jids: [PN(ELITE_USER)], lids: [LID(ELITE_USER)], twice: {} }));

const permissions = (await import("../handlers/permissions.js")).default;
const { LEVELS } = permissions;
const elitePro = (await import("../handlers/elite-pro.js")).default;
const { createBotOwnerStore, getBotOwnerStore } = await import("../handlers/bot-owner.js");
const { clearIdentityCache } = await import("../handlers/identity.js");

const lidMap = new Map();
for (const n of [DEV, OWNER_USER, ELITE_USER, DYN_OWNER, PLAIN, PLAIN2, BOTNUM]) lidMap.set(LID(n), PN(n));

function makeSock({ participants = [], mapping = true } = {}) {
  const sent = [];
  const sock = {
    user: { id: `${BOTNUM}:5@s.whatsapp.net`, lid: LID(BOTNUM) },
    sent,
    sendMessage: async (jid, content, opts) => { sent.push({ jid, content, opts }); return { key: { id: "x" } }; },
    groupMetadata: async () => ({ participants }),
    onWhatsApp: async (id) => [{ jid: id, exists: true }],
    isElite: async ({ id }) => elitePro.isElite({ sock, id }),
    signalRepository: mapping ? {
      lidMapping: {
        getPNForLID: async (lid) => lidMap.get(lid) || null,
        getLIDForPN: async (pn) => [...lidMap.entries()].find(([, v]) => v === pn)?.[0] || null,
      },
    } : {},
  };
  return sock;
}

const groupParticipants = [DEV, OWNER_USER, ELITE_USER, DYN_OWNER, PLAIN, PLAIN2, BOTNUM].map((n) => ({ id: LID(n), phoneNumber: PN(n), admin: n === BOTNUM ? "admin" : null }));

function msgFrom(n, { asLid = false, group = true, fromMe = false, extra = {} } = {}) {
  const jid = asLid ? LID(n) : PN(n);
  return {
    key: { remoteJid: group ? GROUP : jid, participant: group ? jid : undefined, fromMe },
    sender: { pn: PN(n), lid: asLid ? LID(n) : null },
    message: { extendedTextMessage: { text: "x", contextInfo: {} } },
    ...extra,
  };
}

test.beforeEach(() => {
  clearIdentityCache();
  getBotOwnerStore().clear({ by: "test" });
});

test("ranks: developer, designated bot owner, owner, elite, user", async () => {
  const sock = makeSock({ participants: groupParticipants });
  getBotOwnerStore().set({ pn: PN(OWNER_USER), by: "t" });
  assert.equal(await permissions.getSenderLevel({ sock, msg: msgFrom(DEV) }), LEVELS.DEVELOPER);
  assert.equal(await permissions.getSenderLevel({ sock, msg: msgFrom(OWNER_USER, { asLid: true }) }), LEVELS.BOT_OWNER);
  assert.equal(await permissions.getSenderLevel({ sock, msg: msgFrom(DYN_OWNER, { asLid: true }) }), LEVELS.OWNER);
  assert.equal(await permissions.getSenderLevel({ sock, msg: msgFrom(ELITE_USER, { asLid: true }) }), LEVELS.ELITE);
  assert.equal(await permissions.getSenderLevel({ sock, msg: msgFrom(PLAIN, { asLid: true }) }), LEVELS.USER);
});

test("developer appearing only as LID is still recognised as developer (group mapping, no lidMapping)", async () => {
  const sock = makeSock({ participants: groupParticipants, mapping: false });
  const level = await permissions.getSenderLevel({ sock, msg: msgFrom(DEV, { asLid: true }) });
  assert.equal(level, LEVELS.DEVELOPER);
});

test("punish: higher rank only, never self, never the bot, never equal rank", async () => {
  const sock = makeSock({ participants: groupParticipants });
  const asDev = msgFrom(DEV);
  assert.equal((await permissions.canPunish({ sock, msg: asDev, targetId: LID(PLAIN) })).allowed, true);
  assert.equal((await permissions.canPunish({ sock, msg: asDev, targetId: LID(DEV) })).reason, "target_is_self");
  assert.equal((await permissions.canPunish({ sock, msg: asDev, targetId: LID(BOTNUM) })).reason, "target_is_bot");
  const asElite = msgFrom(ELITE_USER, { asLid: true });
  assert.equal((await permissions.canPunish({ sock, msg: asElite, targetId: LID(PLAIN) })).allowed, true);
  assert.equal((await permissions.canPunish({ sock, msg: asElite, targetId: LID(DEV) })).allowed, false);
  assert.equal((await permissions.canPunish({ sock, msg: asElite, targetId: PN(DYN_OWNER) })).allowed, false);
  assert.equal((await permissions.canPunish({ sock, msg: asElite, targetId: LID(ELITE_USER) })).allowed, false);
  const asPlain = msgFrom(PLAIN, { asLid: true });
  assert.equal((await permissions.canPunish({ sock, msg: asPlain, targetId: LID(PLAIN2) })).allowed, false);
});

test("punish: bot owner cannot punish developer, developer cannot punish another developer by PN or LID form", async () => {
  const sock = makeSock({ participants: groupParticipants });
  getBotOwnerStore().set({ pn: PN(OWNER_USER), by: "t" });
  const asBotOwner = msgFrom(OWNER_USER, { asLid: true });
  assert.equal((await permissions.canPunish({ sock, msg: asBotOwner, targetId: PN(DEV) })).allowed, false);
  assert.equal((await permissions.canPunish({ sock, msg: asBotOwner, targetId: PN(DYN_OWNER) })).allowed, true);
  const asDev = msgFrom(DEV, { asLid: true });
  assert.equal((await permissions.canPunish({ sock, msg: asDev, targetId: PN(DEV) })).allowed, false);
});

test("punish by number argument cannot bypass: pn typed for a LID-only developer is still protected", async () => {
  const sock = makeSock({ participants: groupParticipants });
  const asElite = msgFrom(ELITE_USER, { asLid: true });
  const verdict = await permissions.canPunish({ sock, msg: asElite, targetId: `${DEV}@s.whatsapp.net` });
  assert.equal(verdict.allowed, false);
});

const mute = (await import("../plugins/جروب/mute.js")).default;
const muteStore = await import("../core/group/muteStore.js");

function muteMsg(fromN, command, { target, asLid = true } = {}) {
  const m = msgFrom(fromN, { asLid });
  m.command = command;
  if (target) m.message.extendedTextMessage.contextInfo = { mentionedJid: [target] };
  return m;
}

test("mute then unmute works for elite even when target arrives in another identity form", async () => {
  const sock = makeSock({ participants: groupParticipants });
  const m1 = muteMsg(ELITE_USER, "كتم", { target: PN(PLAIN) });
  await mute.execute({ sock, msg: m1, args: [] });
  assert.equal(muteStore.isMutedAny(GROUP, [LID(PLAIN)]), true);
  assert.equal(muteStore.isMutedAny(GROUP, [PN(PLAIN)]), true);

  const m2 = muteMsg(ELITE_USER, "فك", { target: LID(PLAIN) });
  await mute.execute({ sock, msg: m2, args: ["الكتم"] });
  assert.equal(muteStore.isMutedAny(GROUP, [LID(PLAIN)]), false);
  assert.equal(muteStore.isMutedAny(GROUP, [PN(PLAIN)]), false);
  assert.match(sock.sent.at(-1).content.text, /تم فك الكتم/);
});

test("unmute works for dynamic owner and bot owner, not only developer", async () => {
  const sock = makeSock({ participants: groupParticipants });
  getBotOwnerStore().set({ pn: PN(OWNER_USER), by: "t" });
  for (const who of [DYN_OWNER, OWNER_USER]) {
    muteStore.setMutedAll(GROUP, [PN(PLAIN)], true);
    await mute.execute({ sock, msg: muteMsg(who, "فك", { target: PN(PLAIN) }), args: ["الكتم"] });
    assert.equal(muteStore.isMutedAny(GROUP, [PN(PLAIN)]), false, `unmute by ${who}`);
  }
});

test("plain user cannot unmute and cannot mute", async () => {
  const sock = makeSock({ participants: groupParticipants });
  muteStore.setMutedAll(GROUP, [PN(PLAIN2)], true);
  await mute.execute({ sock, msg: muteMsg(PLAIN, "فك", { target: PN(PLAIN2) }), args: ["الكتم"] });
  assert.equal(muteStore.isMutedAny(GROUP, [PN(PLAIN2)]), true);
  await mute.execute({ sock, msg: muteMsg(PLAIN, "كتم", { target: PN(ELITE_USER) }), args: [] });
  assert.equal(muteStore.isMutedAny(GROUP, [PN(ELITE_USER)]), false);
  muteStore.setMutedAll(GROUP, [PN(PLAIN2)], false);
});

test("elite cannot unmute someone ranked above elite, and cannot mute developer", async () => {
  const sock = makeSock({ participants: groupParticipants });
  muteStore.setMutedAll(GROUP, [PN(DYN_OWNER)], true);
  await mute.execute({ sock, msg: muteMsg(ELITE_USER, "فك", { target: PN(DYN_OWNER) }), args: ["الكتم"] });
  assert.equal(muteStore.isMutedAny(GROUP, [PN(DYN_OWNER)]), true);
  muteStore.setMutedAll(GROUP, [PN(DYN_OWNER)], false);
  await mute.execute({ sock, msg: muteMsg(ELITE_USER, "كتم", { target: PN(DEV) }), args: [] });
  assert.equal(muteStore.isMutedAny(GROUP, [PN(DEV)]), false);
});

test("developer cannot mute himself or the bot", async () => {
  const sock = makeSock({ participants: groupParticipants });
  await mute.execute({ sock, msg: muteMsg(DEV, "كتم", { target: PN(DEV) }), args: [] });
  await mute.execute({ sock, msg: muteMsg(DEV, "كتم", { target: PN(BOTNUM) }), args: [] });
  assert.equal(muteStore.isMutedAny(GROUP, [PN(DEV), PN(BOTNUM)]), false);
});

test("bot owner store: single owner, challenge confirmation, audit log, wrong actor", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "bo-"));
  const store = createBotOwnerStore({ dir, accountId: "acc_x" });
  assert.equal(store.get(), null);
  const set1 = store.set({ pn: PN(OWNER_USER), by: "a" });
  assert.equal(set1.ok, true);
  assert.equal(store.set({ pn: PN(PLAIN), by: "a" }).reason, "owner_exists");
  assert.equal(store.matches(new Set([OWNER_USER])), true);
  assert.equal(store.matches(new Set([PLAIN])), false);
  const ch = store.createChallenge({ actorDigits: new Set([OWNER_USER]), action: "remove", target: null });
  assert.equal(store.consumeChallenge({ actorDigits: new Set([PLAIN]), code: ch.code }).reason, "wrong_actor");
  assert.equal(store.consumeChallenge({ actorDigits: new Set([OWNER_USER]), code: "000000" }).reason, "invalid_code");
  assert.equal(store.consumeChallenge({ actorDigits: new Set([OWNER_USER]), code: ch.code }).ok, true);
  assert.equal(store.consumeChallenge({ actorDigits: new Set([OWNER_USER]), code: ch.code }).ok, false);
  assert.equal(store.clear({ by: "a" }).ok, true);
  const log = fs.readFileSync(store.auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(log.map((e) => e.action), ["owner_set", "owner_removed"]);
});

test("bot owner store: expired challenge is rejected", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "bo2-"));
  let t = 1_000_000;
  const store = createBotOwnerStore({ dir, accountId: "acc_x", now: () => t });
  const ch = store.createChallenge({ actorDigits: new Set([OWNER_USER]), action: "add", target: { pn: PN(PLAIN) } });
  t += 3 * 60 * 1000;
  assert.equal(store.consumeChallenge({ actorDigits: new Set([OWNER_USER]), code: ch.code }).ok, false);
});

const ownerCmd = (await import("../plugins/المطورين/bot-owner.js")).default;

async function runOwner(sock, fromN, args, opts = {}) {
  const msg = msgFrom(fromN, { asLid: true, fromMe: Boolean(opts.fromMe), group: false });
  msg.key.remoteJid = PN(fromN);
  msg.command = "مالك";
  if (opts.target) msg.message.extendedTextMessage.contextInfo = { mentionedJid: [opts.target] };
  await ownerCmd.execute({ sock, msg, args });
  return sock.sent.at(-1)?.content?.text || "";
}

test("مالك: regular user, elite and owner cannot appoint an owner, but a developer can on any bot", async () => {
  const sock = makeSock({ participants: groupParticipants });
  for (const who of [PLAIN, ELITE_USER, DYN_OWNER]) {
    const out = await runOwner(sock, who, ["اضف"], { target: PN(who) });
    assert.match(out, /غير مصرح/);
  }
  assert.equal(getBotOwnerStore().get(), null);
  const out = await runOwner(sock, DEV, ["اضف"], { target: PN(OWNER_USER) });
  const code = out.match(/مالك تأكيد (\d{6})/)[1];
  assert.match(await runOwner(sock, DEV, ["تأكيد", code]), /تم تعيين/);
  assert.equal(getBotOwnerStore().matches(new Set([OWNER_USER])), true);
  const rm = await runOwner(sock, DEV, ["حذف"]);
  const code2 = rm.match(/مالك تأكيد (\d{6})/)[1];
  assert.match(await runOwner(sock, DEV, ["تأكيد", code2]), /تم حذف/);
});

test("developer manages the owner list (اونر) on a sub bot too", async () => {
  const manage = await permissions.canManageOwners({ sock: makeSock({ participants: groupParticipants }), msg: msgFrom(DEV, { asLid: true }) });
  assert.equal(manage.allowed, true);
  const nope = await permissions.canManageOwners({ sock: makeSock({ participants: groupParticipants }), msg: msgFrom(DYN_OWNER, { asLid: true }) });
  assert.equal(nope.allowed, false);
});

test("mute and unmute refuse to run until the bot is a group admin", async () => {
  const noAdmin = groupParticipants.map((p) => ({ ...p, admin: null }));
  const sock = makeSock({ participants: noAdmin });
  await mute.execute({ sock, msg: muteMsg(ELITE_USER, "كتم", { target: PN(PLAIN) }), args: [] });
  assert.match(sock.sent.at(-1).content.text, /أدمن/);
  assert.equal(muteStore.isMutedAny(GROUP, [PN(PLAIN)]), false);
  muteStore.setMutedAll(GROUP, [PN(PLAIN2)], true);
  await mute.execute({ sock, msg: muteMsg(ELITE_USER, "فك", { target: PN(PLAIN2) }), args: ["الكتم"] });
  assert.match(sock.sent.at(-1).content.text, /أدمن/);
  assert.equal(muteStore.isMutedAny(GROUP, [PN(PLAIN2)]), true);
  muteStore.setMutedAll(GROUP, [PN(PLAIN2)], false);
});

test("مالك: account holder appoints one owner with confirmation; second owner is refused; owner removes with confirmation", async () => {
  const sock = makeSock({ participants: groupParticipants });
  const out1 = await runOwner(sock, BOTNUM, ["اضف"], { fromMe: true, target: PN(OWNER_USER) });
  const code = out1.match(/مالك تأكيد (\d{6})/)[1];
  assert.equal(getBotOwnerStore().get(), null);
  const bad = await runOwner(sock, PLAIN, ["تأكيد", code]);
  assert.match(bad, /غير مصرح/);
  assert.equal(getBotOwnerStore().get(), null);
  const ok = await runOwner(sock, BOTNUM, ["تأكيد", code], { fromMe: true });
  assert.match(ok, /تم تعيين/);
  assert.equal(getBotOwnerStore().matches(new Set([OWNER_USER])), true);

  const second = await runOwner(sock, BOTNUM, ["اضف"], { fromMe: true, target: PN(PLAIN) });
  assert.match(second, /له مالك بالفعل/);

  const out2 = await runOwner(sock, OWNER_USER, ["حذف"]);
  const code2 = out2.match(/مالك تأكيد (\d{6})/)[1];
  const done = await runOwner(sock, OWNER_USER, ["تأكيد", code2]);
  assert.match(done, /تم حذف/);
  assert.equal(getBotOwnerStore().get(), null);
});

test("owner of bot A has no authority on bot B (record bound to account id)", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "bo3-"));
  const a = createBotOwnerStore({ dir, accountId: "acc_a" });
  a.set({ pn: PN(OWNER_USER), by: "t" });
  const b = createBotOwnerStore({ dir, accountId: "acc_b" });
  assert.equal(b.get(), null);
  assert.equal(b.matches(new Set([OWNER_USER])), false);
});

test("canExecute: bot owner commands hidden from owner/elite, developer sees them, lock means owner+", () => {
  const botOwnerCmd = { requiredLevel: "bot_owner", execute() {} };
  const lockCmd = { lock: "on" };
  const eliteCmd = { elite: "on" };
  const devCmd = { dev: "on" };
  assert.equal(permissions.canExecute(botOwnerCmd, { senderLevel: LEVELS.OWNER }).allowed, false);
  assert.equal(permissions.canExecute(botOwnerCmd, { senderLevel: LEVELS.BOT_OWNER }).allowed, true);
  assert.equal(permissions.canExecute(lockCmd, { senderLevel: LEVELS.ELITE }).allowed, false);
  assert.equal(permissions.canExecute(lockCmd, { senderLevel: LEVELS.OWNER }).allowed, true);
  assert.equal(permissions.canExecute(eliteCmd, { senderLevel: LEVELS.USER }).allowed, false);
  assert.equal(permissions.canExecute(devCmd, { senderLevel: LEVELS.BOT_OWNER }).allowed, false);
  assert.equal(permissions.canExecute(devCmd, { senderLevel: LEVELS.DEVELOPER }).allowed, true);
});

const { buildRankReport } = await import("../plugins/ادوات/my-rank.js");

test("رتبتي report renders every required line from the stats object", () => {
  const text = buildRankReport({ level: LEVELS.ELITE, stats: { total: 10, basic: 6, elite: 4, owner: 0, botOwner: 0, developer: 0 }, botName: "بوتي", botType: "فرعي" });
  for (const needle of ["نخبة", "بوتي", "فرعي", "10", "أوامر النخبة :* 4", "أوامر الأونر", "أوامر المطور", "أوامر مالك البوت", "الأوامر الأساسية :* 6"]) assert.ok(text.includes(needle), needle);
});

const tts = await import("../utils/tts.js");
const { execFileSync } = await import("child_process");

function sineMp3() {
  const f = path.join(tmp, "s.mp3");
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libmp3lame", f], { stdio: "ignore" });
  return fs.readFileSync(f);
}

test("انطق: every voice style produces a valid ogg/opus voice note through the fallback chain", async () => {
  const mp3 = sineMp3();
  const http = { get: async () => ({ data: mp3 }) };
  const sizes = new Set();
  for (const voice of [null, ...tts.VOICES]) {
    const out = await tts.synthesize({ text: "مرحبا", voice, http, bases: ["http://dead.invalid/api"] });
    assert.equal(out.mimetype, "audio/ogg; codecs=opus");
    assert.equal(out.buffer.subarray(0, 4).toString("latin1"), "OggS", `voice ${voice}`);
    sizes.add(crypto.createHash("sha1").update(out.buffer).digest("hex"));
  }
  assert.ok(sizes.size > 10, "different voices give different audio");
});

test("انطق: API json with url is downloaded and converted; failures and bad payloads fall back", async () => {
  const mp3 = sineMp3();
  const http = { get: async (url) => url.includes("anime-tts") ? { data: Buffer.from(JSON.stringify({ success: true, response: { url: "http://cdn/x.mp3" } })) } : { data: mp3 } };
  const viaApi = await tts.synthesize({ text: "x", voice: "غوكو", http, bases: ["http://api"] });
  assert.equal(viaApi.via, "api");
  const bad = { get: async (url) => url.includes("anime-tts") ? { data: Buffer.from("<html>nope</html>") } : { data: mp3 } };
  const fb = await tts.synthesize({ text: "x", voice: "غوكو", http: bad, bases: ["http://api"] });
  assert.equal(fb.via, "style-fallback");
  const down = { get: async () => { throw new Error("timeout"); } };
  await assert.rejects(() => tts.synthesize({ text: "x", voice: null, http: down }));
});

test("انطق: filter stays inside ffmpeg atempo limits for every style", () => {
  for (const [name, style] of Object.entries(tts.VOICE_STYLES)) {
    const m = tts.buildFilter(style).match(/atempo=([\d.]+)/);
    const v = Number(m[1]);
    assert.ok(v >= 0.5 && v <= 2, name);
  }
});

const plugins = await import("../handlers/plugins.js");
await plugins.loadPlugins("#ffffff");
const menuData = (await import("../handlers/menuData.js")).default;
const { registerCatalog, buildSections } = await import("../core/buttons/catalog.js");

const perm = (level) => ({ senderLevel: level, isBotOwner: level >= LEVELS.BOT_OWNER, isOwner: level >= LEVELS.OWNER, isElite: level >= LEVELS.ELITE, isHardcodedOwner: level >= LEVELS.DEVELOPER, isBypass: false });

test("command stats count every registered command for every rank, without double counting", () => {
  const per = [0, 1, 2, 3, 4].map((l) => menuData.commandStats(perm(l)));
  for (const st of per) assert.equal(st.total, st.basic + st.elite + st.owner + st.botOwner + st.developer);
  for (const st of per) assert.deepEqual(st, per[0]);
  assert.ok(per[0].developer > 0 && per[0].elite > 0 && per[0].owner > 0);
  const handlers = menuData.getVisibleHandlers();
  assert.equal(new Set(handlers.map((h) => h.filePath)).size, handlers.length);
  assert.ok(handlers.every((h) => typeof h.execute === "function"));
});

test("registered commands: رتبتي/صلاحياتي and مالك exist and the owner command needs bot-owner rank", () => {
  const all = plugins.getPlugins();
  assert.ok(all["رتبتي"] && all["رتبتي"] === all["صلاحياتي"]);
  assert.equal(all["مالك"].requiredLevel, "bot_owner");
  assert.equal(permissions.canExecute(all["مالك"], perm(LEVELS.OWNER)).allowed, false);
  assert.equal(permissions.canExecute(all["مالك"], perm(LEVELS.BOT_OWNER)).allowed, true);
});

function fakeEngine() {
  const screens = new Map();
  return { screens, registerScreen: (id, fn) => screens.set(id, fn), registerAction: () => {}, registerLauncher: () => {} };
}

test("menu: every category is a button for every rank, no next/previous, all counts shown, section lists every command", async () => {
  const first = buildSections(menuData, perm(0)).map((s) => s.id).join(",");
  for (const level of [0, 1, 2, 3, 4]) {
    const engine = fakeEngine();
    registerCatalog(engine, { menuData });
    const p = perm(level);
    const main = await engine.screens.get("main")({ perm: p, card: {} });
    const sections = buildSections(menuData, p);
    assert.equal(sections.map((s) => s.id).join(","), first);
    assert.equal(main.items.length, sections.length);
    assert.ok(!main.items.some((i) => /التالي|السابق|next|prev/i.test(i.label)));
    for (const must of ["✧━── ❝ 𝑨𝑺𝑻𝑨 𝑩𝑶𝑻 ❞ ──━✧", "نوع البوت : فرعي", "اسم البوت : acc_sub1", "الرتبة : ", "إجمالي عدد الأوامر", "عدد أوامر النخبة", "عدد أوامر الأونر", "عدد أوامر المطور", "عدد أوامر مالك البوت", "𝑲𝒉𝒂𝒍𝒊𝒅 𝐯1"]) assert.ok(main.body.includes(must), `${level}: ${must}`);
    assert.ok(main.body.includes(`: ${menuData.commandStats(p).total}`));
    for (const s of sections) {
      const screen = await engine.screens.get("section")({ perm: p }, { id: s.id });
      assert.equal(screen.items.length, s.handlers.length, `${s.name} shows all commands`);
      assert.ok(screen.nav.back && screen.nav.home);
    }
  }
});

test("menu: a command button opens a description screen with usage and a way back", async () => {
  const engine = fakeEngine();
  registerCatalog(engine, { menuData });
  const p = perm(LEVELS.USER);
  const cmd = menuData.getVisibleHandlers(p)[0];
  const screen = await engine.screens.get("command")({ perm: p }, { cmd: menuData.primaryCommandOf(cmd) });
  assert.ok(screen.body.length > 20);
  assert.ok(screen.nav.back || screen.nav.home);
});

test("menu: no command is hidden from a plain user, but running a restricted one is refused", async () => {
  const engine = fakeEngine();
  registerCatalog(engine, { menuData });
  const p = perm(LEVELS.USER);
  const listed = new Set();
  for (const s of buildSections(menuData, p)) for (const h of s.handlers) listed.add(h);
  assert.ok([...listed].some((h) => permissions.requiredLevelOf(h) >= LEVELS.DEVELOPER));
  const restricted = [...listed].find((h) => permissions.requiredLevelOf(h) >= LEVELS.OWNER);
  const screen = await engine.screens.get("command")({ perm: p }, { cmd: menuData.primaryCommandOf(restricted) });
  assert.match(screen.body, /مش متاح/);
  assert.deepEqual(screen.buttons, []);
  assert.equal(menuData.canRunBy(restricted, p), false);
  assert.equal(menuData.canRunBy(restricted, perm(LEVELS.DEVELOPER)), true);
});

const priorityMod = await import("../core/group/mainBotPriority.js");
const welcomeMod = await import("../core/welcome/developerWelcome.js");

function priorityEnv({ mainInGroup = true, linkedRole = null, accountId = "acc_sub1" } = {}) {
  const root = fs.mkdtempSync(path.join(tmp, "prio-"));
  fs.mkdirSync(path.join(root, "accounts", "default", "auth"), { recursive: true });
  fs.writeFileSync(path.join(root, "accounts", "default", "auth", "creds.json"), JSON.stringify({ me: { id: `201088888888:3@s.whatsapp.net`, lid: "988888888@lid" } }));
  const dd = path.join(root, "dash");
  fs.mkdirSync(dd, { recursive: true });
  priorityMod.createMainBotPriority({ accountId: "default", projectRoot: root, dataDir: dd }).setMainOnline(true);
  fs.writeFileSync(path.join(dd, "admin.json"), JSON.stringify({ accounts: linkedRole ? [{ username: "u", userId: "u1", role: linkedRole, accountId }] : [{ username: "u", userId: "u1", role: "user", accountId }] }));
  const members = [{ id: LID(PLAIN), phoneNumber: PN(PLAIN) }];
  if (mainInGroup) members.push({ id: "988888888@lid", phoneNumber: "201088888888@s.whatsapp.net" });
  let calls = 0;
  const sock = { groupMetadata: async () => { calls++; return { participants: members }; } };
  return { sock, calls: () => calls, make: (id = accountId) => priorityMod.createMainBotPriority({ accountId: id, projectRoot: root, dataDir: dd }) };
}

test("main bot priority: a user's sub-bot stays silent in a group where the main bot is present", async () => {
  const env = priorityEnv();
  assert.equal(await env.make().shouldYield({ sock: env.sock, chatId: GROUP }), true);
  assert.equal(await env.make().shouldYield({ sock: env.sock, chatId: PN(PLAIN) }), false);
});

test("main bot priority: the main bot never yields, and sub-bots work where the main bot is absent", async () => {
  const env = priorityEnv();
  assert.equal(await env.make("default").shouldYield({ sock: env.sock, chatId: GROUP }), false);
  const absent = priorityEnv({ mainInGroup: false });
  assert.equal(await absent.make().shouldYield({ sock: absent.sock, chatId: GROUP }), false);
});

test("main bot priority: a bot linked by a developer works next to the main bot", async () => {
  for (const role of ["owner", "admin"]) {
    const env = priorityEnv({ linkedRole: role });
    assert.equal(await env.make().shouldYield({ sock: env.sock, chatId: GROUP }), false, role);
  }
  const env = priorityEnv({ linkedRole: "manager" });
  assert.equal(await env.make().shouldYield({ sock: env.sock, chatId: GROUP }), true);
});

test("main bot priority: a metadata failure never silences a sub-bot", async () => {
  const env = priorityEnv();
  const broken = { groupMetadata: async () => { throw new Error("rate-overlimit"); } };
  assert.equal(await env.make().shouldYield({ sock: broken, chatId: GROUP }), false);
});

test("main bot priority: sub-bots resume when the main bot disconnects or its heartbeat goes stale", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "prio-live-"));
  fs.mkdirSync(path.join(dir, "accounts", "default", "auth"), { recursive: true });
  fs.writeFileSync(path.join(dir, "accounts", "default", "auth", "creds.json"), JSON.stringify({ me: { id: "201088888888:3@s.whatsapp.net" } }));
  let t = 1_000_000;
  const opts = { projectRoot: dir, dataDir: path.join(dir, "dash"), now: () => t };
  const main = priorityMod.createMainBotPriority({ ...opts, accountId: "default" });
  const sub = priorityMod.createMainBotPriority({ ...opts, accountId: "acc_sub1" });
  const sock = { groupMetadata: async () => ({ participants: [{ id: "201088888888@s.whatsapp.net" }] }) };
  assert.equal(await sub.shouldYield({ sock, chatId: GROUP }), false);
  main.setMainOnline(true);
  assert.equal(await sub.shouldYield({ sock, chatId: GROUP }), true);
  t += 46_000;
  assert.equal(await sub.shouldYield({ sock, chatId: GROUP }), false);
  main.setMainOnline(true);
  assert.equal(await sub.shouldYield({ sock, chatId: GROUP }), true);
  main.setMainOnline(false);
  assert.equal(await sub.shouldYield({ sock, chatId: GROUP }), false);
});

test("priority switch: cancelling it makes every bot work, enabling it makes sub-bots stop again", async () => {
  const env = priorityEnv();
  const p = env.make();
  assert.equal(await p.shouldYield({ sock: env.sock, chatId: GROUP }), true);
  p.setEnabled(false);
  const q = env.make();
  assert.equal(await q.shouldYield({ sock: env.sock, chatId: GROUP }), false);
  q.setEnabled(true);
  assert.equal(await env.make().shouldYield({ sock: env.sock, chatId: GROUP }), true);
});

test("priority allow-list: one sub-bot may speak next to the main bot, the others stay silent", async () => {
  const env = priorityEnv();
  env.make().setAllowed("acc_sub1", true);
  assert.equal(await env.make("acc_sub1").shouldYield({ sock: env.sock, chatId: GROUP }), false);
  assert.equal(await env.make("acc_other").shouldYield({ sock: env.sock, chatId: GROUP }), true);
  env.make().setAllowed("acc_sub1", false);
  assert.equal(await env.make("acc_sub1").shouldYield({ sock: env.sock, chatId: GROUP }), true);
  assert.equal(env.make().setAllowed("bad id!", true), null);
});

test("priority notice text is exact and is rate-limited per group", () => {
  assert.equal(priorityMod.YIELD_NOTICE_TEXT, "*تم ايقاف البوت احتراما لبوت المطور*");
  let t = 1000;
  const p = priorityMod.createMainBotPriority({ accountId: "acc_n", projectRoot: tmp, dataDir: path.join(tmp, "dash-n"), now: () => t });
  assert.equal(p.shouldNotify(GROUP), true);
  assert.equal(p.shouldNotify(GROUP), false);
  assert.equal(p.shouldNotify("120363222222222222@g.us"), true);
  t += 61_000;
  assert.equal(p.shouldNotify(GROUP), true);
});

const priorityCmd = (await import("../plugins/المطورين/priority.js")).default;

test("اولوية command: developer toggles the feature and allows/denies the current sub-bot", async () => {
  const sock = makeSock({ participants: groupParticipants });
  const run = async (args) => {
    const msg = msgFrom(DEV, { asLid: true, group: false });
    msg.key.remoteJid = PN(DEV);
    await priorityCmd.execute({ sock, msg, args });
    return sock.sent.at(-1).content.text;
  };
  assert.match(await run([]), /مفعّلة/);
  assert.match(await run(["الغاء"]), /تم إلغاء الأولوية/);
  assert.match(await run([]), /ملية|ملغية/);
  assert.match(await run(["تفعيل"]), /تم تفعيل/);
  assert.match(await run(["سماح"]), /هيشتغل جنب/);
  assert.match(await run([]), /acc_sub1/);
  assert.match(await run(["منع"]), /هيقف/);
  assert.match(await run(["سماح", "bad id!"]), /غير صالح/);
  assert.equal(priorityCmd.AstaPlugin.dev, "on");
});

test("developer welcome: greets a developer who joins, nobody else", async () => {
  const sock = makeSock({ participants: groupParticipants });
  const n = await welcomeMod.handleDeveloperJoin(sock, { id: GROUP, action: "add", participants: [{ id: LID(DEV), phoneNumber: PN(DEV) }, { id: LID(PLAIN), phoneNumber: PN(PLAIN) }] });
  assert.equal(n, 1);
  assert.match(sock.sent[0].content.text, /مطوري الفحل والقدوة/);
  assert.deepEqual(sock.sent[0].content.mentions, [PN(DEV)]);
  const m = await welcomeMod.handleDeveloperJoin(sock, { id: GROUP, action: "remove", participants: [PN(DEV)] });
  assert.equal(m, 0);
  const viaLidOnly = await welcomeMod.handleDeveloperJoin(sock, { id: GROUP, action: "add", participants: [LID(DEV)] });
  assert.equal(viaLidOnly, 1);
});

test("dashboard roles: bot ownership is independent of the role", async () => {
  const roles = await import("../dashboard/lib/roles.js");
  for (const role of [roles.ROLES.USER, roles.ROLES.ADMIN, roles.ROLES.OWNER, roles.ROLES.MANAGER, roles.ROLES.VIEWER]) assert.equal(roles.canOwnBot(role), true, role);
  assert.equal(roles.canOwnBot(roles.ROLES.PENDING), false);
});
