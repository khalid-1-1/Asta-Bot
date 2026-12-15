import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-rep-"));
process.env.DASHBOARD_DATA_DIR = dataDir;

const store = await import("../dashboard/lib/reports-store.js");
const { createReportForwarder, formatReportMessage, isValidGroupJid } = await import("../core/reports/forwarder.js");
const admin = (await import("../plugins/إعدادات/reports-admin.js")).default;
const reportCmd = (await import("../plugins/إعدادات/report.js")).default;

const GROUP = "120363111111111111@g.us";
const mk = (o = {}) => store.createReport({ type: "bug", source: "web", message: "الأمر مش شغال خالص", contact: "01012345678", ...o }, { dataDir });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeSock({ failTimes = 0 } = {}) {
  const sent = [];
  let fails = failTimes;
  return { sent, sendMessage: async (jid, content) => { if (fails > 0) { fails--; throw new Error("connection closed"); } sent.push({ jid, text: content.text }); return {}; } };
}

test("group jid validation", () => {
  assert.equal(isValidGroupJid(GROUP), true);
  assert.equal(isValidGroupJid(""), false);
  assert.equal(isValidGroupJid("201000000000@s.whatsapp.net"), false);
});

test("first run baselines old reports, then every new report from any source is forwarded once", async () => {
  mk({ message: "بلاغ قديم موجود قبل التشغيل" });
  const f = createReportForwarder({ getGroupJid: () => GROUP, dataDir, sendGapMs: 0, log: { warn() {} } });
  const sock = fakeSock();
  f.attach(sock);
  await wait(50);
  assert.equal(sock.sent.length, 0);

  mk({ source: "web", message: "من الموقع زائر" });
  mk({ source: "web-user", username: "khaled_u", accountId: "acc_7", message: "من الداشبورد مستخدم" });
  mk({ source: "whatsapp", senderNumber: "201000000009", accountId: "acc_9", contact: "201000000009", message: "من واتساب بوت فرعي" });
  await f.tick();
  assert.equal(sock.sent.length, 3);
  assert.ok(sock.sent.every((s) => s.jid === GROUP));
  const all = sock.sent.map((x) => x.text).join("\n");
  assert.match(all, /الموقع/);
  assert.match(all, /@khaled_u/);
  assert.match(all, /\+201000000009/);
  await f.tick();
  assert.equal(sock.sent.length, 3);
  f.stop();
});

test("while the main bot is disconnected nothing is lost: reports queue and are delivered after reconnect, in order", async () => {
  const f = createReportForwarder({ getGroupJid: () => GROUP, dataDir, sendGapMs: 0, log: { warn() {} } });
  const s1 = fakeSock();
  f.attach(s1);
  await f.tick();
  f.detach();
  mk({ message: "بلاغ أثناء انقطاع الاتصال رقم 1" });
  await wait(5);
  mk({ message: "بلاغ أثناء انقطاع الاتصال رقم 2" });
  await f.tick();
  assert.equal(s1.sent.length, 0);
  const s2 = fakeSock();
  f.attach(s2);
  await wait(50);
  await f.tick();
  assert.equal(s2.sent.length, 2);
  assert.match(s2.sent[0].text, /رقم 1/);
  assert.match(s2.sent[1].text, /رقم 2/);
  f.stop();
});

test("a failed send is retried later and never duplicated", async () => {
  const f = createReportForwarder({ getGroupJid: () => GROUP, dataDir, sendGapMs: 0, log: { warn() {} } });
  const sock = fakeSock({ failTimes: 1 });
  f.attach(sock);
  await wait(30);
  mk({ message: "بلاغ هيفشل إرساله مرة" });
  await f.tick();
  assert.equal(sock.sent.length, 0);
  await f.tick();
  assert.equal(sock.sent.length, 1);
  await f.tick();
  assert.equal(sock.sent.length, 1);
  f.stop();
});

test("state survives a restart: a new forwarder does not resend", async () => {
  const f = createReportForwarder({ getGroupJid: () => GROUP, dataDir, sendGapMs: 0, log: { warn() {} } });
  const sock = fakeSock();
  f.attach(sock);
  await wait(30);
  await f.tick();
  assert.equal(sock.sent.length, 0);
  f.stop();
});

