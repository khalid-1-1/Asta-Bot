import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { createControlEngine, SCOPE, REASON } from "./controlEngine.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}

function fresh() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-control-"));
  const acc = { bot: "on", mode: "public" };
  const engine = createControlEngine({
    dataDir,
    account: { read: () => ({ ...acc }), write: (p) => Object.assign(acc, p) },
  });
  return { engine, acc, dataDir };
}

const G1 = "1200000000001@g.us";
const G2 = "1200000000002@g.us";
const G3 = "1200000000003@g.us";
const PRIV = "201000000000@s.whatsapp.net";

test("account mode applies everywhere", () => {
  const { engine } = fresh();
  engine.setMode({ scope: SCOPE.ALL, mode: "dev" });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).mode, "dev");
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).mode, "dev");
});

test("group mode affects only that group", () => {
  const { engine } = fresh();
  engine.setMode({ scope: SCOPE.HERE, mode: "dev", chatId: G1 });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).mode, "dev");
  assert.strictEqual(engine.evaluate({ chatId: G2 }).mode, "public");
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).mode, "public");
});

test("different groups hold different modes", () => {
  const { engine } = fresh();
  engine.setMode({ scope: SCOPE.HERE, mode: "dev", chatId: G1 });
  engine.setMode({ scope: SCOPE.HERE, mode: "elite", chatId: G2 });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).mode, "dev");
  assert.strictEqual(engine.evaluate({ chatId: G2 }).mode, "elite");
  assert.strictEqual(engine.evaluate({ chatId: G3 }).mode, "public");
});

test("group mode wins over the account mode", () => {
  const { engine } = fresh();
  engine.setMode({ scope: SCOPE.HERE, mode: "owner", chatId: G1 });
  engine.setMode({ scope: SCOPE.ALL, mode: "elite" });
  const g = engine.evaluate({ chatId: G1 });
  assert.strictEqual(g.mode, "owner");
  assert.strictEqual(g.modeSource, "group");
  assert.strictEqual(engine.evaluate({ chatId: G2 }).mode, "elite");
});

test("changing the account mode keeps custom group modes", () => {
  const { engine } = fresh();
  engine.setMode({ scope: SCOPE.HERE, mode: "dev", chatId: G1 });
  engine.setMode({ scope: SCOPE.ALL, mode: "owner" });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).mode, "dev");
});

test("resetting a group returns it to the account mode", () => {
  const { engine } = fresh();
  engine.setMode({ scope: SCOPE.HERE, mode: "dev", chatId: G1 });
  engine.setMode({ scope: SCOPE.ALL, mode: "elite" });
  engine.clearGroupMode(G1);
  const g = engine.evaluate({ chatId: G1 });
  assert.strictEqual(g.mode, "elite");
  assert.strictEqual(g.modeSource, "account");
});

test("group mode is rejected outside a group and for an unknown mode", () => {
  const { engine } = fresh();
  assert.strictEqual(engine.setMode({ scope: SCOPE.HERE, mode: "dev", chatId: PRIV }).ok, false);
  assert.strictEqual(engine.setMode({ scope: SCOPE.ALL, mode: "god" }).ok, false);
});

test("a group is off by default and on after on-here", () => {
  const { engine } = fresh();
  assert.strictEqual(engine.evaluate({ chatId: G1 }).reason, REASON.GROUP_DEFAULT_OFF);
  assert.strictEqual(engine.evaluate({ chatId: G1 }).hardStop, false);
  engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: G1 });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).active, true);
  assert.strictEqual(engine.evaluate({ chatId: G2 }).active, false);
});

test("off-here stops one group only and leaves private and others untouched", () => {
  const { engine } = fresh();
  engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: G1 });
  engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: G2 });
  engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: G1 });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).reason, REASON.GROUP_OFF);
  assert.strictEqual(engine.evaluate({ chatId: G2 }).active, true);
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).active, true);
});

