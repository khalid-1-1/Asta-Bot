import { register } from "node:module";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
register(pathToFileURL(path.join(ROOT, "core", "security", "stubs.mjs")).href);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "fajr-selftest-"));
process.env.ASTA_ACCOUNT_DATA_DIR = path.join(TMP, "account-data");
process.env.DEV_NUMBERS = "201000000009";
process.env.DEV_LIDS = "";
for (const k of Object.keys(process.env)) if (k.startsWith("FAJR_")) delete process.env[k];

const T = await import("./time.js");
const { createFajrStores, envDefaults } = await import("./store.js");
const { PrayerTimes, parseApiResponse, validateTimings, buildUrl } = await import("./prayerTimes.js");
const { FajrAI, validateOutput, collectAllowedNumbers, resolveConfig } = await import("./ai.js");
const { FajrService } = await import("./service.js");
const S = await import("./stats.js");
const X = await import("./texts.js");
const { extractPress } = await import("../buttons/transport.js");

const GROUP = "120363000000000001@g.us";
const ADMIN = "120363000000000002@g.us";
const OTHER = "120363000000000003@g.us";
const DAY = "2026-11-29";
const FAJR = "05:10";
const SUNRISE = "06:35";

let passed = 0;
let failed = 0;
const queue = [];
const test = (name, fn) => queue.push({ name, fn });

const clockOf = (date, time) => T.cairoToUtc(date, time);

function apiPayload(dateKey, fajr = FAJR, sunrise = SUNRISE) {
  const [y, m, d] = dateKey.split("-");
  return { code: 200, status: "OK", data: { timings: { Fajr: `${fajr} (EET)`, Sunrise: `${sunrise} (EET)` }, date: { gregorian: { date: `${d}-${m}-${y}` } }, meta: { timezone: "Africa/Cairo" } } };
}

function makeEnv({ fajr = FAJR, sunrise = SUNRISE, startDate = DAY, startTime = "03:00", dir } = {}) {
  const folder = dir || fs.mkdtempSync(path.join(TMP, "env-"));
  const stores = createFajrStores(folder);
  const clock = { t: clockOf(startDate, startTime), now: () => clock.t, set(date, time) { clock.t = clockOf(date, time); } };
  const net = { down: false, calls: 0, fajr, sunrise };
  const prayer = new PrayerTimes({
    stores,
    now: clock.now,
    log: () => {},
    request: async (url) => {
      net.calls += 1;
      if (net.down) throw new Error("network down");
      const m = /timings\/(\d{2})-(\d{2})-(\d{4})/.exec(url);
      return { data: apiPayload(`${m[3]}-${m[2]}-${m[1]}`, net.fajr, net.sunrise) };
    },
  });
  const aiNet = { mode: "ok", calls: 0, text: "نسأل الله أن يبارك في المحافظين ويعين الجميع على المداومة بلا لوم ولا إحراج." };
  const ai = new FajrAI({
    stores,
    now: clock.now,
    getSettings: () => stores.getSettings(),
    env: { DEEPSEEK_API_KEY: "test-key" },
    log: () => {},
    request: async () => {
      aiNet.calls += 1;
      if (aiNet.mode === "down") throw new Error("ai down");
      const content = typeof aiNet.text === "function" ? aiNet.text() : aiNet.text;
      return { data: { choices: [{ message: { content } }] } };
    },
  });
  const sock = {
    sent: [],
    native: [],
    groups: {},
    failAdmin: 0,
    user: { id: "201000000000:1@s.whatsapp.net", lid: "9999999999:1@lid" },
    async sendMessage(jid, content) {
      if (jid === ADMIN && this.failAdmin > 0) {
        this.failAdmin -= 1;
        throw new Error("send failed");
      }
      this.sent.push({ jid, content });
      return { key: { id: `M${this.sent.length}` } };
    },
    async groupMetadata(jid) {
      if (!this.groups[jid]) throw new Error("no group");
      return { participants: this.groups[jid] };
    },
  };
  const transport = {
    fail: false,
    async sendNative(s, chat, view) {
      if (this.fail) throw new Error("native unsupported");
      const key = { id: `N${sock.native.length + 1}` };
      sock.native.push({ chat, view, key });
      return { key };
    },
  };
  const svc = new FajrService({ stores, prayer, ai, transport, now: clock.now, log: () => {}, sleep: async () => {}, sendDelayMs: 0 });
  svc.attach(sock);
  stores.updateSettings({ enabled: true, campaignGroup: GROUP, adminGroup: ADMIN });
  sock.groups[GROUP] = [{ id: "201000000000@s.whatsapp.net" }, ...Array.from({ length: 9 }, (_, i) => ({ id: `1000${i}@lid`, phoneNumber: `2011111111${i}@s.whatsapp.net` }))];
  sock.groups[ADMIN] = [{ id: "5550001@lid", phoneNumber: "201222222222@s.whatsapp.net" }];
  return { folder, stores, clock, net, prayer, aiNet, ai, sock, transport, svc };
}

async function step(env) {
  await env.svc.tick();
  await env.svc.idle();
}

function who(n) {
  return { pn: `20111111111${n}`, lid: `1000${n}`, name: `User${n}` };
}

function pressMsg(chat, person, id, opts = {}) {
  const key = { remoteJid: chat, id };
  if (person.lid) key.participant = `${person.lid}@lid`;
  if (person.pn) {
    if (person.lid) key.participantAlt = `${person.pn}@s.whatsapp.net`;
    else key.participant = `${person.pn}@s.whatsapp.net`;
  }
  return { key, pushName: person.name || "", ...opts };
}

async function press(env, person, { chat = GROUP, id, date = DAY, token, quotedId } = {}) {
  const st = env.stores.state.read().days[date];
  const tok = token || st?.token || "00000000";
  const q = quotedId === undefined ? st?.messageIds?.[0] : quotedId;
  return env.svc.handlePress({
    sock: env.sock,
    msg: pressMsg(chat, person, id || `E${Math.random().toString(36).slice(2)}`),
    chatId: chat,
    press: { id: `fajr:reg:${date}:${tok}`, quotedId: q },
  });
}

async function openDay(env, date = DAY) {
  env.clock.set(date, FAJR);
  await step(env);
}

async function closeDay(env, date = DAY) {
  env.clock.set(date, "06:40");
  await step(env);
}

const adminMessages = (env) => env.sock.sent.filter((m) => m.jid === ADMIN);
const groupMessages = (env) => env.sock.sent.filter((m) => m.jid === GROUP);

test("Cairo time: DST offsets, day keys and weeks", () => {
  assert.equal(new Date(T.cairoToUtc("2026-07-01", "04:00")).toISOString(), "2026-07-01T01:00:00.000Z");
  assert.equal(new Date(T.cairoToUtc("2026-11-29", "05:00")).toISOString(), "2026-11-29T03:00:00.000Z");
  assert.equal(new Date(T.cairoToUtc("2026-04-23", "05:00")).toISOString(), "2026-04-23T03:00:00.000Z");
  assert.equal(new Date(T.cairoToUtc("2026-04-24", "05:00")).toISOString(), "2026-04-24T02:00:00.000Z");
  assert.equal(new Date(T.cairoToUtc("2026-10-29", "05:00")).toISOString(), "2026-10-29T02:00:00.000Z");
  assert.equal(new Date(T.cairoToUtc("2026-10-30", "05:00")).toISOString(), "2026-10-30T03:00:00.000Z");
  assert.equal(T.dateKeyOf(Date.UTC(2026, 10, 29, 22, 30)), "2026-11-30");
  assert.equal(T.dateKeyOf(Date.UTC(2026, 10, 29, 21, 30)), "2026-11-29");
  assert.equal(T.weekStartOf("2026-11-29"), "2026-11-28");
  assert.equal(T.weekdayOf("2026-12-04"), 5);
  assert.equal(T.monthEndOf("2026-02-10"), "2026-02-28");
  assert.equal(T.prevMonthKey("2026-01"), "2025-12");
  assert.equal(T.isDateKey("2026-02-30"), false);
});