test("no group configured: nothing is sent and nothing is marked as sent", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-rep2-"));
  const f = createReportForwarder({ getGroupJid: () => "", dataDir: dir, sendGapMs: 0, log: { warn() {} } });
  const sock = fakeSock();
  f.attach(sock);
  store.createReport({ type: "bug", source: "web", message: "بدون جروب محدد", contact: "01012345678" }, { dataDir: dir });
  await f.tick();
  assert.equal(sock.sent.length, 0);
  assert.equal(fs.existsSync(f.stateFile), false);
  f.stop();
});

const dev = () => ({ key: { remoteJid: "201000000001@s.whatsapp.net" } });

test("بلاغات lists every report in the dashboard, split into pages, with counts", async () => {
  for (let i = 0; i < 40; i++) mk({ message: `بلاغ رقم ${i} ` + "تفاصيل ".repeat(10) });
  const sock = fakeSock();
  await admin.execute({ sock, msg: dev(), args: [] });
  const texts = sock.sent.map((s) => s.text);
  const total = store.listReports({ limit: 500 }, { dataDir }).reports.length;
  assert.ok(texts.length > 1);
  assert.ok(texts.every((t) => t.length < 3600));
  assert.match(texts[0], new RegExp(`الإجمالي: ${total}`));
  const numbered = texts.join("\n").match(/\*\d+\.\*/g) || [];
  assert.equal(numbered.length, total);
});

test("بلاغات filters by status, shows details by short id and changes the status", async () => {
  const r = mk({ message: "بلاغ للتفاصيل والحالة" });
  const sock = fakeSock();
  await admin.execute({ sock, msg: dev(), args: [r.id.slice(-8)] });
  assert.match(sock.sent.at(-1).text, /بلاغ للتفاصيل والحالة/);
  await admin.execute({ sock, msg: dev(), args: ["حالة", r.id.slice(-8), "تم"] });
  assert.equal(store.getReport(r.id, { dataDir }).status, "resolved");
  sock.sent.length = 0;
  await admin.execute({ sock, msg: dev(), args: ["تم"] });
  assert.match(sock.sent[0].text, /\(تم\)/);
  assert.equal((sock.sent.map((s) => s.text).join("\n").match(/\*\d+\.\*/g) || []).length, store.listReports({ status: "resolved", limit: 500 }, { dataDir }).reports.length);
  await admin.execute({ sock, msg: dev(), args: ["zzzzzzzz"] });
  assert.match(sock.sent.at(-1).text, /مفيش بلاغ/);
});

test("بلاغات جروب gives the group jid only inside a group", async () => {
  const sock = fakeSock();
  await admin.execute({ sock, msg: { key: { remoteJid: GROUP } }, args: ["جروب"] });
  assert.match(sock.sent.at(-1).text, /120363111111111111@g\.us/);
  await admin.execute({ sock, msg: dev(), args: ["جروب"] });
  assert.match(sock.sent.at(-1).text, /جوه الجروب/);
});

test("the command is developer-only and the plugin file holds the group setting", async () => {
  assert.equal(admin.AstaPlugin.dev, "on");
  const src = fs.readFileSync(new URL("../plugins/إعدادات/report.js", import.meta.url), "utf8");
  assert.match(src, /createReport\(/);
  assert.ok(formatReportMessage(store.listReports({ limit: 1 }, { dataDir }).reports[0]).includes("بلاغ جديد"));
});

test("the user-facing بلاغ command still files a report into the same inbox", async () => {
  const before = store.listReportIds({ dataDir }).length;
  const sock = fakeSock();
  await reportCmd.execute({ sock, msg: { key: { remoteJid: "201000000077@s.whatsapp.net" } }, args: ["الأمر", "ارسم", "مش", "شغال", "|", "01012345678"], sender: { pn: "201000000077@s.whatsapp.net" } });
  assert.equal(store.listReportIds({ dataDir }).length, before + 1);
});
