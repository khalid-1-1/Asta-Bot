import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { register } from "node:module";

register(new URL("../../core/security/stubs.mjs", import.meta.url));

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..", "..");
const lib = await import("./developers.js");
const { validateDevelopers, loadDevelopers, saveDevelopers, normalizeWhatsapp, developersFile, DEFAULT_DEVELOPERS, MAX_DEVELOPERS, MAX_LINKS } = lib;

let passed = 0;
let failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "asta-devs-"));
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("with no file the list falls back to the built-in default developer", () => {
  const dir = tmp();
  const list = loadDevelopers(dir);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].name, DEFAULT_DEVELOPERS[0].name);
  list[0].name = "changed";
  assert.notStrictEqual(loadDevelopers(dir)[0].name, "changed", "defaults are copied, never shared");
  assert.ok(!fs.existsSync(developersFile(dir)), "reading never creates the file");
});

test("whatsapp numbers: spaces, plus, dashes and arabic digits are normalised; garbage is refused; empty is allowed", () => {
  assert.strictEqual(normalizeWhatsapp("+20 100-000-0000"), "201000000000");
  assert.strictEqual(normalizeWhatsapp("٢٠١٠٠٠٠٠٠٠٠٠"), "201000000000");
  assert.strictEqual(normalizeWhatsapp(""), "");
  assert.strictEqual(normalizeWhatsapp(undefined), "");
  for (const bad of ["abc", "123", "1".repeat(16), "0109464784a"]) assert.strictEqual(normalizeWhatsapp(bad), null, bad);
});

test("validation: a name is required, fields are trimmed and limited, control and bidi characters are removed", () => {
  assert.strictEqual(validateDevelopers([{ name: "  " }]).ok, false);
  assert.strictEqual(validateDevelopers("x").ok, false);
  assert.strictEqual(validateDevelopers([null]).ok, false);
  const r = validateDevelopers([{ name: "  Khalid\u202e evil\u0007  ", alias: "K".repeat(100), title: "Dev", country: "Egypt", whatsapp: "", bio: "line1\r\nline2\u0000" }]);
  assert.strictEqual(r.ok, true);
  const d = r.developers[0];
  assert.strictEqual(d.name, "Khalid evil");
  assert.strictEqual(d.alias.length, 40);
  assert.strictEqual(d.bio, "line1\nline2");
  assert.ok(/^dev_[0-9a-f]{8}$/.test(d.id));
});

test("links: only http(s) addresses without credentials, label defaults to the host, empty rows are skipped, the count is limited", () => {
  const ok = validateDevelopers([{ name: "A", links: [{ label: "Site", url: "https://example.com/x?y=1" }, { label: "", url: "http://example.org" }, { label: "", url: "" }] }]);
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.developers[0].links.map((l) => l.label), ["Site", "example.org"]);
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "ftp://x.com", "//x.com", "https://user:pw@x.com", "not a url", "https://" + "a".repeat(400) + ".com"]) {
    assert.strictEqual(validateDevelopers([{ name: "A", links: [{ label: "x", url: bad }] }]).ok, false, bad);
  }
  const many = Array.from({ length: MAX_LINKS + 1 }, (_, i) => ({ label: `l${i}`, url: "https://x.com" }));
  assert.strictEqual(validateDevelopers([{ name: "A", links: many }]).ok, false);
});

test("ids: kept when valid and unique, regenerated when missing, duplicated or unsafe; the list size is limited", () => {
  const r = validateDevelopers([{ id: "keep_1", name: "A" }, { id: "keep_1", name: "B" }, { id: "<script>", name: "C" }, { name: "D" }]);
  const ids = r.developers.map((d) => d.id);
  assert.strictEqual(ids[0], "keep_1");
  assert.strictEqual(new Set(ids).size, 4);
  assert.ok(ids.every((id) => /^[A-Za-z0-9_-]+$/.test(id)));
  assert.strictEqual(validateDevelopers(Array.from({ length: MAX_DEVELOPERS + 1 }, (_, i) => ({ name: `n${i}` }))).ok, false);
  assert.strictEqual(validateDevelopers([]).ok, true);
});

