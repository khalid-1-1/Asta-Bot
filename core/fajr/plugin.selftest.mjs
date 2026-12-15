import assert from "node:assert/strict";
import fs from "node:fs";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("ok -", name); } catch (e) { failed++; console.log("FAIL -", name); console.log(e.stack); }
}

const mod = await import("../../plugins/جروب/fajr.js");
const P = mod.AstaPlugin;

await test("the plugin is marked as Fajr so its replies never carry the channel", () => {
  assert.equal(P.fajr, true);
});

await test("bare 'صليت' is claimed only in private chats and never from the bot itself", () => {
  assert.equal(P.claimsText({ isGroup: false, text: "صليت", msg: { key: {} } }), true);
  assert.equal(P.claimsText({ isGroup: false, text: " صليت ", msg: { key: {} } }), true);
  assert.equal(P.claimsText({ isGroup: true, text: "صليت", msg: { key: {} } }), false);
  assert.equal(P.claimsText({ isGroup: false, text: "صليت", msg: { key: { fromMe: true } } }), false);
  assert.equal(P.claimsText({ isGroup: false, text: "صليت الفجر", msg: { key: {} } }), false);
});

await test("the AI admin sub-command is wired and reachable by authorised users only through the existing permission gate", () => {
  const src = fs.readFileSync(new URL("../../plugins/جروب/fajr.js", import.meta.url), "utf8");
  assert.match(src, /case "ذكاء":/);
  assert.match(src, /MEMBER_SUBS = new Set\(\["ذكاء"/);
  const gate = src.slice(src.indexOf("DEV_SUBS.has(sub)"), src.indexOf("DEV_SUBS.has(sub)") + 900);
  assert.match(gate, /isDev|allowed/);
});

await test("unknown commands get no guessed suggestions anywhere in the handler or menu code", () => {
  for (const f of ["../../handlers/messages.js", "../buttons/ButtonsEngine.js", "../buttons/catalog.js", "../../handlers/passiveHooks.js"]) {
    const src = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    assert.doesNotMatch(src, /هل تقصد|levenshtein|didYouMean|similarCommand|suggestCommand/i, f);
  }
});

await test("the campaign message sent by the service contains no link and uses a CTA button", () => {
  const svc = fs.readFileSync(new URL("./service.js", import.meta.url), "utf8");
  const txt = fs.readFileSync(new URL("./texts.js", import.meta.url), "utf8");
  assert.match(svc, /ctas: \[\{ label: REGISTER_LABEL, url: privateLink \}\]/);
  assert.doesNotMatch(txt.slice(txt.indexOf("export function campaignMessage"), txt.indexOf("export function campaignMessage") + 1800), /wa\.me|privateLink/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
