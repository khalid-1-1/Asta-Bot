import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { createNumberGuard, canonicalizeNumber, GUARD } from "./numberGuard.js";
import { createDevAccessCodeService, dayKeyOf, endOfUtcDay, FAIL } from "../security/devAccessCode.js";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
const throwsCode = (fn, code) => { try { fn(); } catch (e) { assert.strictEqual(e.code, code); return e; } assert.fail(`expected ${code}`); };

const DEV = "201000000000";
function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-guard-"));
  const clock = { t: Date.UTC(2026, 10, 21, 12, 0, 0) };
  const now = () => clock.t;
  const seedBytes = Buffer.alloc(32, 7);
  const codes = createDevAccessCodeService({ filePath: path.join(dir, "dev.json"), now, randomBytes: () => seedBytes });
  let stillDev = true;
  const events = [];
  const guard = createNumberGuard({
    filePath: path.join(dir, "reg.json"), now, devCodes: codes,
    isDeveloperNumber: (d) => d === DEV,
    isActorStillDeveloper: () => stillDev,
    audit: (e) => events.push(e),
    ttlMs: 10 * 60_000, ...opts,
  });
  return { guard, codes, clock, events, setStillDev: (v) => { stillDev = v; }, dir };
}
const devAuthz = (code) => ({ actorKind: "dashboard", actorId: "u1", isDeveloper: true, securityCode: code });

test("canonicalize unifies formats", () => {
  for (const v of ["201012345678", "+20 101 234 5678", "00201012345678", "2001012345678", "٢٠١٠١٢٣٤٥٦٧٨", "201012345678@s.whatsapp.net", "201012345678:12@s.whatsapp.net"]) assert.strictEqual(canonicalizeNumber(v), "201012345678", v);
  for (const v of ["", "abc", "0101234", "123", "99@lid", "2010123456789012345", null]) assert.strictEqual(canonicalizeNumber(v), null, String(v));
});

test("same number cannot be reserved by two accounts, different formats too", () => {
  const { guard } = setup();
  guard.reserve({ phoneNumber: "201012345678", accountId: "a" });
  throwsCode(() => guard.reserve({ phoneNumber: "+20 101 234 5678", accountId: "b" }), GUARD.IN_USE);
  throwsCode(() => guard.reserve({ phoneNumber: "2001012345678", accountId: "b" }), GUARD.IN_USE);
});

test("same account may re-request the same number (idempotent)", () => {
  const { guard } = setup();
  guard.reserve({ phoneNumber: "201012345678", accountId: "a" });
  guard.reserve({ phoneNumber: "201012345678", accountId: "a" });
});

test("a reservation expires and frees the number", () => {
  const { guard, clock } = setup();
  guard.reserve({ phoneNumber: "201012345678", accountId: "a" });
  clock.t += 11 * 60_000;
  guard.reserve({ phoneNumber: "201012345678", accountId: "b" });
});

test("release frees the number; linked numbers do not expire", () => {
  const { guard, clock } = setup();
  guard.reserve({ phoneNumber: "201012345678", accountId: "a" });
  guard.confirm({ accountId: "a", connectedNumber: "201012345678" });
  clock.t += 24 * 3600_000;
  throwsCode(() => guard.reserve({ phoneNumber: "201012345678", accountId: "b" }), GUARD.IN_USE);
  guard.release({ accountId: "a" });
  guard.reserve({ phoneNumber: "201012345678", accountId: "b" });
});

test("failed pairing releases only the reservation, not a linked number", () => {
  const { guard } = setup();
  guard.reserve({ phoneNumber: "201012345678", accountId: "a" });
  guard.release({ accountId: "a", onlyReserved: true });
  guard.reserve({ phoneNumber: "201012345678", accountId: "b" });
  guard.confirm({ accountId: "b", connectedNumber: "201012345678" });
  guard.release({ accountId: "b", onlyReserved: true });
  throwsCode(() => guard.reserve({ phoneNumber: "201012345678", accountId: "c" }), GUARD.IN_USE);
});

test("an account linked to one number cannot reserve another", () => {
  const { guard } = setup();
  guard.reserve({ phoneNumber: "201012345678", accountId: "a" });
  guard.confirm({ accountId: "a", connectedNumber: "201012345678" });
  throwsCode(() => guard.reserve({ phoneNumber: "201099999999", accountId: "a" }), GUARD.IN_USE);
});

