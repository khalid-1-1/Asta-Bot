import { register } from "node:module";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "asta-protect-"));
const overridesFile = path.join(scratch, "protected-overrides.json");
process.env.ASTA_PROTECTED_FILE = overridesFile;
process.env.ASTA_ACCOUNT_ID = "acc_protect_test";
process.env.ASTA_ACCOUNT_DATA_DIR = path.join(scratch, "account");
fs.mkdirSync(process.env.ASTA_ACCOUNT_DATA_DIR, { recursive: true });

register(new URL("./security/stubs.mjs", import.meta.url));

const overrides = await import("./protectedOverrides.js");
const rules = await import("./protectedCommands.js");
const state = await import("../handlers/pluginState.js");
const { summarizePlugins, changePluginProtection } = await import("../dashboard/lib/plugin-summary.js");

let passed = 0;
let failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const reset = () => {
  fs.rmSync(overridesFile, { force: true });
  overrides.resetOverridesCache();
};
const fileData = () => JSON.parse(fs.readFileSync(overridesFile, "utf8"));

test("defaults are unchanged: core commands and the الزرف folder are protected, everything else is not", () => {
  reset();
  for (const c of ["المطور", "اعدادات", "bot", "تفعيل", "on"]) assert.strictEqual(rules.isProtectedPlugin("x/a.js", [c]), true, c);
  assert.strictEqual(rules.isProtectedPlugin("الزرف/boom.js", ["boom"]), true);
  assert.strictEqual(rules.isProtectedPlugin("ادوات/menu.js", ["menu"]), false);
  assert.deepStrictEqual(rules.protectionInfo("الزرف/boom.js", ["boom"]), { protected: true, locked: false, source: "folder" });
  assert.deepStrictEqual(rules.protectionInfo("ادوات/menu.js", ["menu"]), { protected: false, locked: false, source: "none" });
  assert.deepStrictEqual(rules.protectionInfo("المطورين/Owner.js", ["المطور"]), { protected: true, locked: true, source: "core" });
});

test("protecting an ordinary plugin: stored in the shared file, effective immediately, and a user can no longer disable it", () => {
  reset();
  const r = rules.setProtection("ادوات/menu.js", ["menu", "قائمة"], true, "khaled");
  assert.deepStrictEqual(r, { ok: true, protected: true });
  assert.strictEqual(rules.isProtectedPlugin("ادوات/menu.js", ["menu"]), true);
  assert.strictEqual(fileData().plugins["ادوات/menu.js"].protected, true);
  assert.strictEqual(fileData().plugins["ادوات/menu.js"].by, "khaled");
  assert.strictEqual(rules.protectionInfo("ادوات/menu.js", ["menu"]).source, "override");
  assert.deepStrictEqual(state.setDisabled("ادوات/menu.js", true, { commands: ["menu"], admin: "someone" }), { ok: false, reason: "protected_plugin" });
  assert.deepStrictEqual(state.setDisabled("ادوات/menu.js", true, { commands: ["menu"], admin: "dev", allowProtected: true }), { ok: true });
  assert.strictEqual(state.isDisabled("ادوات/menu.js", ["menu"]), true);
  state.setDisabled("ادوات/menu.js", false, { commands: ["menu"], allowProtected: true });
});

test("unprotecting a plugin in the الزرف folder works, and going back to the default leaves no redundant entry", () => {
  reset();
  assert.deepStrictEqual(rules.setProtection("الزرف/boom.js", ["boom"], false, "khaled"), { ok: true, protected: false });
  assert.strictEqual(rules.isProtectedPlugin("الزرف/boom.js", ["boom"]), false);
  assert.strictEqual(fileData().plugins["الزرف/boom.js"].protected, false);
  assert.deepStrictEqual(state.setDisabled("الزرف/boom.js", true, { commands: ["boom"], admin: "user" }), { ok: true });
  state.setDisabled("الزرف/boom.js", false, { commands: ["boom"] });
  assert.deepStrictEqual(rules.setProtection("الزرف/boom.js", ["boom"], true, "khaled"), { ok: true, protected: true });
  assert.deepStrictEqual(fileData().plugins, {});
  assert.deepStrictEqual(rules.setProtection("ادوات/menu.js", ["menu"], false, "khaled"), { ok: true, protected: false });
  assert.deepStrictEqual(fileData().plugins, {});
});

