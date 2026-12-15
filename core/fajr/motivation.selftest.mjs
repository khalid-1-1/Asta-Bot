import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFajrStores, normalizeMotivationTimes } from "./store.js";
import { MotivationEngine, slotInstants, slotDue, FALLBACK_BANK } from "./motivation.js";
import { cairoToUtc, clockOf, dateKeyOf } from "./time.js";
import { FajrAI, SKIP, isTooSimilar } from "./ai.js";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("ok -", name); } catch (e) { failed++; console.log("FAIL -", name); console.log(e.stack); }
}

const GROUP = "120363000000000001@g.us";
const ADMIN = "120363000000000002@g.us";

function setup({ at = cairoToUtc("2026-12-02", "09:00"), aiImpl } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fajr-mot-"));
  const stores = createFajrStores(dir);
  stores.updateSettings({ enabled: true, campaignGroup: GROUP, adminGroup: ADMIN });
  const clock = { t: at };
  const sent = [];
  const sock = { sendCount: 0, failNext: 0 };
  let aiCalls = 0;
  const ai = aiImpl || {
    resume() {},
    status: () => ({ configured: true }),
    async generate(kind, facts, opts) { aiCalls++; return `رسالة ${kind} ${aiCalls} ${facts.slot || ""} نسخة${aiCalls}`.replace(/\d+/g, (n) => ["", "واحد", "اثنين", "ثلاثة", "اربعة", "خمسة", "ستة", "سبعة", "ثمانية", "تسعة", "عشرة"][n] || "كذا"); },
  };
  const tasks = [];
  const make = () => new MotivationEngine({
    stores, ai, now: () => clock.t, log: () => {},
    getSock: () => sock,
    spawn: (name, fn) => { tasks.push(fn().catch(() => {})); },
    sendText: async (chat, text, o) => {
      if (sock.failNext > 0) { sock.failNext--; throw new Error("conn closed"); }
      sent.push({ chat, text, quoted: o?.quoted });
      return { key: { id: `AI${sent.length}` } };
    },
    groupsReady: () => true,
  });
  const eng = make();
  const drain = async () => { while (tasks.length) await tasks.shift(); };
  return { eng, make, stores, clock, sent, sock, drain, ai: () => aiCalls };
}

await test("default settings: three times 10:00 15:00 20:00, enabled", () => {
  const { stores } = setup();
  const m = stores.getSettings().ai.motivation;
  assert.deepEqual(m.times, ["10:00", "15:00", "20:00"]);
  assert.equal(m.enabled, true);
});

await test("times validation: exactly three distinct valid clocks, sorted", () => {
  assert.deepEqual(normalizeMotivationTimes(["20:00", "10:00", "15:30"]), ["10:00", "15:30", "20:00"]);
  assert.equal(normalizeMotivationTimes(["10:00", "10:00", "15:00"]), null);
  assert.equal(normalizeMotivationTimes(["10:00", "25:00", "15:00"]), null);
  assert.equal(normalizeMotivationTimes(["10:00", "15:00"]), null);
});

await test("each of the three daily slots is sent exactly once, in order", async () => {
  const env = setup();
  for (const [hhmm, expected] of [["09:59", 0], ["10:01", 1], ["10:30", 1], ["15:01", 2], ["20:01", 3], ["21:00", 3]]) {
    env.clock.t = cairoToUtc("2026-12-02", hhmm);
    await env.eng.tick(); await env.drain();
    await env.eng.tick(); await env.drain();
    assert.equal(env.sent.length, expected, hhmm);
  }
  assert.ok(env.sent.every((m) => m.chat === GROUP));
  assert.equal(env.eng.state().history.filter((h) => h.status === "sent").length, 3);
});

await test("restart / reconnect / overlapping ticks never repeat a slot", async () => {
  const env = setup({ at: cairoToUtc("2026-12-02", "10:05") });
  await Promise.all([env.eng.tick(), env.eng.tick(), env.eng.tick()]);
  await env.drain();
  assert.equal(env.sent.length, 1);
  const restarted = env.make();
  await restarted.tick(); await env.drain();
  await restarted.tick(); await env.drain();
  assert.equal(env.sent.length, 1);
});

await test("a slot missed by more than three hours is skipped, not sent late", async () => {
  const env = setup({ at: cairoToUtc("2026-12-02", "14:30") });
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent.length, 0);
  assert.equal(env.eng.state().jobs["2026-12-02@10:00"].status, "skipped");
  env.clock.t = cairoToUtc("2026-12-02", "15:05");
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent.length, 1);
});