test("Prayer API: validation rejects wrong date, timezone, ranges and gaps", () => {
  assert.equal(parseApiResponse(apiPayload(DAY), DAY).ok, true);
  assert.equal(parseApiResponse(apiPayload("2026-11-28"), DAY).reason, "date_mismatch");
  const tz = apiPayload(DAY);
  tz.data.meta.timezone = "Asia/Riyadh";
  assert.equal(parseApiResponse(tz, DAY).reason, "timezone_mismatch");
  assert.equal(parseApiResponse(apiPayload(DAY, "11:10", "12:00"), DAY).ok, false);
  assert.equal(parseApiResponse(apiPayload(DAY, "05:10", "05:30"), DAY).reason, "gap_out_of_range");
  assert.equal(parseApiResponse({ code: 400 }, DAY).ok, false);
  assert.equal(validateTimings("05:10", "06:35").ok, true);
  assert.equal(validateTimings("bad", "06:35").ok, false);
  const url = buildUrl("https://api.aladhan.com/v1", DAY, { method: 5, location: { latitude: 30.7144, longitude: 31.2392 } });
  assert.ok(url.includes("/timings/29-11-2026") && url.includes("method=5") && url.includes("timezonestring=Africa%2FCairo") && url.includes("latitude=30.7144"));
});

test("Prayer cache: stale fallback within 3 days only, keyed by location and method", async () => {
  const env = makeEnv();
  const s = env.stores.getSettings();
  await env.prayer.ensure(["2026-11-27"], s);
  const exact = env.prayer.getVerified("2026-11-27", s);
  assert.equal(exact.fresh, true);
  const stale = env.prayer.getVerified("2026-11-29", s);
  assert.equal(stale.ok, true);
  assert.equal(stale.fresh, false);
  assert.equal(stale.ageDays, 2);
  assert.equal(env.prayer.getVerified("2026-12-02", s).ok, false);
  env.stores.updateSettings({ method: 4 });
  assert.equal(env.prayer.getVerified("2026-11-27", env.stores.getSettings()).ok, false);
});

test("Prayer API outage: failure is recorded with backoff and cache is kept", async () => {
  const env = makeEnv();
  const s = env.stores.getSettings();
  await env.prayer.ensure([DAY], s);
  env.net.down = true;
  const r = await env.prayer.ensure([DAY], s, { force: true });
  assert.equal(r[DAY], "failed");
  assert.equal(env.prayer.getVerified(DAY, s).fresh, true);
  const before = env.net.calls;
  const again = await env.prayer.ensure(["2026-12-05"], s);
  assert.equal(again["2026-12-05"], "failed");
  const wait = await env.prayer.ensure(["2026-12-05"], s);
  assert.equal(wait["2026-12-05"], "backoff");
  assert.equal(env.net.calls, before + 1);
});

test("Settings: .env defaults apply and stored overrides win", () => {
  process.env.FAJR_LATITUDE = "30.5";
  process.env.FAJR_LONGITUDE = "31.1";
  process.env.FAJR_CALC_METHOD = "3";
  process.env.FAJR_CAMPAIGN_GROUP = GROUP;
  const d = envDefaults();
  assert.equal(d.location.latitude, 30.5);
  assert.equal(d.method, 3);
  assert.equal(d.campaignGroup, GROUP);
  const stores = createFajrStores(fs.mkdtempSync(path.join(TMP, "s-")));
  assert.equal(stores.getSettings().method, 3);
  stores.updateSettings({ method: 5, location: { latitude: 30.7, longitude: 31.2 } });
  assert.equal(stores.getSettings().method, 5);
  assert.equal(stores.getSettings().location.latitude, 30.7);
  for (const k of ["FAJR_LATITUDE", "FAJR_LONGITUDE", "FAJR_CALC_METHOD", "FAJR_CAMPAIGN_GROUP"]) delete process.env[k];
  const fresh = createFajrStores(fs.mkdtempSync(path.join(TMP, "s2-")));
  assert.equal(fresh.getSettings().method, 5);
  assert.ok(Math.abs(fresh.getSettings().location.latitude - 30.7144) < 1e-9);
  assert.equal(fresh.getSettings().enabled, false);
});

test("Lifecycle: no registration before opening, opens at Fajr once, closes at sunrise", async () => {
  const env = makeEnv();
  await step(env);
  let st = env.stores.state.read().days[DAY];
  assert.equal(st.status, "scheduled");
  assert.equal(env.sock.native.length, 0);
  const early = await press(env, who(1));
  assert.equal(early.status, "not_open");
  assert.equal(env.stores.registrations.read().days[DAY], undefined);
  env.clock.set(DAY, "05:09");
  await step(env);
  assert.equal(env.sock.native.length, 0);
  await openDay(env);
  st = env.stores.state.read().days[DAY];
  assert.equal(st.status, "open");
  assert.equal(env.sock.native.length, 1);
  assert.equal(env.sock.native[0].chat, GROUP);
  assert.ok(env.sock.native[0].view.ctas[0].label.includes("أتممت صلاة الفجر"));
  assert.equal(env.sock.native[0].view.quick, undefined);
  assert.equal(env.sock.native[0].view.ctas[0].url, `https://wa.me/201000000000?text=${encodeURIComponent("صليت")}`);
  await step(env);
  await step(env);
  assert.equal(env.sock.native.length, 1);
  assert.ok(env.sock.native[0].view.text.includes("إقرار ذاتي"));
  env.clock.set(DAY, "06:34");
  assert.equal((await press(env, who(1))).status, "registered");
  env.clock.set(DAY, "06:35");
  assert.equal((await press(env, who(2))).status, "closed");
  await step(env);
  assert.equal(env.stores.state.read().days[DAY].status, "closed");
});

test("Registration: once per day, silent in the campaign group, alias-safe, idempotent events", async () => {
  const env = makeEnv();
  await openDay(env);
  const a = await press(env, who(1), { id: "EV1" });
  assert.equal(a.status, "registered");
  assert.equal(a.order, 1);
  assert.equal((await press(env, who(1), { id: "EV2" })).status, "duplicate");
  assert.equal((await press(env, who(1), { id: "EV2" })).status, "ignored");
  assert.equal((await press(env, { lid: who(1).lid, name: "x" }, { id: "EV3" })).status, "duplicate");
  assert.equal((await press(env, { pn: who(1).pn, name: "x" }, { id: "EV4" })).status, "duplicate");
  assert.equal((await press(env, who(2), { id: "EV5" })).status, "registered");
  assert.equal(Object.keys(env.stores.registrations.read().days[DAY]).length, 2);
  assert.equal(groupMessages(env).length, 0);
  const dm = env.sock.sent.filter((m) => m.jid === `${who(1).pn}@s.whatsapp.net`);
  assert.ok(dm.length >= 1 && dm[0].content.text.includes("تم تسجيلك"));
  assert.equal(env.sock.sent.filter((m) => m.jid === GROUP).length, 0);
});

test("Registration: rejects wrong chat, stale token, stale message id, forged button, bot itself", async () => {
  const env = makeEnv();
  await openDay(env);
  assert.equal((await press(env, who(1), { chat: OTHER })).status, "wrong_chat");
  assert.equal((await press(env, who(1), { token: "deadbeef" })).status, "stale");
  assert.equal((await press(env, who(1), { quotedId: "OLD-MESSAGE" })).status, "stale");
  const forged = await env.svc.handlePress({ sock: env.sock, msg: pressMsg(GROUP, who(1), "F1"), chatId: GROUP, press: { id: "fajr:reg:not-a-date:zzzz" } });
  assert.equal(forged.status, "bad_button");
  const self = await env.svc.handlePress({ sock: env.sock, msg: { key: { remoteJid: GROUP, fromMe: true, id: "B1" } }, chatId: GROUP, press: { id: `fajr:reg:${DAY}:${env.stores.state.read().days[DAY].token}` } });
  assert.equal(self.status, "ignored");
  assert.equal(env.stores.registrations.read().days[DAY], undefined);
});