test("connected number that belongs to another account is rejected", () => {
  const { guard } = setup();
  guard.reserve({ phoneNumber: "201012345678", accountId: "a" });
  guard.confirm({ accountId: "a", connectedNumber: "201012345678" });
  guard.reserve({ phoneNumber: "201055555555", accountId: "b" });
  throwsCode(() => guard.confirm({ accountId: "b", connectedNumber: "201012345678" }), GUARD.IN_USE);
});

test("developer number is blocked without developer rights", () => {
  const { guard } = setup();
  throwsCode(() => guard.reserve({ phoneNumber: DEV, accountId: "a" }), GUARD.PROTECTED);
  throwsCode(() => guard.reserve({ phoneNumber: DEV, accountId: "a", authz: { isDeveloper: false, securityCode: "X" } }), GUARD.PROTECTED);
});

test("a developer can install on a developer number without any security code", () => {
  const { guard } = setup();
  guard.reserve({ phoneNumber: DEV, accountId: "a", authz: devAuthz(undefined) });
});

test("a developer number is still refused for a non-developer even if a code is sent", () => {
  const { guard, codes } = setup();
  throwsCode(() => guard.reserve({ phoneNumber: DEV, accountId: "b", authz: { isDeveloper: false, securityCode: codes.view().code } }), GUARD.PROTECTED);
});

test("developer rights revoked before the link completes: connection is refused", () => {
  const { guard, codes, setStillDev } = setup();
  guard.reserve({ phoneNumber: DEV, accountId: "a", authz: devAuthz(codes.view().code) });
  setStillDev(false);
  throwsCode(() => guard.confirm({ accountId: "a", connectedNumber: DEV }), GUARD.REVOKED);
});

test("connecting a developer number that was never authorised is refused", () => {
  const { guard } = setup();
  guard.reserve({ phoneNumber: "201055555555", accountId: "a" });
  throwsCode(() => guard.confirm({ accountId: "a", connectedNumber: DEV }), GUARD.PROTECTED);
});

test("operator (default account) may hold a developer number; non-operator may not", () => {
  const { guard } = setup();
  guard.confirm({ accountId: "default", connectedNumber: DEV, operator: true });
  throwsCode(() => guard.confirm({ accountId: "x", connectedNumber: DEV }), GUARD.IN_USE);
});

test("reconcile registers existing linked numbers and reports conflicts", () => {
  const { guard } = setup();
  const r = guard.reconcile([{ accountId: "a", phoneNumber: "201012345678:3@s.whatsapp.net" }, { accountId: "b", phoneNumber: "201012345678" }]);
  assert.strictEqual(r.added, 1);
  assert.strictEqual(r.conflicts.length, 1);
  throwsCode(() => guard.reserve({ phoneNumber: "201012345678", accountId: "c" }), GUARD.IN_USE);
});

test("the registry stores hashes, not phone numbers, and codes are never written to disk", () => {
  const { guard, codes, dir } = setup();
  guard.reserve({ phoneNumber: "201012345678", accountId: "a" });
  const code = codes.view().code;
  const all = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
  assert.ok(!all.includes("201012345678"));
  assert.ok(!all.includes(code.replace(/-/g, "")));
});

test("daily code: stable within a day, changes next day, 12 chars", () => {
  const { codes, clock } = setup();
  const a = codes.view().code;
  clock.t += 3600_000;
  assert.strictEqual(codes.view().code, a);
  assert.strictEqual(a.replace(/-/g, "").length, 12);
  assert.strictEqual(dayKeyOf(clock.t), "2026-11-21");
  clock.t = endOfUtcDay(clock.t) + 1;
  assert.notStrictEqual(codes.view().code, a);
});

test("concurrent-style race: second reserve of the same number always loses", () => {
  const { guard } = setup();
  const results = ["a", "b", "c"].map((id) => { try { guard.reserve({ phoneNumber: "201077777777", accountId: id }); return "ok"; } catch (e) { return e.code; } });
  assert.deepStrictEqual(results, ["ok", GUARD.IN_USE, GUARD.IN_USE]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