test("off-groups stops every group and not private", () => {
  const { engine } = fresh();
  engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: G1 });
  engine.setPower({ scope: SCOPE.GROUPS, value: "off" });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).reason, REASON.GROUPS_OFF);
  assert.strictEqual(engine.evaluate({ chatId: G2 }).reason, REASON.GROUPS_OFF);
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).active, true);
});

test("a local on cannot reopen a globally stopped scope", () => {
  const { engine } = fresh();
  engine.setPower({ scope: SCOPE.GROUPS, value: "off" });
  const r = engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: G1 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, "blocked_by_global");
  assert.strictEqual(engine.evaluate({ chatId: G1 }).active, false);
});

test("on-groups reopens every group including ones switched off individually", () => {
  const { engine } = fresh();
  engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: G1 });
  engine.setPower({ scope: SCOPE.GROUPS, value: "off" });
  engine.setPower({ scope: SCOPE.GROUPS, value: "on" });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).active, true);
  assert.strictEqual(engine.evaluate({ chatId: G3 }).active, true);
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).active, true);
});

test("off-private stops private chats and not groups", () => {
  const { engine } = fresh();
  engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: G1 });
  engine.setPower({ scope: SCOPE.PRIVATE, value: "off" });
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).reason, REASON.PRIVATE_OFF);
  assert.strictEqual(engine.evaluate({ chatId: G1 }).active, true);
  engine.setPower({ scope: SCOPE.PRIVATE, value: "on" });
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).active, true);
});

test("off-all stops groups and private and cannot be bypassed locally", () => {
  const { engine } = fresh();
  engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: G1 });
  engine.setPower({ scope: SCOPE.ALL, value: "off" });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).reason, REASON.ACCOUNT_OFF);
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).reason, REASON.ACCOUNT_OFF);
  assert.strictEqual(engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: G1 }).ok, false);
  engine.setPower({ scope: SCOPE.GROUPS, value: "on" });
  engine.setPower({ scope: SCOPE.PRIVATE, value: "on" });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).active, false);
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).active, false);
});

test("on-all reopens the whole account", () => {
  const { engine } = fresh();
  engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: G1 });
  engine.setPower({ scope: SCOPE.PRIVATE, value: "off" });
  engine.setPower({ scope: SCOPE.ALL, value: "off" });
  engine.setPower({ scope: SCOPE.ALL, value: "on" });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).active, true);
  assert.strictEqual(engine.evaluate({ chatId: G2 }).active, true);
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).active, true);
});

test("mode and power are independent", () => {
  const { engine } = fresh();
  engine.setMode({ scope: SCOPE.ALL, mode: "dev" });
  engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: G1 });
  engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: G2 });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).mode, "dev");
  assert.strictEqual(engine.evaluate({ chatId: G1 }).active, true);
  assert.strictEqual(engine.evaluate({ chatId: G2 }).mode, "dev");
  assert.strictEqual(engine.evaluate({ chatId: G2 }).active, false);
});

test("state survives a restart (new engine on the same directory)", () => {
  const { engine, acc, dataDir } = fresh();
  engine.setMode({ scope: SCOPE.HERE, mode: "elite", chatId: G1 });
  engine.setPower({ scope: SCOPE.GROUPS, value: "off" });
  engine.setPower({ scope: SCOPE.PRIVATE, value: "off" });
  const again = createControlEngine({ dataDir, account: { read: () => ({ ...acc }), write: (p) => Object.assign(acc, p) } });
  assert.strictEqual(again.evaluate({ chatId: G1 }).mode, "elite");
  assert.strictEqual(again.evaluate({ chatId: G1 }).reason, REASON.GROUPS_OFF);
  assert.strictEqual(again.evaluate({ chatId: PRIV }).reason, REASON.PRIVATE_OFF);
});