test("Registration: yesterday's message cannot register a new day", async () => {
  const env = makeEnv();
  await openDay(env);
  const oldToken = env.stores.state.read().days[DAY].token;
  const oldMsg = env.stores.state.read().days[DAY].messageIds[0];
  await closeDay(env);
  env.clock.set("2026-11-30", FAJR);
  await step(env);
  const next = env.stores.state.read().days["2026-11-30"];
  assert.notEqual(next.token, oldToken);
  const r = await env.svc.handlePress({ sock: env.sock, msg: pressMsg(GROUP, who(3), "Z1"), chatId: GROUP, press: { id: `fajr:reg:${DAY}:${oldToken}`, quotedId: oldMsg } });
  assert.equal(r.status, "closed");
  const forged = await env.svc.handlePress({ sock: env.sock, msg: pressMsg(GROUP, who(3), "Z2"), chatId: GROUP, press: { id: `fajr:reg:2026-11-30:${oldToken}`, quotedId: oldMsg } });
  assert.equal(forged.status, "stale");
  assert.equal(env.stores.registrations.read().days["2026-11-30"], undefined);
});

test("Registration: 40 simultaneous presses from one member create exactly one record", async () => {
  const env = makeEnv();
  await openDay(env);
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => press(env, who(4), { id: `C${i}` })));
  assert.equal(results.filter((r) => r.status === "registered").length, 1);
  assert.equal(Object.keys(env.stores.registrations.read().days[DAY]).length, 1);
  const many = await Promise.all(Array.from({ length: 9 }, (_, i) => press(env, who(i), { id: `D${i}` })));
  assert.equal(many.filter((r) => r.status === "registered").length, 8);
  assert.equal(Object.keys(env.stores.registrations.read().days[DAY]).length, 9);
});

test("Registration: unique key is also enforced at the storage layer", async () => {
  const env = makeEnv();
  const { registerOnce } = await import("./registry.js");
  assert.equal(registerOnce(env.stores, { date: DAY, memberId: "m1", now: 1 }).status, "registered");
  assert.equal(registerOnce(env.stores, { date: DAY, memberId: "m1", now: 2 }).status, "duplicate");
  assert.equal(registerOnce(env.stores, { date: "2026-11-30", memberId: "m1", now: 3 }).status, "registered");
  assert.equal(env.stores.registrations.read().days[DAY].m1.at, 1);
});

test("Command fallback: registers silently, replies privately, only in the campaign group", async () => {
  const env = makeEnv();
  await openDay(env);
  const msg = pressMsg(GROUP, who(5), "CMD1");
  const r = await env.svc.handleCommandRegistration({ sock: env.sock, msg, chatId: GROUP });
  assert.equal(r.status, "registered");
  assert.equal(env.sock.sent.filter((m) => m.jid === GROUP && m.content.text).length, 0);
  assert.ok(env.sock.sent.some((m) => m.jid === `${who(5).pn}@s.whatsapp.net`));
  const other = await env.svc.handleCommandRegistration({ sock: env.sock, msg: pressMsg(OTHER, who(6), "CMD2"), chatId: OTHER });
  assert.equal(other.status, "wrong_chat");
});

test("Native buttons unavailable: text fallback with the registration command", async () => {
  const env = makeEnv();
  env.transport.fail = true;
  await openDay(env);
  const msgs = groupMessages(env);
  assert.equal(msgs.length, 1);
  assert.ok(msgs[0].content.text.includes("صليت"));
  assert.ok(!msgs[0].content.text.includes("wa.me"));
  assert.equal(env.stores.state.read().days[DAY].sendMode, "text");
});

test("Daily report: stats, real mentions, no phone numbers, closing, then AI analysis separately", async () => {
  const env = makeEnv();
  await openDay(env);
  for (const n of [1, 2, 3]) await press(env, who(n), { id: `R${n}` });
  env.aiNet.text = "📌 سجّل اليوم 3 من المشاركين بنسبة مشاركة 33.3% ونسأل الله أن يبارك فيهم.";
  await closeDay(env);
  const msgs = adminMessages(env);
  assert.ok(msgs.length >= 4);
  const main = msgs[0].content.text;
  assert.ok(main.includes("تقرير حملة صلاة الفجر"));
  assert.ok(main.includes("أعضاء جروب الحملة:* 9"));
  assert.ok(main.includes("سجّلوا:* 3"));
  assert.ok(main.includes("لم يسجّلوا:* 6"));
  assert.ok(main.includes("33.3%"));
  assert.ok(main.includes("05:10 ص") && main.includes("06:35 ص"));
  const list = msgs[1].content;
  assert.equal(list.mentions.length, 3);
  assert.ok(list.mentions.every((j) => j.endsWith("@lid")));
  for (const j of list.mentions) assert.ok(list.text.includes(`@${j.split("@")[0]}`));
  for (const m of msgs) assert.ok(!m.content.text.includes(who(1).pn), "phone number leaked");
  const joined = msgs.map((m) => m.content.text).join("\n");
  assert.ok(joined.includes("المتصدرون") && joined.includes("أول من سجّل اليوم") && joined.includes("ختام اليوم"));
  const aiMsg = msgs.find((m) => m.content.text.includes("Asta Fajr AI"));
  assert.ok(aiMsg, "AI analysis message missing");
  assert.ok(msgs.indexOf(aiMsg) > 1);
  assert.equal(msgs.filter((m) => m.content.text.includes("تقرير حملة صلاة الفجر")).length, 1);
});

test("Mention lists are split into several messages within limits", () => {
  const members = {};
  const rows = [];
  for (let i = 0; i < 120; i++) {
    members[`m${i}`] = { id: `m${i}`, lid: `7000${i}`, pn: "" };
    rows.push({ memberId: `m${i}`, at: 1_700_000_000_000 + i * 1000, order: i + 1 });
  }
  const parts = X.participantsParts({ rows, members, totals: new Map() });
  assert.ok(parts.length >= 4);
  assert.equal(parts.reduce((a, p) => a + p.mentions.length, 0), 120);
  for (const p of parts) assert.ok(p.mentions.length <= 35 && p.text.length < 4000);
});

test("AI failure never affects registration, closing or the base report", async () => {
  const env = makeEnv();
  env.aiNet.mode = "down";
  await openDay(env);
  assert.equal((await press(env, who(1))).status, "registered");
  await closeDay(env);
  assert.equal(env.stores.state.read().days[DAY].status, "closed");
  const msgs = adminMessages(env);
  assert.ok(msgs[0].content.text.includes("سجّلوا:* 1"));
  assert.ok(!msgs.some((m) => m.content.text.includes("Asta Fajr AI")));
  assert.ok(env.aiNet.calls >= 1);
});

test("AI output that invents numbers, mentions, links or blame is rejected", async () => {
  const allowed = collectAllowedNumbers({ registered: 3, rate: 33.3, date: "الأحد 29 نوفمبر 2026" });
  assert.equal(validateOutput("سجل ٣ بنسبة 33.3% في 29 نوفمبر", { kind: "daily", allowedNumbers: allowed }).ok, true);
  assert.equal(validateOutput("سجل 57 عضوًا", { kind: "daily", allowedNumbers: allowed }).ok, false);
  assert.equal(validateOutput("شكرًا @201111111111", { kind: "daily", allowedNumbers: allowed }).ok, false);
  assert.equal(validateOutput("زوروا https://x.example", { kind: "daily", allowedNumbers: allowed }).ok, false);
  assert.equal(validateOutput("الأعضاء كسالى", { kind: "daily", allowedNumbers: allowed }).ok, false);
  assert.equal(validateOutput("hello", { kind: "daily", allowedNumbers: allowed }).ok, false);
  assert.equal(validateOutput("بارك الله في يومكم 5", { kind: "encourage", allowedNumbers: allowed }).ok, false);
  const env = makeEnv();
  env.aiNet.text = "سجّل اليوم 999 من المشاركين";
  await openDay(env);
  await press(env, who(1));
  await closeDay(env);
  assert.ok(!adminMessages(env).some((m) => m.content.text.includes("999")));
  assert.ok(!adminMessages(env).some((m) => m.content.text.includes("Asta Fajr AI")));
});

test("AI provider and model are configurable and keys come from the environment only", () => {
  const base = { DEEPSEEK_API_KEY: "a", GROQ_API_KEY: "b", OPENAI_API_KEY: "c" };
  assert.equal(resolveConfig({ provider: "deepseek", model: "" }, base).base, "https://api.deepseek.com");
  const g = resolveConfig({ provider: "groq", model: "my-model" }, base);
  assert.equal(g.model, "my-model");
  assert.ok(g.base.includes("groq"));
  assert.equal(resolveConfig({ provider: "openai", model: "" }, {}).reason, "no_key");
  assert.equal(resolveConfig({ provider: "custom", model: "m" }, { FAJR_AI_API_KEY: "k" }).reason, "no_base_url");
  assert.equal(resolveConfig({ provider: "custom", model: "m" }, { FAJR_AI_API_KEY: "k", FAJR_AI_BASE_URL: "https://x.test/v1" }).ok, true);
});

