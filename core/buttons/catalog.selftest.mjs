import assert from "node:assert/strict";
import realMenuData from "../../handlers/menuData.js";
import { registerCatalog, buildSections, displayCommand } from "./catalog.js";
import permissions from "../../handlers/permissions.js";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("ok -", name); } catch (e) { failed++; console.log("FAIL -", name); console.log(e.stack); }
}

const mk = (command, category, extra = {}) => ({ command, category, description: `وصف ${Array.isArray(command) ? command[0] : command}`, execute() {}, ...extra });
const basic = mk(["ping", "بنج"], "ادوات");
const basic2 = mk("وقت", "ادوات", { usage: "وقت <مدينة>" });
const elite = mk("كتم", "جروب", { elite: "on" });
const owner = mk("حظر", "حماية", { lock: "on" });
const dev = mk("ريستارت", "المطورين", { dev: "on" });
const hidden = mk("سري", "ادوات", { hidden: true });
const developerCmd = mk("المطور", "المطورين", { usage: "المطور" });
const all = [basic, basic, basic2, elite, owner, dev, hidden, developerCmd];
const unique = [...new Set(all)];

const menuData = {
  ...realMenuData,
  getVisibleHandlers(ctx) {
    const list = unique.filter((h) => !h.hidden);
    return ctx && "senderLevel" in ctx ? list.filter((h) => realMenuData.canRunBy(h, ctx)) : list;
  },
  findHandlerByCommand: (n) => unique.find((h) => realMenuData.commandNamesOf(h).includes(n)) || null,
};

const screens = new Map();
registerCatalog({ registerScreen: (id, fn) => screens.set(id, fn) }, { menuData });

const L = permissions.LEVELS;
const ctxOf = (level) => ({ senderLevel: level, isOwner: level >= L.OWNER, isElite: level >= L.ELITE, isBypass: false });
const render = (id, level, params = {}) => screens.get(id)({ perm: ctxOf(level), prefix: "!", card: null }, params);

await test("main menu counts follow the real permission of the viewer", async () => {
  const user = await render("main", L.USER);
  assert.match(user.body, /إجمالي عدد الأوامر : 3/);
  assert.match(user.body, /عدد أوامر النخبة: 0/);
  const elit = await render("main", L.ELITE);
  assert.match(elit.body, /إجمالي عدد الأوامر : 4/);
  assert.match(elit.body, /عدد أوامر النخبة: 1/);
  const own = await render("main", L.OWNER);
  assert.match(own.body, /إجمالي عدد الأوامر : 5/);
  assert.match(own.body, /عدد أوامر الأونر: 1/);
  const d = await render("main", L.DEVELOPER);
  assert.match(d.body, /إجمالي عدد الأوامر : 6/);
  assert.match(d.body, /عدد أوامر المطور: 1/);
});

await test("aliases are counted once and hidden commands never appear", async () => {
  const sections = buildSections(menuData, ctxOf(L.DEVELOPER));
  const names = sections.flatMap((s) => s.handlers.map((h) => realMenuData.primaryCommandOf(h)));
  assert.equal(names.filter((n) => n === "ping").length, 1);
  assert.ok(!names.includes("سري"));
});

await test("categories and commands the user cannot run are not listed", async () => {
  const user = await render("main", L.USER);
  assert.deepEqual(user.items.map((i) => i.label).join("|").includes("الحماية"), false);
  assert.deepEqual(buildSections(menuData, ctxOf(L.USER)).find((s) => s.id === "c:المطورين").handlers.map((h) => realMenuData.primaryCommandOf(h)), ["المطور"]);
  const sec = await render("section", L.USER, { id: "c:ادوات" });
  assert.deepEqual(sec.items.map((i) => i.label).sort(), ["ping", "وقت"].sort());
  const missing = await render("section", L.USER, { id: "c:حماية" });
  assert.match(missing.body, /غير متاح/);
});

await test("a command above the viewer's level cannot be opened by forged params", async () => {
  const r = await render("command", L.USER, { cmd: "ريستارت" });
  assert.match(r.body, /غير متاح/);
  assert.equal(r.buttons, undefined);
});

await test("usage is shown with the current prefix; المطور is shown without a prefix", async () => {
  const r = await render("command", L.USER, { cmd: "وقت" });
  assert.match(r.body, /الاستخدام:\* !وقت <مدينة>/);
  const d = await render("command", L.DEVELOPER, { cmd: "المطور" });
  assert.match(d.body, /`المطور`/);
  assert.ok(!d.body.includes("!المطور"));
  assert.ok(!d.body.includes("{prefix}المطور"));
  assert.equal(displayCommand("!", "المطور"), "المطور");
  assert.equal(displayCommand("!", "وقت"), "!وقت");
});

await test("input commands get an input button and plain commands an execute button", async () => {
  const r = await render("command", L.USER, { cmd: "وقت" });
  assert.equal(r.buttons[0].action.t, "input");
  const p = await render("command", L.USER, { cmd: "ping" });
  assert.equal(p.buttons[0].action.t, "cmd");
});

await test("section screens offer back, home and close navigation", async () => {
  const r = await render("section", L.USER, { id: "c:ادوات" });
  assert.deepEqual(r.nav, { back: true, home: true, close: true });
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
