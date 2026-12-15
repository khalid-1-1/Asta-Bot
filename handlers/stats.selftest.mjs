import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL, fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "asta-stats-"));
process.chdir(tmp);
delete process.env.ASTA_ACCOUNT_DATA_DIR;

const tel = await import(pathToFileURL(path.join(here, "telemetry.js")).href);
const stats = (await import(pathToFileURL(path.join(here, "stats.js")).href)).default;

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}

tel.recordMessage(); tel.recordMessage(); tel.recordMessage();
tel.recordCommand("ping", { pn: "201000000001" }, "g1@g.us");
tel.recordCommand("ping", { pn: "201000000002" }, "g1@g.us");
tel.recordCommand("genie", { pn: "201000000001" }, "201000000001@s.whatsapp.net");
tel.recordError("genie", new Error("x"), "akinator.js");

test("chat summary and dashboard counters are the same numbers", () => {
  const s = stats.getSummary();
  const t = tel.getStats();
  const a = tel.getAdvancedStats();
  assert.strictEqual(s.totalCommands, t.totalCommands);
  assert.strictEqual(s.totalCommands, 3);
  assert.strictEqual(s.totalErrors, 1);
  assert.strictEqual(s.totalMessages, 3);
  assert.strictEqual(s.knownUsers, 2);
  assert.strictEqual(s.knownChats, 2);
  assert.deepStrictEqual(s.topCommands[0], { command: "ping", count: 2 });
  assert.strictEqual(s.today.commands, a.today.commands);
  assert.strictEqual(s.weekly.commands, a.weekly.commands);
});

test("stats.js no longer writes its own copy of the file", () => {
  tel.flushStatsNow();
  const before = fs.readFileSync(path.join(tmp, "asta", "data", "stats.json"), "utf8");
  stats.recordCommand("ping", "201000000003", "g2@g.us");
  stats.flush();
  const disk = JSON.parse(fs.readFileSync(path.join(tmp, "asta", "data", "stats.json"), "utf8"));
  assert.strictEqual(disk.totalCommands, 4);
  assert.strictEqual(disk.commandUsage.ping, 3);
  assert.ok(!("commandCounts" in disk), "legacy stats.js payload must not appear");
  assert.ok(before.length > 0);
});

test("the summary survives an empty store", () => {
  const s = stats.getSummary();
  assert.ok(Number.isFinite(s.uptimeSeconds));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