test("AI circuit breaker pauses after repeated failures", async () => {
  const env = makeEnv();
  env.aiNet.mode = "down";
  for (let i = 0; i < 3; i++) await env.ai.generate("encourage", {}).catch(() => {});
  const calls = env.aiNet.calls;
  await env.ai.generate("encourage", {}).catch((e) => assert.equal(e.code, "paused"));
  assert.equal(env.aiNet.calls, calls);
  env.clock.t += 11 * 60_000;
  env.aiNet.mode = "ok";
  env.aiNet.text = "صباح مبارك بطاعة الله";
  assert.equal(typeof (await env.ai.generate("encourage", {})), "string");
});

test("Restart during registration: state survives, no second campaign message, registration continues", async () => {
  const env = makeEnv();
  await openDay(env);
  await press(env, who(1), { id: "P1" });
  const token = env.stores.state.read().days[DAY].token;
  env.svc.stop();
  const svc2 = new FajrService({ stores: createFajrStores(env.folder), prayer: new PrayerTimes({ stores: createFajrStores(env.folder), now: env.clock.now, request: env.prayer.request, log: () => {} }), ai: env.ai, transport: env.transport, now: env.clock.now, log: () => {}, sleep: async () => {}, sendDelayMs: 0 });
  svc2.attach(env.sock);
  env.clock.set(DAY, "05:40");
  await svc2.tick();
  await svc2.idle();
  assert.equal(env.sock.native.length, 1);
  assert.equal(env.stores.state.read().days[DAY].token, token);
  const r = await svc2.handlePress({ sock: env.sock, msg: pressMsg(GROUP, who(2), "P2"), chatId: GROUP, press: { id: `fajr:reg:${DAY}:${token}`, quotedId: env.sock.native[0].key.id } });
  assert.equal(r.status, "registered");
  const dup = await svc2.handlePress({ sock: env.sock, msg: pressMsg(GROUP, who(1), "P3"), chatId: GROUP, press: { id: `fajr:reg:${DAY}:${token}`, quotedId: env.sock.native[0].key.id } });
  assert.equal(dup.status, "duplicate");
});

test("Restart after sunrise: closes once, sends one report, no duplicates after more restarts", async () => {
  const env = makeEnv();
  await openDay(env);
  await press(env, who(1));
  env.svc.stop();
  env.clock.set(DAY, "08:00");
  for (let i = 0; i < 3; i++) {
    const stores = createFajrStores(env.folder);
    const svc = new FajrService({ stores, prayer: new PrayerTimes({ stores, now: env.clock.now, request: env.prayer.request, log: () => {} }), ai: new FajrAI({ stores, now: env.clock.now, getSettings: () => stores.getSettings(), env: { DEEPSEEK_API_KEY: "k" }, request: env.ai.request, log: () => {} }), transport: env.transport, now: env.clock.now, log: () => {}, sleep: async () => {}, sendDelayMs: 0 });
    svc.attach(env.sock);
    await svc.tick();
    await svc.idle();
    await svc.tick();
    await svc.idle();
  }
  const mains = adminMessages(env).filter((m) => m.content.text.includes("تقرير حملة صلاة الفجر"));
  assert.equal(mains.length, 1);
  assert.equal(adminMessages(env).filter((m) => m.content.text.includes("Asta Fajr AI")).length, 1);
  assert.equal(env.sock.native.length, 1);
  assert.equal(env.stores.state.read().days[DAY].status, "closed");
});

test("Restart before Fajr: nothing is sent early and the day opens on time", async () => {
  const env = makeEnv();
  await step(env);
  env.svc.stop();
  const stores = createFajrStores(env.folder);
  const svc = new FajrService({ stores, prayer: new PrayerTimes({ stores, now: env.clock.now, request: env.prayer.request, log: () => {} }), ai: env.ai, transport: env.transport, now: env.clock.now, log: () => {}, sleep: async () => {}, sendDelayMs: 0 });
  svc.attach(env.sock);
  env.clock.set(DAY, "04:00");
  await svc.tick();
  await svc.idle();
  assert.equal(env.sock.native.length, 0);
  env.clock.set(DAY, "05:11");
  await svc.tick();
  await svc.idle();
  assert.equal(env.sock.native.length, 1);
});

test("Bot offline for the whole window: day is marked missed, no fake report", async () => {
  const env = makeEnv();
  await step(env);
  env.clock.set(DAY, "07:30");
  await step(env);
  assert.equal(env.stores.state.read().days[DAY].status, "missed");
  assert.equal(env.sock.native.length, 0);
  const msgs = adminMessages(env);
  assert.ok(msgs.every((m) => !m.content.text.includes("تقرير حملة صلاة الفجر")));
  assert.ok(msgs.some((m) => m.content.text.includes("لم تعمل الحملة")));
});

test("Prayer API down at Fajr: no unverified opening; stale times within 3 days are flagged", async () => {
  const env = makeEnv({ startTime: "02:00" });
  env.net.down = true;
  env.clock.set(DAY, "05:20");
  await step(env);
  assert.equal(env.stores.state.read().days[DAY], undefined);
  assert.equal(env.sock.native.length, 0);
  assert.ok(adminMessages(env).some((m) => m.content.text.includes("تعذر الحصول على مواقيت موثوقة")));
  env.net.down = false;
  const s = env.stores.getSettings();
  await env.prayer.ensure(["2026-11-27"], s, { force: true });
  env.net.down = true;
  env.prayer.backoff.clear();
  env.clock.set(DAY, "05:25");
  env.svc.refreshed.add(DAY);
  await step(env);
  const st = env.stores.state.read().days[DAY];
  assert.equal(st.status, "open");
  assert.equal(st.stale, true);
  assert.ok(env.sock.native[0].view.text.includes("آخر تحديث متاح"));
});

test("Fresh times replace the cache every day and update a not-yet-open day", async () => {
  const env = makeEnv();
  await step(env);
  assert.equal(env.stores.state.read().days[DAY].fajr, FAJR);
  env.net.fajr = "05:12";
  env.net.sunrise = "06:37";
  env.svc.refreshed.delete(DAY);
  env.clock.set(DAY, "04:00");
  await step(env);
  assert.equal(env.stores.state.read().days[DAY].fajr, "05:12");
  await openDay(env);
  env.clock.set(DAY, "05:12");
  await step(env);
  assert.equal(env.stores.state.read().days[DAY].status, "open");
  env.net.fajr = "05:30";
  env.svc.refreshed.delete(DAY);
  env.stores.times.updateSync((d) => { delete d.days[DAY]; });
  await step(env);
  assert.equal(env.stores.state.read().days[DAY].fajr, "05:12");
});

test("Summer time: times are frozen as exact instants in Cairo local time", async () => {
  const env = makeEnv({ startDate: "2026-07-01", fajr: "03:20", sunrise: "05:40", startTime: "01:00" });
  env.clock.set("2026-07-01", "03:20");
  await step(env);
  const st = env.stores.state.read().days["2026-07-01"];
  assert.equal(new Date(st.fajrAt).toISOString(), "2026-07-01T00:20:00.000Z");
  assert.equal(st.status, "open");
});

test("Outbox: failed sends are retried safely without duplicating parts", async () => {
  const env = makeEnv();
  await openDay(env);
  for (let n = 1; n <= 3; n++) await press(env, who(n));
  env.sock.failAdmin = 2;
  await closeDay(env);
  const sentBefore = adminMessages(env).filter((m) => m.content.text.includes("تقرير حملة")).length;
  assert.equal(sentBefore, 0);
  const entry = env.stores.reports.read().entries.find((e) => e.key === `daily:${DAY}`);
  assert.equal(entry.status, "pending");
  assert.ok(entry.attempts >= 1);
  env.clock.t += 60_000;
  await step(env);
  env.clock.t += 120_000;
  await step(env);
  const final = env.stores.reports.read().entries.find((e) => e.key === `daily:${DAY}`);
  assert.equal(final.status, "sent");
  const mains = adminMessages(env).filter((m) => m.content.text.includes("تقرير حملة صلاة الفجر"));
  assert.equal(mains.length, 1);
  const total = adminMessages(env).filter((m) => !m.content.text.includes("Asta Fajr AI")).length;
  assert.equal(total, final.partCount);
});