test("a legacy groupStates.json is honoured and a corrupt control file degrades to defaults", () => {
  const { dataDir, acc } = fresh();
  fs.writeFileSync(path.join(dataDir, "groupStates.json"), JSON.stringify({ [G1]: true, [G2]: false }));
  fs.writeFileSync(path.join(dataDir, "controlState.json"), "{not json");
  const engine = createControlEngine({ dataDir, account: { read: () => ({ ...acc }), write: (p) => Object.assign(acc, p) } });
  assert.strictEqual(engine.evaluate({ chatId: G1 }).active, true);
  assert.strictEqual(engine.evaluate({ chatId: G2 }).reason, REASON.GROUP_OFF);
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).active, true);
});

test("two accounts never share state", () => {
  const a = fresh();
  const b = fresh();
  a.engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: G1 });
  a.engine.setMode({ scope: SCOPE.HERE, mode: "dev", chatId: G1 });
  assert.strictEqual(b.engine.evaluate({ chatId: G1 }).active, false);
  assert.strictEqual(b.engine.evaluate({ chatId: G1 }).mode, "public");
});

const PRIV2 = "201000000010@s.whatsapp.net";
const LID = "9988776655@lid";

test("off-here in a private chat stops only that chat", () => {
  const { engine } = fresh();
  const r = engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: PRIV });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).reason, REASON.PRIVATE_CHAT_OFF);
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).hardStop, true);
  assert.strictEqual(engine.evaluate({ chatId: PRIV2 }).active, true);
  assert.strictEqual(engine.evaluate({ chatId: G1 }).reason, REASON.GROUP_DEFAULT_OFF);
});

test("on-here in a private chat reopens it, and works for lid chats", () => {
  const { engine } = fresh();
  engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: LID });
  assert.strictEqual(engine.evaluate({ chatId: LID }).active, false);
  engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: LID });
  assert.strictEqual(engine.evaluate({ chatId: LID }).active, true);
});

test("a private on-here cannot reopen a globally stopped private scope or account", () => {
  const { engine } = fresh();
  engine.setPower({ scope: SCOPE.PRIVATE, value: "off" });
  const r = engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: PRIV });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, REASON.PRIVATE_OFF);
  engine.setPower({ scope: SCOPE.PRIVATE, value: "on" });
  engine.setPower({ scope: SCOPE.ALL, value: "off" });
  assert.strictEqual(engine.setPower({ scope: SCOPE.HERE, value: "on", chatId: PRIV }).reason, REASON.ACCOUNT_OFF);
});

test("on-private and on-all clear individually stopped private chats", () => {
  const { engine } = fresh();
  engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: PRIV });
  engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: PRIV2 });
  engine.setPower({ scope: SCOPE.PRIVATE, value: "on" });
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).active, true);
  assert.strictEqual(engine.evaluate({ chatId: PRIV2 }).active, true);
  engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: PRIV });
  engine.setPower({ scope: SCOPE.ALL, value: "on" });
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).active, true);
});

test("private-chat stop survives a restart and is rejected for broadcast jids", () => {
  const { engine, acc, dataDir } = fresh();
  engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: PRIV });
  assert.strictEqual(engine.setPower({ scope: SCOPE.HERE, value: "off", chatId: "120363@newsletter" }).ok, false);
  const again = createControlEngine({ dataDir, account: { read: () => ({ ...acc }), write: (p) => Object.assign(acc, p) } });
  assert.strictEqual(again.evaluate({ chatId: PRIV }).reason, REASON.PRIVATE_CHAT_OFF);
  assert.strictEqual(again.evaluate({ chatId: PRIV2 }).active, true);
});

test("a corrupt privateChats entry is ignored", () => {
  const { dataDir, acc } = fresh();
  fs.writeFileSync(path.join(dataDir, "controlState.json"), JSON.stringify({ privateChats: { [PRIV]: "off", "x@g.us": "off", [PRIV2]: "maybe" } }));
  const engine = createControlEngine({ dataDir, account: { read: () => ({ ...acc }), write: (p) => Object.assign(acc, p) } });
  assert.strictEqual(engine.evaluate({ chatId: PRIV }).active, false);
  assert.strictEqual(engine.evaluate({ chatId: PRIV2 }).active, true);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