test("the recovery commands and المطور can never be unprotected, not through the API and not by editing the file by hand", () => {
  reset();
  for (const [id, cmds] of [["إعدادات/settings.js", ["اعدادات"]], ["إعدادات/on-off.js", ["on", "off"]], ["المطورين/Owner.js", ["المطور"]], ["x/y.js", ["bot"]], ["x/z.js", ["تفعيل"]]]) {
    assert.deepStrictEqual(rules.setProtection(id, cmds, false, "khaled"), { ok: false, reason: "locked_core" }, id);
    assert.strictEqual(rules.isProtectedPlugin(id, cmds), true);
  }
  fs.writeFileSync(overridesFile, JSON.stringify({ version: 1, plugins: { "المطورين/Owner.js": { protected: false } } }));
  overrides.resetOverridesCache();
  assert.strictEqual(rules.isProtectedPlugin("المطورين/Owner.js", ["المطور"]), true);
  assert.strictEqual(rules.protectionInfo("المطورين/Owner.js", ["المطور"]).locked, true);
  assert.deepStrictEqual(rules.setProtection("", ["menu"], true), { ok: false, reason: "unknown_plugin" });
});

test("another process (the worker) sees a change made by the dashboard within about a second", async () => {
  reset();
  assert.strictEqual(rules.isProtectedPlugin("ادوات/menu.js", ["menu"]), false);
  fs.writeFileSync(overridesFile, JSON.stringify({ version: 1, plugins: { "ادوات/menu.js": { protected: true, by: "other-process", at: new Date().toISOString() } } }));
  assert.strictEqual(rules.isProtectedPlugin("ادوات/menu.js", ["menu"]), false, "still cached for a moment");
  await wait(1100);
  assert.strictEqual(rules.isProtectedPlugin("ادوات/menu.js", ["menu"]), true);
  assert.strictEqual(overrides.readOverrides({ force: true })["ادوات/menu.js"].by, "other-process");
});

test("a corrupt or junk file never crashes or weakens the defaults, and writing still works afterwards", () => {
  reset();
  fs.writeFileSync(overridesFile, "{ this is not json");
  overrides.resetOverridesCache();
  assert.strictEqual(rules.isProtectedPlugin("الزرف/boom.js", ["boom"]), true);
  assert.strictEqual(rules.isProtectedPlugin("ادوات/menu.js", ["menu"]), false);
  assert.deepStrictEqual(rules.setProtection("ادوات/menu.js", ["menu"], true, "k"), { ok: true, protected: true });
  assert.strictEqual(rules.isProtectedPlugin("ادوات/menu.js", ["menu"]), true);
  reset();
  fs.writeFileSync(overridesFile, JSON.stringify({ version: 1, plugins: { "a/b.js": "yes", "": { protected: true }, "c/d.js": { protected: "true" }, "e/f.js": { protected: true } } }));
  overrides.resetOverridesCache();
  assert.deepStrictEqual(Object.keys(overrides.readOverrides()), ["e/f.js"]);
});

test("the file location follows DASHBOARD_DATA_DIR when ASTA_PROTECTED_FILE is not set", () => {
  const saved = process.env.ASTA_PROTECTED_FILE;
  delete process.env.ASTA_PROTECTED_FILE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-dash-data-"));
  process.env.DASHBOARD_DATA_DIR = dir;
  assert.strictEqual(overrides.overridesFilePath(), path.join(dir, "protected-overrides.json"));
  delete process.env.DASHBOARD_DATA_DIR;
  assert.ok(overrides.overridesFilePath().endsWith(path.join("dashboard", "data", "protected-overrides.json")));
  process.env.ASTA_PROTECTED_FILE = saved;
  overrides.resetOverridesCache();
});