test("Admin group unreachable: report stays queued and is delivered when it recovers", async () => {
  const env = makeEnv();
  await openDay(env);
  await press(env, who(1));
  env.sock.failAdmin = 1000;
  await closeDay(env);
  for (let i = 0; i < 3; i++) {
    env.clock.t += 20 * 60_000;
    await step(env);
  }
  assert.equal(env.stores.reports.read().entries.find((e) => e.key === `daily:${DAY}`).status, "pending");
  env.sock.failAdmin = 0;
  env.clock.t += 20 * 60_000;
  await step(env);
  assert.equal(env.stores.reports.read().entries.find((e) => e.key === `daily:${DAY}`).status, "sent");
});

test("Statistics: streaks, best streak, rates, leaders, weekly comparison", () => {
  const days = ["2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24", "2026-11-28", "2026-11-29"];
  const regs = {
    "2026-11-21": { a: { at: 1, order: 1 }, b: { at: 2, order: 2 } },
    "2026-11-22": { a: { at: 1, order: 1 }, b: { at: 2, order: 2 } },
    "2026-11-23": { a: { at: 1, order: 1 } },
    "2026-11-24": { b: { at: 1, order: 1 }, a: { at: 2, order: 2 } },
    "2026-11-28": { a: { at: 1, order: 1 } },
    "2026-11-29": { b: { at: 1, order: 1 } },
  };
  const dayInfo = Object.fromEntries(days.map((d) => [d, { status: d === "2026-11-29" ? "open" : "closed", openedAt: 1 }]));
  const ds = { days, regs, dayInfo, members: {} };
  const a = S.memberProfile(ds, "a", { asOf: "2026-11-29" });
  assert.equal(a.total, 5);
  assert.equal(a.bestStreak, 5);
  assert.equal(a.currentStreak, 5);
  const b = S.memberProfile(ds, "b", { asOf: "2026-11-29" });
  assert.equal(b.total, 4);
  assert.equal(b.bestStreak, 2);
  assert.equal(b.currentStreak, 1);
  assert.equal(S.memberStreaks(ds, "a", "2026-11-29").current, 5);
  assert.equal(a.weekCount, 1);
  assert.equal(a.rate, 83.3);
  const lead = S.leaders(ds, "2026-11-29", { minDays: 3 });
  assert.equal(lead.firstToday.memberId, "b");
  assert.equal(lead.longestStreak[0].memberId, "a");
  assert.equal(lead.counts[0].memberId, "a");
  const ov = S.overview(ds, { asOf: "2026-11-29" });
  assert.equal(ov.campaignDays, 6);
  assert.equal(ov.totalRegistrations, 9);
  assert.equal(ov.bestDay.count, 2);
  const cmp = S.compareWeeks(ov.weekly);
  assert.ok(cmp && cmp.direction === "down");
  const day = S.dayStats(ds, "2026-11-29", { totalMembers: 10 });
  assert.equal(day.rate, 10);
  assert.equal(day.notRegistered, 9);
  assert.equal(S.dayStats(ds, "2026-11-29").notRegistered, null);
});

test("Streaks are counted over campaign days, so a missed campaign day does not break them", () => {
  const days = ["2026-11-20", "2026-11-22"];
  const ds = { days, regs: { "2026-11-20": { a: { at: 1, order: 1 } }, "2026-11-22": { a: { at: 1, order: 1 } } }, dayInfo: { "2026-11-20": { status: "closed" }, "2026-11-22": { status: "closed" } }, members: {} };
  assert.equal(S.memberStreaks(ds, "a", "2026-11-22").best, 2);
});

test("Week and month reports are queued automatically with catch-up and no duplicates", async () => {
  const env = makeEnv({ startDate: "2026-11-28" });
  const dates = ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"];
  for (const d of dates) {
    env.clock.set(d, "03:00");
    await step(env);
    env.clock.set(d, FAJR);
    await step(env);
    await press(env, who(1), { date: d, id: `W${d}` });
    await press(env, who(2), { date: d, id: `V${d}` });
    env.clock.set(d, "06:40");
    await step(env);
  }
  const keys = env.stores.reports.read().entries.map((e) => e.key);
  assert.ok(keys.includes("weekly:2026-12-04"));
  assert.ok(keys.includes("monthly:2026-11-30"));
  assert.equal(keys.filter((k) => k === "weekly:2026-12-04").length, 1);
  assert.ok(keys.includes(`daily:${DAY}`));
  const texts = adminMessages(env).map((m) => m.content.text).join("\n");
  assert.ok(texts.includes("التقرير الأسبوعي") && texts.includes("التقرير الشهري"));
  const jobs = Object.keys(env.stores.state.read().aiJobs);
  assert.ok(jobs.includes("ai:weekly:2026-12-04") && jobs.includes("ai:monthly:2026-11-30"));
  assert.ok(texts.includes("التحليل الأسبوعي"));
});

test("AI encouragement line is prefetched and used, and the opening does not wait for it", async () => {
  const env = makeEnv();
  env.aiNet.text = "صباح الطاعة والنور، فلنبدأ يومنا بذكر الله.";
  env.clock.set(DAY, "04:00");
  await step(env);
  assert.equal(env.stores.state.read().aiLines[DAY], "صباح الطاعة والنور، فلنبدأ يومنا بذكر الله.");
  await openDay(env);
  assert.ok(env.sock.native[0].view.text.includes("صباح الطاعة والنور"));
  const env2 = makeEnv();
  env2.aiNet.mode = "down";
  env2.clock.set(DAY, "04:00");
  await step(env2);
  await openDay(env2);
  assert.equal(env2.sock.native.length, 1);
});

test("Native button payloads from real devices are parsed for all response shapes", () => {
  const id = `fajr:reg:${DAY}:abcdef12`;
  const native = { interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: JSON.stringify({ id }) }, contextInfo: { stanzaId: "N1" } } };
  assert.deepEqual(extractPress(native), { id, quotedId: "N1", via: "native" });
  const wrapped = { ephemeralMessage: { message: native } };
  assert.equal(extractPress(wrapped).id, id);
  assert.equal(extractPress({ buttonsResponseMessage: { selectedButtonId: id } }).id, id);
  assert.equal(extractPress({ conversation: "hi" }), null);
});

