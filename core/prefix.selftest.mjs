// node core/prefix.selftest.mjs  - covers the {prefix} display system without needing WhatsApp.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getPrefix, resolvePrefixText, resolvePrefixDeep, installPrefixResolver, runWithoutPrefixResolution, isZarfPluginPath, isZarfHandler } from "./prefix.js";

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log("ok -", name); };

function fakeSock() {
  const sent = [];
  return { sent, sendMessage: async (jid, content, opts) => { sent.push({ jid, content, opts }); return { key: { id: "x" } }; }, relayMessage: async (jid, message) => { sent.push({ jid, message }); } };
}
const cfgDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfx-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ accountId: "t", settings: { prefix, bot: "on", mode: "public" } }));
  return path.join(dir, "config.json");
};

await t("text replacement for '.', '!' and a word prefix", () => {
  const s = "{prefix}اونر اضف\n{prefix}اونر حذف\n{prefix}اونر قائمة";
  assert.equal(resolvePrefixText(s, "."), ".اونر اضف\n.اونر حذف\n.اونر قائمة");
  assert.equal(resolvePrefixText(s, "!").split("\n")[0], "!اونر اضف");
  assert.equal(resolvePrefixText(s, "فار").split("\n")[0], "فاراونر اضف");
  assert.equal(resolvePrefixText("{prefix}x", ""), "x");
  assert.equal(resolvePrefixText("{prefix}x", "$&"), "$&x"); // no regex-replacement surprises
});

await t("a prefix with quotes stays valid inside the JSON of native buttons", () => {
  const json = JSON.stringify({ display_text: "{prefix}اوامر", id: "x" });
  assert.equal(JSON.parse(resolvePrefixText(json, '"')).display_text, '"اوامر');
  assert.equal(JSON.parse(resolvePrefixText(json, "\\")).display_text, "\\اوامر");
  assert.equal(resolvePrefixText("{prefix}x", '"'), '"x'); // plain text is not escaped
});

await t("getPrefix answers per bot context (string / object / config file) - never shared", () => {
  assert.equal(getPrefix("!"), "!");
  assert.equal(getPrefix({ prefix: "فار" }), "فار");
  assert.equal(getPrefix({ settings: { prefix: "#" } }), "#");
  assert.equal(getPrefix({ configPath: cfgDir("!") }), "!");
  assert.equal(getPrefix({ configPath: cfgDir("فار") }), "فار");
  assert.equal(getPrefix({ configPath: cfgDir("!") }), "!"); // switching back and forth does not leak
  assert.equal(getPrefix({ configPath: cfgDir("") }), ""); // an empty prefix is valid and stays empty
});

await t("deep replacement copies, keeps binary/other values and never mutates the shared constant", () => {
  const buf = Buffer.from("{prefix}binary");
  const shared = Object.freeze({ text: "{prefix}x", image: buf, nested: { arr: ["{prefix}a", 5, null], keep: "plain" } });
  const out = resolvePrefixDeep(shared, "!");
  assert.equal(out.text, "!x");
  assert.equal(out.nested.arr[0], "!a");
  assert.equal(out.image, buf);
  assert.equal(shared.text, "{prefix}x");
  assert.equal(shared.nested.arr[0], "{prefix}a");
  assert.equal(resolvePrefixDeep(shared, ".").text, ".x"); // next call can use another prefix
});

await t("two bot instances with different prefixes show only their own prefix", async () => {
  const cfgA = cfgDir("."), cfgB = cfgDir("فار");
  const a = installPrefixResolver(fakeSock(), () => ({ configPath: cfgA }));
  const b = installPrefixResolver(fakeSock(), () => ({ configPath: cfgB }));
  const content = { text: "الاستخدام: {prefix}حظر جروب <فئة>", footer: "{prefix}مساعدة" };
  await a.sendMessage("1@s.whatsapp.net", content);
  await b.sendMessage("1@s.whatsapp.net", content);
  await a.sendMessage("1@s.whatsapp.net", content);
  assert.equal(a.sent[0].content.text, "الاستخدام: .حظر جروب <فئة>");
  assert.equal(b.sent[0].content.text, "الاستخدام: فارحظر جروب <فئة>");
  assert.equal(a.sent[1].content.footer, ".مساعدة");
  assert.ok(!JSON.stringify(a.sent).includes("فار") && !JSON.stringify(b.sent).includes('".حظر'));
  assert.equal(content.text.includes("{prefix}"), true, "shared constant untouched");
});

await t("a prefix change at runtime is picked up on the next message", async () => {
  const cfg = cfgDir("."); const s = installPrefixResolver(fakeSock(), () => ({ configPath: cfg }));
  await s.sendMessage("j", { text: "{prefix}اوامر" });
  fs.writeFileSync(cfg, JSON.stringify({ accountId: "t", settings: { prefix: "!", bot: "on", mode: "public" } }));
  await new Promise((r) => setTimeout(r, 1100)); // live-settings cache window
  await s.sendMessage("j", { text: "{prefix}اوامر" });
  assert.equal(s.sent[0].content.text, ".اوامر");
  assert.equal(s.sent[1].content.text, "!اوامر");
});

await t("relayMessage (native buttons / interactive) is resolved too", async () => {
  const s = installPrefixResolver(fakeSock(), () => ({ prefix: "!" }));
  await s.relayMessage("j", { viewOnceMessage: { message: { interactiveMessage: { body: { text: "اكتب {prefix}اوامر" }, footer: { text: "{prefix}مساعدة" } } } } });
  assert.equal(s.sent[0].message.viewOnceMessage.message.interactiveMessage.body.text, "اكتب !اوامر");
});

await t("Zarf commands are excluded: nothing is replaced while they run, and only they", async () => {
  const s = installPrefixResolver(fakeSock(), () => ({ prefix: "!" }));
  await runWithoutPrefixResolution(async () => { await s.sendMessage("j", { text: "{prefix}زرف" }); await new Promise((r) => setTimeout(r, 5)); await s.sendMessage("j", { text: "{prefix}زرف2" }); });
  await s.sendMessage("j", { text: "{prefix}عادي" });
  assert.equal(s.sent[0].content.text, "{prefix}زرف");
  assert.equal(s.sent[1].content.text, "{prefix}زرف2");
  assert.equal(s.sent[2].content.text, "!عادي");
});

await t("Zarf folder detection (real Arabic name and the mangled #U escape) - other folders are not Zarf", () => {
  assert.equal(isZarfPluginPath("/bot/plugins/الزرف/zarf.js"), true);
  assert.equal(isZarfPluginPath("C:\\bot\\plugins\\الزرف\\boom.js"), true);
  assert.equal(isZarfPluginPath("/bot/plugins/#U0627#U0644#U0632#U0631#U0641/zarf.js"), true);
  assert.equal(isZarfPluginPath("/bot/plugins/جروب/zarf.js"), false);
  assert.equal(isZarfPluginPath("/bot/plugins/ادوات/الزرف.js"), false);
  assert.equal(isZarfHandler({ filePath: "/x/plugins/الزرف/a.js" }), true);
  assert.equal(isZarfHandler({}), false);
});

await t("messages without the token, buffers and non-object content pass through untouched", async () => {
  const s = installPrefixResolver(fakeSock(), () => ({ prefix: "!" }));
  const c = { image: Buffer.from("abc"), caption: "no token" };
  await s.sendMessage("j", c);
  await s.sendMessage("j", { delete: { id: "1" } });
  assert.equal(s.sent[0].content, c);
});

console.log(`prefix selftest: ${n} passed`);