test("save and load round-trip; an invalid save writes nothing and keeps the old list", () => {
  const dir = tmp();
  const saved = saveDevelopers([{ name: "Ali", title: "Dev", whatsapp: "+20 100 000 0000", links: [{ label: "GH", url: "https://github.com/x" }] }], dir, "khaled");
  assert.strictEqual(saved.ok, true);
  const onDisk = JSON.parse(fs.readFileSync(developersFile(dir), "utf8"));
  assert.strictEqual(onDisk.updatedBy, "khaled");
  assert.strictEqual(onDisk.developers[0].whatsapp, "201000000000");
  assert.deepStrictEqual(loadDevelopers(dir), saved.developers);
  const bad = saveDevelopers([{ name: "" }], dir, "khaled");
  assert.strictEqual(bad.ok, false);
  assert.deepStrictEqual(loadDevelopers(dir), saved.developers);
  assert.strictEqual(saveDevelopers([], dir, "khaled").ok, true);
  assert.deepStrictEqual(loadDevelopers(dir), [], "an empty list is a valid choice");
});

test("a corrupt or tampered file never breaks the page: it falls back to the default", () => {
  const dir = tmp();
  fs.writeFileSync(developersFile(dir), "{ not json");
  assert.strictEqual(loadDevelopers(dir)[0].name, DEFAULT_DEVELOPERS[0].name);
  fs.writeFileSync(developersFile(dir), JSON.stringify({ developers: [{ name: "X", links: [{ label: "bad", url: "javascript:alert(1)" }] }] }));
  assert.strictEqual(loadDevelopers(dir)[0].name, DEFAULT_DEVELOPERS[0].name);
  fs.writeFileSync(developersFile(dir), JSON.stringify({ developers: "nope" }));
  assert.strictEqual(loadDevelopers(dir)[0].name, DEFAULT_DEVELOPERS[0].name);
});

test("server wiring: users are fenced away from /api/developers, editing needs the developer role and CSRF, pages are registered", () => {
  const server = read("dashboard/server.js");
  const fence = server.indexOf("if (isUserRole(currentUser.role)) {");
  const route = server.indexOf('pathname === "/api/developers"');
  assert.ok(fence > 0 && route > fence, "the route sits after the user fence");
  const block = server.slice(route, route + 1600);
  assert.ok(block.includes("ROLES.PENDING") && block.includes("canEdit: isDeveloperRole(currentUser.role)"));
  assert.ok(block.indexOf("isDeveloperRole(currentUser.role)) return sendError(res, 403") > 0);
  assert.ok(block.indexOf("requireCsrf") > 0 && block.indexOf("saveDevelopers(") > block.indexOf("requireCsrf"));
  assert.ok(server.includes('"/developers": "developers.html"'));
  assert.ok(/USER_PAGES = new Set\([^)]*"\/my\/developers"/.test(server));
  assert.ok(server.includes("getDevelopers: () => loadDevelopers(DATA_DIR)"));
  const mine = read("dashboard/lib/my-routes.js");
  assert.ok(mine.includes('pathname === "/api/my/developers" && method === "GET"') && !mine.includes('"/api/my/developers" && method === "PUT"'));
});

test("front end: nav links for operators and users, the user view is read-only, every page script parses", () => {
  const app = read("dashboard/public/app.js");
  assert.ok(app.includes('["/developers", "navDevelopers", "users", null]'));
  const my = read("dashboard/public/my.js");
  assert.ok(my.includes('["/my/developers", "s_navDevelopers"') && my.includes('"/my/developers": viewDevelopers'));
  const viewBody = my.slice(my.indexOf("async function viewDevelopers"), my.indexOf("var VIEWS"));
  assert.ok(!viewBody.includes("innerHTML") && !viewBody.includes('method: "PUT"') && viewBody.includes("noopener noreferrer"));
  new vm.Script(app);
  new vm.Script(my);
  const page = read("dashboard/public/developers.html");
  const inline = page.match(/<script>\nwindow\.AstaI18n([\s\S]*?)<\/script>\n<\/body>/);
  assert.ok(inline);
  new vm.Script("window.AstaI18n" + inline[1]);
  assert.ok(page.includes("canEdit") && page.includes('method: "PUT"') && page.includes("escapeHtml(d.name)"));
  const keysUsed = [...page.matchAll(/t\("(dev[A-Za-z]+)"\)/g)].map((m) => m[1]);
  for (const key of new Set(keysUsed)) assert.strictEqual((page.match(new RegExp(`\\n\\s+${key}:`, "g")) || []).length, 2, `${key} in both languages`);
  const myKeys = [...my.matchAll(/t\("(s_dev[A-Za-z]+|s_navDevelopers)"\)/g)].map((m) => m[1]);
  for (const key of new Set(myKeys)) assert.strictEqual((my.match(new RegExp(`\\b${key}:`, "g")) || []).length, 2, `${key} in both languages`);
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
console.log(`\ndevelopers self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