test("Plugin permissions: developer-only controls, admin-group follow-up commands, outsiders blocked", async () => {
  const plugin = (await import(pathToFileURL(path.join(ROOT, "plugins", "جروب", "fajr.js")).href)).default;
  const { getFajr } = await import("./index.js");
  const svc = getFajr();
  const env = makeEnv();
  svc.stores.updateSettings({ enabled: false, campaignGroup: null, adminGroup: null });
  svc.prayer.request = env.prayer.request;
  svc.prayer.now = env.clock.now;
  svc.now = env.clock.now;
  svc.ai.request = env.ai.request;
  svc.ai.now = env.clock.now;
  svc.ai.env = { DEEPSEEK_API_KEY: "k" };
  svc.sleep = async () => {};
  svc.sendDelayMs = 0;
  svc.transport = env.transport;
  const sock = env.sock;
  svc.attach(sock);
  const DEV = { pn: "201000000009@s.whatsapp.net", lid: null };
  const run = async (text, { chat, sender, dev = false, fromMe = false } = {}) => {
    const before = sock.sent.length;
    const parts = text.replace(/^\./, "").split(/\s+/);
    const msg = {
      key: { remoteJid: chat, participant: chat.endsWith("@g.us") ? sender.lid ? `${sender.lid}@lid` : sender.pn : undefined, participantAlt: sender.lid ? sender.pn : undefined, fromMe, id: `X${Math.random()}` },
      sender: { pn: sender.pn, lid: sender.lid ? `${sender.lid}@lid` : null },
      isHardcodedOwner: dev,
      senderLevel: dev ? 4 : 0,
      command: parts[0],
      message: { conversation: text },
    };
    await plugin.execute({ sock, msg, args: parts.slice(1) });
    return sock.sent.slice(before).map((m) => m.content.text || "");
  };
  const member = { pn: "201222222222@s.whatsapp.net", lid: "5550001" };
  const stranger = { pn: "201333333333@s.whatsapp.net", lid: "8880001" };
  let out = await run(".حملة الفجر تعيين الادمن", { chat: ADMIN, sender: member });
  assert.deepEqual(out, []);
  assert.equal(svc.settings().adminGroup, null);
  out = await run(".حملة الفجر تعيين الادمن", { chat: ADMIN, sender: DEV, dev: true });
  assert.ok(out[0].includes("تم تعيين"));
  assert.equal(svc.settings().adminGroup, ADMIN);
  out = await run(".حملة الفجر تعيين الادمن", { chat: OTHER, sender: member });
  assert.equal(svc.settings().adminGroup, ADMIN);
  out = await run(".حملة الفجر تعيين الجروب", { chat: ADMIN, sender: DEV, dev: true });
  assert.ok(out[0].includes("معيّن بالفعل"));
  out = await run(".حملة الفجر تعيين الجروب", { chat: GROUP, sender: DEV, dev: true });
  assert.ok(out[0].includes("تم تعيين"));
  out = await run(".حملة الفجر تشغيل", { chat: ADMIN, sender: member });
  assert.deepEqual(out, []);
  assert.equal(svc.settings().enabled, false);
  out = await run(".حملة الفجر تشغيل", { chat: ADMIN, sender: DEV, dev: true });
  assert.ok(out[0].includes("تم تشغيل"));
  assert.equal(svc.settings().enabled, true);
  for (const cmd of [".حملة الفجر الموقع 10 10", ".حملة الفجر طريقة الحساب 3", ".حملة الفجر ضبط اعادة_ضبط", ".حملة الفجر ايقاف", ".حملة الفجر إعدادات AI ايقاف", ".حملة الفجر تحليل اقتراحات"]) {
    out = await run(cmd, { chat: ADMIN, sender: member });
    assert.deepEqual(out, [], `member must not run: ${cmd}`);
  }
  assert.equal(svc.settings().method, 5);
  assert.equal(svc.settings().enabled, true);
  assert.ok(Math.abs(svc.settings().location.latitude - 30.7144) < 1e-9);
  out = await run(".حملة الفجر الحالة", { chat: ADMIN, sender: member });
  assert.ok(out[0].includes("حالة حملة صلاة الفجر"));
  for (const cmd of [".حملة الفجر الحالة", ".حملة الفجر احصائيات", ".حملة الفجر المتصدرين", ".حملة الفجر سجل", ".حملة الفجر اسبوعي", ".حملة الفجر شهري", ".حملة الفجر مساعدة", ".حملة الفجر تقرير"]) {
    out = await run(cmd, { chat: ADMIN, sender: member });
    assert.ok(out.length >= 1 && out[0].length > 0, `member should run: ${cmd}`);
  }
  out = await run(".حملة الفجر الحالة", { chat: OTHER, sender: stranger });
  assert.deepEqual(out, []);
  out = await run(".حملة الفجر الحالة", { chat: stranger.pn, sender: stranger });
  assert.deepEqual(out, []);
  out = await run(".حملة الفجر الحالة", { chat: member.pn, sender: member });
  assert.ok(out[0].includes("حالة حملة"));
  out = await run(".حملة الفجر الحالة", { chat: GROUP, sender: member });
  assert.deepEqual(out, []);
  out = await run(".حملة الفجر الحالة", { chat: ADMIN, sender: stranger, fromMe: false });
  assert.ok(out.length >= 1);
  out = await run(".حملة الفجر الموقع 31.2 30.1 القاهرة", { chat: OTHER, sender: DEV, dev: true });
  assert.ok(out[0].includes("تم تحديث الموقع"));
  assert.equal(svc.settings().location.latitude, 31.2);
  out = await run(".حملة الفجر طريقة الحساب 3", { chat: OTHER, sender: DEV, dev: true });
  assert.equal(svc.settings().method, 3);
  out = await run(".حملة الفجر طريقة الحساب 99", { chat: OTHER, sender: DEV, dev: true });
  assert.equal(svc.settings().method, 3);
  out = await run(".حملة الفجر إعدادات AI موديل test-model", { chat: OTHER, sender: DEV, dev: true });
  assert.equal(svc.settings().ai.model, "test-model");
  out = await run(".حملة الفجر إعدادات AI مزود groq", { chat: OTHER, sender: DEV, dev: true });
  assert.equal(svc.settings().ai.provider, "groq");
  out = await run(".حملة الفجر ضبط تصفير", { chat: OTHER, sender: DEV, dev: true });
  assert.ok(out[0].includes("للتأكيد"));
  const log = svc.stores.adminLog.read().entries;
  assert.ok(log.some((e) => e.op.startsWith("denied:") && e.ok === false));
  assert.ok(log.every((e) => !String(e.actor).includes("2013")));
  svc.stop();
});

test("Developer start requires both groups and rejects identical groups", async () => {
  const env = makeEnv();
  env.stores.updateSettings({ enabled: false, adminGroup: null });
  assert.deepEqual(env.svc.enable({ actor: "1" }), { ok: false, error: "missing", missing: ["جروب الإدارة"] });
  assert.equal(env.svc.setGroup("admin", GROUP, { actor: "1" }).error, "same_group");
  assert.equal(env.svc.setGroup("admin", "x@s.whatsapp.net", { actor: "1" }).error, "not_group");
  assert.equal(env.svc.setGroup("admin", ADMIN, { actor: "1" }).ok, true);
  assert.equal(env.svc.enable({ actor: "1" }).ok, true);
});

test("Stop closes the open day, keeps data and queues its report", async () => {
  const env = makeEnv();
  await openDay(env);
  await press(env, who(1));
  const r = await env.svc.disable({ actor: "1" });
  await env.svc.idle();
  assert.deepEqual(r.closed, [DAY]);
  assert.equal(env.stores.state.read().days[DAY].status, "closed");
  assert.equal((await press(env, who(2))).status, "disabled");
  assert.equal(Object.keys(env.stores.registrations.read().days[DAY]).length, 1);
  assert.ok(adminMessages(env).some((m) => m.content.text.includes("تقرير حملة صلاة الفجر")));
});

test("Reset keeps participant history; wipe needs a backup and clears everything", async () => {
  const env = makeEnv();
  await openDay(env);
  await press(env, who(1));
  await closeDay(env);
  env.svc.resetSystem({ actor: "1" });
  assert.equal(Object.keys(env.stores.registrations.read().days[DAY]).length, 1);
  assert.equal(env.stores.getSettings().enabled, false);
  const w = env.svc.wipeAll({ actor: "1" });
  assert.ok(fs.existsSync(path.join(w.backup, "registrations.json")));
  assert.deepEqual(env.stores.registrations.read().days, {});
  assert.equal(Object.keys(env.stores.participants.read().members).length, 0);
});

test("Data survives a restart (separate stores per concern)", async () => {
  const env = makeEnv();
  await openDay(env);
  await press(env, who(1));
  for (const f of ["settings.json", "participants.json", "registrations.json", "prayer-times.json", "state.json"]) assert.ok(fs.existsSync(path.join(env.folder, f)), f);
  const again = createFajrStores(env.folder);
  assert.equal(Object.keys(again.registrations.read().days[DAY]).length, 1);
  assert.equal(Object.values(again.participants.read().members)[0].name, "User1");
});

test("Plain-language honesty: reports never claim non-registration means not praying", () => {
  const sample = X.dailyMainText({ dateKey: DAY, times: { fajrAt: clockOf(DAY, FAJR), sunriseAt: clockOf(DAY, SUNRISE) }, stats: { count: 1, notRegistered: 8, rate: 11.1 }, totalMembers: 9 });
  assert.ok(sample.includes("وعدم التسجيل لا يعني بالضرورة عدم الصلاة"));
  assert.ok(sample.includes("إقرار ذاتي"));
});

function privateMsg(person, id, extra = {}) {
  return { key: { remoteJid: `${person.lid}@lid`, id }, pushName: person.name || "", ...extra };
}

