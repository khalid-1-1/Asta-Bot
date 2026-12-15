// node core/prefix.integration.selftest.mjs
// Real settings plugin + real account config.json + the real sock wrapper, one child process per "bot instance"
// (exactly how the project runs accounts), so a prefix can never leak from one instance to another.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), "..");

if (process.env.PFX_CHILD) {
  // ----- child: one bot instance -----
  const { installPrefixResolver } = await import("./prefix.js");
  const settings = (await import(pathToFileURL(path.join(ROOT, "plugins/إعدادات/settings.js")).href)).default;
  const sent = [];
  const sock = installPrefixResolver({ sendMessage: async (j, c) => { sent.push(c.text ?? c); } });
  const msg = { key: { remoteJid: "x@s.whatsapp.net" }, isOwner: true };
  const out = {};
  await settings.execute({ sock, msg, args: [] });                       // settings list
  out.settings = sent.pop();
  await sock.sendMessage("j", { text: "مثال: {prefix}اونر اضف | {prefix}اعدادات بريفكس | {prefix}مساعدة" });
  out.sample = sent.pop();
  if (process.env.PFX_CHANGE !== undefined) {                            // change the prefix from inside the bot
    await settings.execute({ sock, msg, args: ["بريفكس", process.env.PFX_CHANGE] });
    out.changeReply = sent.pop();
    await sock.sendMessage("j", { text: "{prefix}مساعدة" });
    out.afterChange = sent.pop();
  }
  console.log("RESULT:" + JSON.stringify(out));
  process.exit(0);
}

let n = 0;
const run = (prefix, extraEnv = {}, writeBefore = null) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ accountId: "t", settings: { prefix, bot: "on", mode: "public" } }));
  if (writeBefore) writeBefore(dir);
  const r = spawnSync(process.execPath, [SELF], { env: { ...process.env, PFX_CHILD: "1", ASTA_ACCOUNT_ID: "t", ASTA_ACCOUNT_ROOT_DIR: dir, ...extraEnv }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return { out: JSON.parse(r.stdout.split("RESULT:")[1]), dir };
};
const t = (name, fn) => { fn(); n++; console.log("ok -", name); };
const noLiteral = (o) => assert.ok(!JSON.stringify(o).includes("{prefix}"), "literal {prefix} leaked: " + JSON.stringify(o).slice(0, 200));

t('bot with "." shows "."', () => { const { out } = run("."); noLiteral(out); assert.match(out.sample, /^مثال: \.اونر اضف \| \.اعدادات بريفكس \| \.مساعدة$/); assert.match(out.settings, /\.اعدادات بريفكس/); });
t('bot with "!" shows "!" and nothing of "."', () => { const { out } = run("!"); noLiteral(out); assert.match(out.sample, /^مثال: !اونر اضف \| !اعدادات بريفكس \| !مساعدة$/); assert.ok(!out.settings.includes("`.اعدادات"));});
t("bot with an EMPTY prefix shows commands without any symbol (not '.', not an error)", () => { const { out } = run(""); noLiteral(out); assert.equal(out.sample, "مثال: اونر اضف | اعدادات بريفكس | مساعدة"); assert.match(out.settings, /`اعدادات بريفكس <رمز>`/); });
t("prefix changed from the dashboard (config.json rewritten atomically) is used by the very next message", () => {
  const { out } = run(".", {}, (dir) => { /* dashboard writes through writeRecordAtomic: new file renamed over the old one */
    const tmp = path.join(dir, "config.json.tmp"); fs.writeFileSync(tmp, JSON.stringify({ accountId: "t", settings: { prefix: "فار", bot: "on", mode: "public" } })); fs.renameSync(tmp, path.join(dir, "config.json"));
  });
  noLiteral(out); assert.match(out.sample, /^مثال: فاراونر اضف/);
});
t('prefix changed from inside the bot (اعدادات بريفكس !) updates the next message and the reply', () => {
  const { out } = run(".", { PFX_CHANGE: "!" }); noLiteral(out);
  assert.match(out.sample, /^مثال: \.اونر/); assert.match(out.changeReply, /!/); assert.equal(out.afterChange, "!مساعدة");
});
t("changing to an empty prefix from inside the bot ('فارغ') works and shows commands bare", () => {
  const { out } = run(".", { PFX_CHANGE: "فارغ" }); noLiteral(out);
  assert.match(out.changeReply, /\( بدون \)/); assert.equal(out.afterChange, "مساعدة");
});
t("two independent instances never show each other's prefix", () => {
  const a = run(".").out, b = run("!").out, c = run("فار").out, d = run("").out;
  assert.ok(a.sample.includes(".اونر") && !a.sample.includes("!اونر") && !a.sample.includes("فار"));
  assert.ok(b.sample.includes("!اونر") && !b.sample.includes(".اونر"));
  assert.ok(c.sample.includes("فاراونر") && !c.sample.includes(".اونر") && !c.sample.includes("!"));
  assert.equal(d.sample.includes(".اونر") || d.sample.includes("!اونر"), false);
});
t("regression: main.js and the message handler really install the resolver (a stale main.js once shipped without it)", () => {
  const main = fs.readFileSync(path.join(ROOT, "main.js"), "utf8");
  assert.match(main, /import \{ installPrefixResolver \} from '\.\/core\/prefix\.js'/);
  assert.match(main, /const createSock = [^\n]*installPrefixResolver\(makeWASocket\(/);
  const handler = fs.readFileSync(path.join(ROOT, "handlers/messages.js"), "utf8");
  assert.match(handler, /export async function handleMessages\(sock, \{ messages \}\) \{\s*[^\n]*\n\s*installPrefixResolver\(sock\);/);
});
console.log(`prefix integration selftest: ${n} passed`);