await test("send failure is retried safely with backoff and then sent once", async () => {
  const env = setup({ at: cairoToUtc("2026-12-02", "10:00") });
  env.sock.failNext = 2;
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent.length, 0);
  assert.equal(env.eng.state().jobs["2026-12-02@10:00"].status, "pending");
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent.length, 0);
  env.clock.t += 60_000;
  await env.eng.tick(); await env.drain();
  env.clock.t += 120_000;
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent.length, 1);
  assert.equal(env.eng.state().jobs["2026-12-02@10:00"].status, "sent");
  assert.ok(env.eng.state().errors.length >= 2);
  assert.ok(env.eng.status().lastSuccessAt);
});

await test("repeated failures halt the AI messages until an admin re-enables them", async () => {
  const env = setup({ at: cairoToUtc("2026-12-02", "10:00") });
  env.sock.failNext = 1000;
  for (const day of ["2026-12-02", "2026-12-03", "2026-12-04"]) {
    for (const hhmm of ["10:00", "15:00", "20:00"]) {
      env.clock.t = cairoToUtc(day, hhmm);
      for (let i = 0; i < 6; i++) {
        await env.eng.tick(); await env.drain();
        env.clock.t += 11 * 60_000;
      }
    }
  }
  assert.ok(env.eng.state().halted);
  assert.equal(env.eng.active(), false);
  env.sock.failNext = 0;
  env.eng.resume();
  assert.equal(env.eng.state().halted, null);
  assert.equal(env.eng.state().failures, 0);
  assert.equal(env.eng.active(), true);
});

await test("AI failure falls back to a fixed Egyptian text and never blocks the campaign", async () => {
  const env = setup({ at: cairoToUtc("2026-12-02", "10:00"), aiImpl: { resume() {}, async generate() { throw Object.assign(new Error("x"), { code: "request_failed" }); } } });
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent.length, 1);
  assert.ok(FALLBACK_BANK.morning.includes(env.sent[0].text));
});

await test("messages vary: a text too similar to a recent one is replaced", async () => {
  const same = "يا شباب خلونا نشد الهمة لفجر بكرة وكل واحد يشجع أخوه";
  const env = setup({ at: cairoToUtc("2026-12-02", "10:00"), aiImpl: { resume() {}, async generate() { return same; } } });
  await env.eng.tick(); await env.drain();
  env.clock.t = cairoToUtc("2026-12-02", "15:00");
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent[0].text, same);
  assert.notEqual(env.sent[1].text, same);
  assert.equal(isTooSimilar(same, [same]), true);
});

await test("disabled motivation, disabled AI, or non-campaign state send nothing", async () => {
  const env = setup({ at: cairoToUtc("2026-12-02", "10:00") });
  env.eng.setEnabled(false);
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent.length, 0);
  env.eng.setEnabled(true);
  env.stores.updateSettings({ ai: { enabled: false } });
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent.length, 0);
  env.stores.updateSettings({ ai: { enabled: true }, enabled: false });
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent.length, 0);
});

await test("Cairo time zone incl. daylight saving: 10:00 is 08:00 UTC in winter and 07:00 UTC in summer", () => {
  assert.equal(new Date(cairoToUtc("2026-12-02", "10:00")).getUTCHours(), 8);
  assert.equal(new Date(cairoToUtc("2026-07-15", "10:00")).getUTCHours(), 7);
  const summer = slotInstants("2026-07-15", ["10:00", "15:00", "20:00"]);
  assert.deepEqual(summer.map((s) => clockOf(s.at)), ["10:00", "15:00", "20:00"]);
  assert.equal(slotDue(summer[0], summer[0].at - 1), false);
  assert.equal(slotDue(summer[0], summer[0].at), true);
});

await test("custom times set from the admin command are used", async () => {
  const env = setup({ at: cairoToUtc("2026-12-02", "08:00") });
  env.eng.setTimes(["08:00", "12:00", "22:00"]);
  assert.deepEqual(env.eng.status().times, ["08:00", "12:00", "22:00"]);
  await env.eng.tick(); await env.drain();
  assert.equal(env.sent.length, 1);
});

await test("facts use only real campaign data and carry no names or phone numbers", async () => {
  const env = setup();
  const facts = env.eng.buildFacts({ name: "evening" });
  assert.equal(facts.latestCampaign, undefined);
  assert.ok(!JSON.stringify(facts).match(/\d{8,}/));
});

await test("preview does not send or record anything; test is separate from the schedule", async () => {
  const env = setup();
  const p = await env.eng.preview();
  assert.ok(p.text);
  assert.equal(env.sent.length, 0);
  assert.equal(env.eng.state().history.length, 0);
  const t = await env.eng.test();
  assert.equal(t.ok, true);
  assert.equal(env.sent.length, 0);
});