async function privateReg(env, person, id = `P${Math.random().toString(36).slice(2)}`) {
  const before = env.sock.sent.length;
  const result = await env.svc.handlePrivateRegistration({ sock: env.sock, msg: privateMsg(person, id), identity: { pn: "", lid: person.lid } });
  return { result, replies: env.sock.sent.slice(before) };
}

test("Private registration: works while the group stays closed, replies only in private, once per day", async () => {
  const env = makeEnv();
  await openDay(env);
  const groupBefore = env.sock.sent.filter((m) => m.jid === GROUP).length;
  const a = await privateReg(env, who(1));
  assert.equal(a.result.status, "registered");
  assert.equal(a.replies.length, 1);
  assert.equal(a.replies[0].jid, "10001@lid");
  assert.ok(a.replies[0].content.text.includes("تم تسجيلك"));
  const b = await privateReg(env, who(1));
  assert.equal(b.result.status, "duplicate");
  assert.ok(b.replies[0].content.text.includes("مسجّل بالفعل"));
  assert.equal(Object.keys(env.stores.registrations.read().days[DAY]).length, 1);
  assert.equal(Object.values(env.stores.registrations.read().days[DAY])[0].via, "private");
  assert.equal(env.sock.sent.filter((m) => m.jid === GROUP).length, groupBefore);
});

test("Private registration: non-members, closed and not-yet-open windows are rejected with a private reply", async () => {
  const env = makeEnv();
  env.clock.set(DAY, "04:00");
  await step(env);
  let r = await privateReg(env, who(1));
  assert.equal(r.result.status, "not_open");
  await openDay(env);
  r = await privateReg(env, { lid: "7770001", name: "Stranger" });
  assert.equal(r.result.status, "not_member");
  assert.ok(r.replies[0].content.text.includes("أعضاء جروب الحملة"));
  assert.deepEqual(env.stores.registrations.read().days[DAY] || {}, {});
  await closeDay(env);
  r = await privateReg(env, who(2));
  assert.equal(r.result.status, "closed");
  assert.ok(r.replies[0].content.text.includes("انتهى وقت التسجيل"));
  env.stores.updateSettings({ enabled: false });
  r = await privateReg(env, who(3));
  assert.equal(r.result.status, "disabled");
});

test("Private registration: same member via button and private chat is one record, bot and groups are ignored", async () => {
  const env = makeEnv();
  await openDay(env);
  assert.equal((await press(env, who(1))).status, "registered");
  const r = await privateReg(env, who(1));
  assert.equal(r.result.status, "duplicate");
  assert.equal(Object.keys(env.stores.registrations.read().days[DAY]).length, 1);
  const fromMe = await env.svc.handlePrivateRegistration({ sock: env.sock, msg: { key: { remoteJid: "10001@lid", fromMe: true, id: "FM1" } }, identity: { pn: "", lid: "10001" } });
  assert.equal(fromMe.status, "ignored");
  const inGroup = await env.svc.handlePrivateRegistration({ sock: env.sock, msg: { key: { remoteJid: GROUP, id: "G1" } }, identity: { pn: "", lid: "10002" } });
  assert.equal(inGroup.status, "ignored");
  const same = await env.svc.handlePrivateRegistration({ sock: env.sock, msg: privateMsg(who(4), "SAME1"), identity: { pn: "", lid: "10004" } });
  const replay = await env.svc.handlePrivateRegistration({ sock: env.sock, msg: privateMsg(who(4), "SAME1"), identity: { pn: "", lid: "10004" } });
  assert.equal(same.status, "registered");
  assert.equal(replay.status, "ignored");
});

test("Private registration: phone-number identity is linked to the group's LID entry", async () => {
  const env = makeEnv();
  await openDay(env);
  env.sock.groups[GROUP].push({ id: "6660001@lid", phoneNumber: "201555555555@s.whatsapp.net" });
  const r = await env.svc.handlePrivateRegistration({ sock: env.sock, msg: { key: { remoteJid: "201555555555@s.whatsapp.net", id: "PN1" }, pushName: "Pn" }, identity: { pn: "201555555555", lid: "" } });
  assert.equal(r.status, "registered");
  assert.equal(r.member.lid, "6660001");
  assert.equal(r.member.pn, "201555555555");
  assert.equal((await press(env, { pn: "201555555555", lid: "6660001", name: "Pn" })).status, "duplicate");
  assert.equal(Object.keys(env.stores.participants.read().members).length, 1);
});

test("Campaign message has no link; the button is a CTA that opens the bot's private chat with the ready text", async () => {
  const env = makeEnv();
  await openDay(env);
  const view = env.sock.native[0].view;
  assert.ok(!view.text.includes("wa.me"));
  assert.ok(!view.text.includes("http"));
  assert.equal(view.ctas.length, 1);
  assert.equal(view.ctas[0].label, "🌙 أتممت صلاة الفجر");
  const url = new URL(view.ctas[0].url);
  assert.equal(url.hostname, "wa.me");
  assert.equal(url.pathname, "/201000000000");
  assert.equal(url.searchParams.get("text"), "صليت");
  assert.equal(groupMessages(env).length, 0);
});

test("Opening the CTA does not register anyone: only the private message does, and only the private chat is answered", async () => {
  const env = makeEnv();
  await openDay(env);
  assert.equal(env.stores.registrations.read().days[DAY], undefined);
  const r = await env.svc.handlePrivateRegistration({ sock: env.sock, msg: privateMsg(who(1), "CTA1"), identity: { pn: "", lid: "10001" } });
  assert.equal(r.status, "registered");
  const again = await env.svc.handlePrivateRegistration({ sock: env.sock, msg: privateMsg(who(1), "CTA2"), identity: { pn: "", lid: "10001" } });
  assert.equal(again.status, "duplicate");
  assert.equal(env.sock.sent.filter((m) => m.jid === GROUP).length, 0);
});

test("Campaign end: the campaign group gets the end notice then participant stats, once, with real mentions", async () => {
  const env = makeEnv();
  await openDay(env);
  await press(env, who(1));
  await press(env, who(2));
  await privateReg(env, who(3));
  const during = env.sock.sent.filter((m) => m.jid === GROUP).length;
  assert.equal(during, 0);
  await closeDay(env);
  const msgs = env.sock.sent.filter((m) => m.jid === GROUP && !m.content.text.includes("رسالة ختام الحملة"));
  assert.equal(msgs.length, 2);
  assert.ok(msgs[0].content.text.includes("انتهى وقت التسجيل"));
  assert.ok(msgs[1].content.text.includes("إحصائيات حملة اليوم"));
  assert.ok(msgs[1].content.text.includes("*عدد المشاركين:* 3"));
  assert.ok(msgs[1].content.text.includes("*أعضاء الجروب:* 9"));
  assert.ok(msgs[1].content.text.includes("*نسبة المشاركة:* 33.3%"));
  assert.ok(msgs[1].content.mentions.includes("10001@lid"));
  assert.ok(!/\d{10,}/.test(msgs[1].content.text.replace(/@\d+/g, "")));
  assert.ok(adminMessages(env).some((m) => m.content.text.includes("تقرير حملة صلاة الفجر")));
  for (let i = 0; i < 3; i++) await step(env);
  assert.equal(env.sock.sent.filter((m) => m.jid === GROUP && !m.content.text.includes("رسالة ختام الحملة")).length, 2);
});

test("Campaign end: zero participants still sends the notice and a gentle stats message", async () => {
  const env = makeEnv();
  await openDay(env);
  await closeDay(env);
  const msgs = env.sock.sent.filter((m) => m.jid === GROUP && !m.content.text.includes("رسالة ختام الحملة"));
  assert.equal(msgs.length, 2);
  assert.ok(msgs[1].content.text.includes("*عدد المشاركين:* 0"));
  assert.ok(msgs[1].content.text.includes("لم يسجّل أحد اليوم"));
});