const rows = () => summarizePlugins({
  menu: { command: ["menu", "قائمة"], pluginId: "ادوات/menu.js", category: "ادوات", execute() {}, filePath: "/p/ادوات/menu.js" },
  boom: { command: ["boom"], pluginId: "الزرف/boom.js", category: "الزرف", execute() {}, filePath: "/p/الزرف/boom.js" },
  owner: { command: ["المطور"], pluginId: "المطورين/Owner.js", category: "المطورين", execute() {}, filePath: "/p/المطورين/Owner.js" },
});

test("the dashboard list carries pluginId, protected, locked and where the protection comes from", () => {
  reset();
  rules.setProtection("ادوات/menu.js", ["menu", "قائمة"], true, "k");
  const list = rows();
  const get = (c) => list.find((p) => p.command === c);
  assert.deepStrictEqual([get("menu").pluginId, get("menu").protected, get("menu").protectedLocked, get("menu").protectedSource], ["ادوات/menu.js", true, false, "override"]);
  assert.deepStrictEqual([get("boom").protected, get("boom").protectedLocked, get("boom").protectedSource], [true, false, "folder"]);
  assert.deepStrictEqual([get("المطور").protected, get("المطور").protectedLocked, get("المطور").protectedSource], [true, true, "core"]);
  assert.doesNotThrow(() => JSON.stringify(list));
});

test("the route helper: finds a plugin by name or alias, refuses core and unknown ones, and changes protection", () => {
  reset();
  const list = rows();
  let r = changePluginProtection(list, "قائمة", true, "khaled");
  assert.deepStrictEqual([r.status, r.body], [200, { ok: true, protected: true }]);
  assert.strictEqual(rules.isProtectedPlugin("ادوات/menu.js", ["menu"]), true);
  r = changePluginProtection(list, "MENU", false, "khaled");
  assert.deepStrictEqual([r.status, r.body.protected], [200, false]);
  assert.strictEqual(rules.isProtectedPlugin("ادوات/menu.js", ["menu"]), false);
  r = changePluginProtection(list, "المطور", false, "khaled");
  assert.deepStrictEqual([r.status, r.body], [400, { ok: false, reason: "locked_core" }]);
  r = changePluginProtection(list, "nope", true, "khaled");
  assert.strictEqual(r.status, 404);
  r = changePluginProtection([{ command: "x", aliases: [] }], "x", true, "k");
  assert.strictEqual(r.status, 404);
  assert.strictEqual(changePluginProtection(null, "x", true).status, 404);
});

test("the commands page rule follows the same override (commandOverrides uses the shared rule)", async () => {
  reset();
  const { isProtectedPlugin } = rules;
  rules.setProtection("ادوات/menu.js", ["menu"], true, "k");
  assert.strictEqual(isProtectedPlugin("ادوات/menu.js", ["menu"]), true);
  rules.setProtection("ادوات/menu.js", ["menu"], false, "k");
  assert.strictEqual(isProtectedPlugin("ادوات/menu.js", ["menu"]), false);
});

test("dashboard page: the protect button is only drawn for developers, locked rows show a lock, and both languages have every new string", () => {
  const html = fs.readFileSync(new URL("../dashboard/public/plugins.html", import.meta.url), "utf8");
  assert.ok(html.includes("function protectButton(p)") && html.includes("if (!canChangeProtected) return \"\";"));
  assert.ok(html.includes("p.protectedLocked") && html.includes("/api/plugins/protection"));
  const i18n = fs.readFileSync(new URL("../dashboard/public/i18n.js", import.meta.url), "utf8");
  for (const key of ["btnProtect", "btnUnprotect", "protectLockedTitle", "protectConfirm", "unprotectConfirm", "protectionSaved", "protectionRemoved", "protectingPlugin", "unprotectingPlugin"]) {
    assert.strictEqual((i18n.match(new RegExp(`\\n\\s+${key}:`, "g")) || []).length, 2, `${key} must exist in Arabic and English`);
  }
});

for (const [name, fn] of queue) {
  try {
    await fn();
    passed++;
    console.log(`PASS - ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL - ${name}: ${e?.stack || e}`);
  }
}
console.log(`\nprotected-overrides self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
