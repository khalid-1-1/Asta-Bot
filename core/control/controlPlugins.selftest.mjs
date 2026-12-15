import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "asta-ctl-plugin-"));
fs.mkdirSync(path.join(root, "data"), { recursive: true });
process.env.ASTA_ACCOUNT_ID = "t1";
process.env.ASTA_ACCOUNT_ROOT_DIR = root;
process.env.ASTA_ACCOUNT_DATA_DIR = path.join(root, "data");
process.env.DEV_NUMBERS = "201000000000";

import { pathToFileURL, fileURLToPath } from "url";
const pluginsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins");
function findPlugin(file) {
  for (const d of fs.readdirSync(pluginsDir)) {
    const full = path.join(pluginsDir, d, file);
    if (fs.existsSync(full)) return pathToFileURL(full).href;
  }
  throw new Error(`plugin not found: ${file}`);
}
const { default: onOff } = await import(findPlugin("on-off.js"));
const { default: mode } = await import(findPlugin("access-mode.js"));
const { getControlEngine } = await import("./controlEngine.js");

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}

const G1 = "1200000000001@g.us", G2 = "1200000000002@g.us", PRIV = "201000000009@s.whatsapp.net";
function run(plugin, { chat, command, args = [], owner = true, dev = false, fromMe = false }) {
  const sent = [];
  const sock = { sendMessage: async (jid, content) => { sent.push(content.text); } };
  const msg = { key: { remoteJid: chat, fromMe }, isOwner: owner, isHardcodedOwner: dev, command };
  return plugin.execute({ sock, msg, args }).then(() => sent);
}
const engine = () => getControlEngine();

await test("on هنا turns on one group only", async () => {
  await run(onOff, { chat: G1, command: "on", args: ["هنا"] });
  assert.strictEqual(engine().evaluate({ chatId: G1 }).active, true);
  assert.strictEqual(engine().evaluate({ chatId: G2 }).active, false);
});

await test("bare off in a group stops only that group", async () => {
  await run(onOff, { chat: G2, command: "on" });
  await run(onOff, { chat: G1, command: "off" });
  assert.strictEqual(engine().evaluate({ chatId: G1 }).active, false);
  assert.strictEqual(engine().evaluate({ chatId: G2 }).active, true);
});

await test("off الجروبات blocks local on and explains why", async () => {
  await run(onOff, { chat: PRIV, command: "off", args: ["الجروبات"] });
  const sent = await run(onOff, { chat: G1, command: "on", args: ["هنا"] });
  assert.ok(/on الجروبات/.test(sent[0]), sent[0]);
  assert.strictEqual(engine().evaluate({ chatId: G1 }).active, false);
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).active, true);
});

await test("on الجروبات reopens everything; off الخاص affects only private", async () => {
  await run(onOff, { chat: PRIV, command: "on", args: ["الجروبات"] });
  assert.strictEqual(engine().evaluate({ chatId: G1 }).active, true);
  await run(onOff, { chat: PRIV, command: "off", args: ["الخاص"] });
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).active, false);
  assert.strictEqual(engine().evaluate({ chatId: G1 }).active, true);
  await run(onOff, { chat: PRIV, command: "on" });
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).active, true);
});

await test("off الكل then on الكل round trip", async () => {
  await run(onOff, { chat: G1, command: "off", args: ["الكل"] });
  assert.strictEqual(engine().evaluate({ chatId: G1 }).reason, "ACCOUNT_OFF");
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).reason, "ACCOUNT_OFF");
  await run(onOff, { chat: G1, command: "on", args: ["الكل"] });
  assert.strictEqual(engine().evaluate({ chatId: G1 }).active, true);
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).active, true);
});

await test("a non-owner cannot use on/off", async () => {
  const sent = await run(onOff, { chat: G1, command: "off", args: ["الكل"], owner: false });
  assert.deepStrictEqual(sent, []);
  assert.strictEqual(engine().evaluate({ chatId: G1 }).active, true);
});

await test("unknown scope is rejected without changing anything", async () => {
  const sent = await run(onOff, { chat: G1, command: "off", args: ["xyz"] });
  assert.ok(sent[0].includes("النطاق غير معروف"));
  assert.strictEqual(engine().evaluate({ chatId: G1 }).active, true);
});

await test("وضع نخبة هنا is group-only and the account keeps its own mode", async () => {
  await run(mode, { chat: G1, command: "وضع", args: ["نخبة", "هنا"] });
  assert.strictEqual(engine().evaluate({ chatId: G1 }).mode, "elite");
  assert.strictEqual(engine().evaluate({ chatId: G2 }).mode, "public");
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).mode, "public");
});

await test("وضع اونر الكل changes the account and keeps the group override", async () => {
  await run(mode, { chat: G2, command: "وضع", args: ["اونر", "الكل"] });
  assert.strictEqual(engine().evaluate({ chatId: G2 }).mode, "owner");
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).mode, "owner");
  assert.strictEqual(engine().evaluate({ chatId: G1 }).mode, "elite");
});

await test("وضع افتراضي هنا makes the group inherit again", async () => {
  await run(mode, { chat: G1, command: "وضع", args: ["افتراضي", "هنا"] });
  assert.strictEqual(engine().evaluate({ chatId: G1 }).mode, "owner");
  assert.strictEqual(engine().evaluate({ chatId: G1 }).modeSource, "account");
});

await test("only the global developer may pick the dev mode; owner is told why", async () => {
  const sent = await run(mode, { chat: G1, command: "وضع", args: ["مطور", "هنا"], dev: false });
  assert.ok(/للمطور العالمي/.test(sent[0]), sent[0]);
  assert.strictEqual(engine().evaluate({ chatId: G1 }).mode, "owner");
  await run(mode, { chat: G1, command: "وضع", args: ["مطور", "هنا"], dev: true });
  assert.strictEqual(engine().evaluate({ chatId: G1 }).mode, "dev");
});

await test("وضع هنا in a private chat is refused (modes are group-level only)", async () => {
  const a = await run(mode, { chat: PRIV, command: "وضع", args: ["عام", "هنا"] });
  assert.ok(a[0].includes("الجروبات فقط"));
});

await test("off هنا in a private chat stops only that chat; on هنا reopens it", async () => {
  const OTHER = "201000000077@s.whatsapp.net";
  const sent = await run(onOff, { chat: PRIV, command: "off", args: ["هنا"] });
  assert.ok(sent[0].includes("في هذه المحادثة"), sent[0]);
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).active, false);
  assert.strictEqual(engine().evaluate({ chatId: OTHER }).active, true);
  await run(onOff, { chat: PRIV, command: "on", args: ["هنا"] });
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).active, true);
});

await test("off الخاص stops every private chat, and on هنا inside one explains why it stays off", async () => {
  await run(onOff, { chat: PRIV, command: "off", args: ["الخاص"] });
  const sent = await run(onOff, { chat: PRIV, command: "on", args: ["هنا"] });
  assert.ok(sent[0].includes("on الخاص"), sent[0]);
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).active, false);
  await run(onOff, { chat: PRIV, command: "on", args: ["الخاص"] });
  assert.strictEqual(engine().evaluate({ chatId: PRIV }).active, true);
});

await test("persistence: a fresh engine on the same files sees the same state", async () => {
  const { createControlEngine } = await import("./controlEngine.js");
  const again = createControlEngine({ dataDir: process.env.ASTA_ACCOUNT_DATA_DIR });
  assert.strictEqual(again.evaluate({ chatId: G1 }).mode, "dev");
  assert.strictEqual(again.evaluate({ chatId: PRIV }).mode, "owner");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