test("Campaign end: an unreachable campaign group never blocks the admin report and is retried safely", async () => {
  const env = makeEnv();
  await openDay(env);
  await press(env, who(1));
  const realSend = env.sock.sendMessage.bind(env.sock);
  let blocked = true;
  env.sock.sendMessage = async (jid, content) => {
    if (jid === GROUP && blocked) throw new Error("not admin");
    return realSend(jid, content);
  };
  await closeDay(env);
  assert.ok(adminMessages(env).some((m) => m.content.text.includes("تقرير حملة صلاة الفجر")));
  assert.equal(env.sock.sent.filter((m) => m.jid === GROUP).length, 0);
  blocked = false;
  env.clock.t += 60 * 60_000;
  await step(env);
  await step(env);
  const msgs = env.sock.sent.filter((m) => m.jid === GROUP && !m.content.text.includes("رسالة ختام الحملة"));
  assert.equal(msgs.length, 2);
  assert.equal(adminMessages(env).filter((m) => m.content.text.includes("تقرير حملة صلاة الفجر")).length, 1);
});

test("Plugin: private registration command routes by chat type and ignores other groups", async () => {
  const plugin = (await import(pathToFileURL(path.join(ROOT, "plugins", "جروب", "fajr.js")).href)).default;
  const { getFajr } = await import("./index.js");
  const svc = getFajr();
  const calls = [];
  const origPrivate = svc.handlePrivateRegistration;
  const origCommand = svc.handleCommandRegistration;
  svc.handlePrivateRegistration = async (a) => { calls.push(["private", a.identity]); return { status: "ok" }; };
  svc.handleCommandRegistration = async (a) => { calls.push(["group", a.chatId]); return { status: "ok" }; };
  svc.stores.updateSettings({ campaignGroup: GROUP, adminGroup: ADMIN });
  const sock = { async sendMessage() { return { key: { id: "x" } }; } };
  const mk = (chat, command, args) => ({ key: { remoteJid: chat, id: `Z${Math.random()}`, participant: chat.endsWith("@g.us") ? "10001@lid" : undefined }, sender: { pn: "201111111111@s.whatsapp.net", lid: "10001@lid" }, pushName: "U", command, message: { conversation: "x" } });
  try {
    await plugin.execute({ sock, msg: mk("10001@lid", "صليت", []), args: [] });
    await plugin.execute({ sock, msg: mk("10001@lid", "حملة", ["الفجر", "تسجيل"]), args: ["الفجر", "تسجيل"] });
    await plugin.execute({ sock, msg: mk("10001@lid", "فجر", ["تسجيل"]), args: ["تسجيل"] });
    await plugin.execute({ sock, msg: mk(GROUP, "صليت", []), args: [] });
    await plugin.execute({ sock, msg: mk(OTHER, "صليت", []), args: [] });
  } finally {
    svc.handlePrivateRegistration = origPrivate;
    svc.handleCommandRegistration = origCommand;
  }
  assert.deepEqual(calls.map((c) => c[0]), ["private", "private", "private", "group"]);
  assert.equal(calls[0][1].lid, "10001");
  assert.equal(calls[0][1].pn, "201111111111");
  assert.ok(plugin.AstaPlugin.command.includes("صليت"));
});

test("AI test command support: failure reason is kept, resume clears the pause", async () => {
  const env = makeEnv();
  env.aiNet.mode = "down";
  for (let i = 0; i < 3; i++) await env.ai.generate("daily", {}).catch(() => {});
  assert.equal(env.ai.status().paused, true);
  assert.ok(env.ai.status().lastError);
  env.ai.resume();
  assert.equal(env.ai.status().paused, false);
  env.aiNet.mode = "ok";
  await env.ai.generate("encourage", {}).catch(() => {});
  assert.equal(env.ai.status().lastError, null);
});

const groupTexts = (env) => env.sock.sent.filter((m) => m.jid === GROUP).map((m) => m.content.text);

test("AI group messages: one reminder before closing with live counts, one closing message after, each once", async () => {
  const env = makeEnv();
  env.aiNet.text = () => (env.aiNet.calls % 2 === 0 ? "نسأل الله أن يتقبّل منكم ويعينكم على فجر الغد." : "سجّل حتى الآن 2 من 9 وباقي 29 دقيقة، فبادروا بالتسجيل قبل الشروق بإذن الله.");
  await openDay(env);
  await press(env, who(1));
  await press(env, who(2));
  env.clock.set(DAY, "06:00");
  await step(env);
  assert.equal(groupTexts(env).length, 0);
  env.clock.set(DAY, "06:06");
  await step(env);
  await step(env);
  const mid = groupTexts(env);
  assert.equal(mid.length, 1);
  assert.ok(mid[0].includes("تذكير حملة الفجر"));
  assert.ok(env.stores.state.read().days[DAY].progressQueued);
  for (let i = 0; i < 3; i++) await step(env);
  assert.equal(groupTexts(env).length, 1);
  await closeDay(env);
  await step(env);
  await step(env);
  const all = groupTexts(env);
  assert.ok(all.some((t) => t.includes("انتهى وقت التسجيل")));
  assert.ok(all.some((t) => t.includes("إحصائيات حملة اليوم")));
  assert.equal(all.filter((t) => t.includes("رسالة ختام الحملة")).length, 1);
  for (let i = 0; i < 3; i++) await step(env);
  assert.equal(groupTexts(env).filter((t) => t.includes("رسالة ختام الحملة")).length, 1);
  assert.equal(groupTexts(env).filter((t) => t.includes("تذكير حملة الفجر")).length, 1);
});

test("AI group messages: when the AI fails the reminder falls back to a fixed text with real numbers", async () => {
  const env = makeEnv();
  env.aiNet.mode = "down";
  await openDay(env);
  await press(env, who(1));
  env.clock.set(DAY, "06:06");
  await step(env);
  await step(env);
  const mid = groupTexts(env);
  assert.equal(mid.length, 1);
  assert.ok(mid[0].includes("سجّل حتى الآن 1 من المشاركين من 9 عضوًا"));
  assert.ok(mid[0].includes("صليت"));
  await closeDay(env);
  await step(env);
  assert.equal(groupTexts(env).filter((t) => t.includes("رسالة ختام الحملة")).length, 0);
  assert.ok(adminMessages(env).some((m) => m.content.text.includes("تقرير حملة صلاة الفجر")));
});

test("AI group messages: invented numbers are rejected and replaced by the fixed reminder", async () => {
  const env = makeEnv();
  env.aiNet.text = "سجّل 77 عضوًا حتى الآن، فبارك الله فيكم.";
  await openDay(env);
  await press(env, who(1));
  env.clock.set(DAY, "06:06");
  await step(env);
  await step(env);
  const mid = groupTexts(env);
  assert.equal(mid.length, 1);
  assert.ok(!mid[0].includes("77"));
  assert.ok(mid[0].includes("سجّل حتى الآن 1"));
});

test("AI group messages: can be switched off without touching the base campaign or the admin analysis", async () => {
  const env = makeEnv();
  env.svc.setAi({ groupMessages: false }, { actor: "1" });
  assert.equal(env.ai.status().groupMessages, false);
  await openDay(env);
  await press(env, who(1));
  env.clock.set(DAY, "06:06");
  await step(env);
  await step(env);
  assert.equal(groupTexts(env).length, 0);
  await closeDay(env);
  await step(env);
  await step(env);
  const texts = groupTexts(env);
  assert.ok(texts.some((t) => t.includes("إحصائيات حملة اليوم")));
  assert.ok(!texts.some((t) => t.includes("رسالة ختام الحملة") || t.includes("تذكير حملة الفجر")));
  assert.ok(adminMessages(env).some((m) => m.content.text.includes("تحليل اليوم")));
  env.svc.setAi({ groupMessages: true }, { actor: "1" });
  assert.equal(env.ai.status().groupMessages, true);
});

test("AI group messages: restart does not repeat the reminder", async () => {
  const dir = fs.mkdtempSync(path.join(TMP, "restart-"));
  const env = makeEnv({ dir });
  await openDay(env);
  await press(env, who(1));
  env.clock.set(DAY, "06:06");
  await step(env);
  await step(env);
  assert.equal(groupTexts(env).filter((t) => t.includes("تذكير حملة الفجر")).length, 1);
  const again = makeEnv({ dir, startTime: "06:10" });
  again.stores.updateSettings({ enabled: true, campaignGroup: GROUP, adminGroup: ADMIN });
  await step(again);
  await step(again);
  assert.equal(again.sock.sent.filter((m) => m.jid === GROUP && m.content.text.includes("تذكير حملة الفجر")).length, 0);
});

for (const { name, fn } of queue) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL - ${name}\n${err?.stack || err}`);
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