function replyMsg(id, text, quotedId) {
  return { key: { id, remoteJid: GROUP, participant: "9990001@lid" }, message: { extendedTextMessage: { text, contextInfo: quotedId ? { stanzaId: quotedId } : {} } } };
}

await test("group interaction: replies to replies on AI messages once, with daily limit and cooldown", async () => {
  const env = setup({ at: cairoToUtc("2026-12-02", "10:00") });
  await env.eng.tick(); await env.drain();
  const id = env.eng.state().sentIds[0];
  const m1 = replyMsg("R1", "إن شاء الله بكرة معاكم", id);
  const a = await env.eng.handleGroupMessage({ msg: m1, chatId: GROUP, text: "إن شاء الله بكرة معاكم", identity: { lid: "9990001" }, botIds: ["201000000000"] });
  assert.equal(a.status, "replied");
  assert.equal(env.sent.at(-1).quoted, m1);
  const dup = await env.eng.handleGroupMessage({ msg: m1, chatId: GROUP, text: "x1", identity: { lid: "9990001" }, botIds: [] });
  assert.equal(dup.status, "duplicate");
  const cool = await env.eng.handleGroupMessage({ msg: replyMsg("R2", "تمام", id), chatId: GROUP, text: "تمام", identity: { lid: "9990001" }, botIds: [] });
  assert.equal(cool.status, "cooldown");
  env.stores.updateSettings({ ai: { motivation: { enabled: true } } });
  env.eng.update((m) => { m.replies["2026-12-02"] = 12; });
  const lim = await env.eng.handleGroupMessage({ msg: replyMsg("R3", "حاضر", id), chatId: GROUP, text: "حاضر", identity: { lid: "9990002" }, botIds: [] });
  assert.equal(lim.status, "limit");
});

await test("group interaction: ordinary chat, other groups and own messages are ignored; off-topic questions are skipped", async () => {
  const env = setup({ at: cairoToUtc("2026-12-02", "10:00") });
  const plain = await env.eng.handleGroupMessage({ msg: replyMsg("P1", "صباح الخير"), chatId: GROUP, text: "صباح الخير", identity: { lid: "1" }, botIds: ["201000000000"] });
  assert.equal(plain.status, "ignored");
  const other = await env.eng.handleGroupMessage({ msg: replyMsg("P2", "فجر"), chatId: ADMIN, text: "فجر", identity: { lid: "1" }, botIds: [] });
  assert.equal(other.status, "off");
  const mentioned = { key: { id: "P3", remoteJid: GROUP, participant: "5@lid" }, message: { extendedTextMessage: { text: "@bot مين معانا في الفجر بكرة؟", contextInfo: { mentionedJid: ["201000000000@s.whatsapp.net"] } } } };
  const ok = await env.eng.handleGroupMessage({ msg: mentioned, chatId: GROUP, text: "@bot مين معانا في الفجر بكرة؟", identity: { lid: "5" }, botIds: ["201000000000"] });
  assert.equal(ok.status, "replied");
  const env2 = setup({ aiImpl: { resume() {}, async generate(kind) { return kind === "chat" ? SKIP : "x"; } } });
  env2.eng.update((m) => { m.sentIds.push("AIX"); });
  const sk = await env2.eng.handleGroupMessage({ msg: replyMsg("P4", "مين كسب الماتش", "AIX"), chatId: GROUP, text: "مين كسب الماتش", identity: { lid: "7" }, botIds: [] });
  assert.equal(sk.status, "skipped");
  assert.equal(env2.sent.length, 0);
  assert.equal(env2.eng.state().replies["2026-12-02"] || 0, 0);
});

await test("AI validation rejects invented numbers, links and blame in motivation texts", async () => {
  const ai = new FajrAI({ stores: { appendAiLog() {} }, getSettings: () => ({ ai: { enabled: true, provider: "deepseek", model: "m" } }), env: { DEEPSEEK_API_KEY: "k", DEEPSEEK_BASE_URL: "https://x" }, request: async () => ({ data: { choices: [{ message: { content: "سجل 500 عضو النهاردة" } }] } }) });
  await assert.rejects(() => ai.generate("motivation", { kind: "motivation" }), (e) => e.code === "rejected");
  const ai2 = new FajrAI({ stores: { appendAiLog() {} }, getSettings: () => ({ ai: { enabled: true, provider: "deepseek", model: "m" } }), env: { DEEPSEEK_API_KEY: "k", DEEPSEEK_BASE_URL: "https://x" }, request: async () => ({ data: { choices: [{ message: { content: "يا شباب بكرة نبدأ بطاعة 🤍" } }] } }) });
  assert.equal(await ai2.generate("motivation", { kind: "motivation" }), "يا شباب بكرة نبدأ بطاعة 🤍");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
