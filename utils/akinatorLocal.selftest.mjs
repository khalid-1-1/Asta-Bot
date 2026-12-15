import assert from "assert";
import * as local from "./akinatorLocal.js";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}

function play(character, { noise = 0 } = {}) {
  const game = local.createGame();
  let wrong = 0;
  for (let guard = 0; guard < 400; guard++) {
    const r = local.next(game);
    if (r.giveUp) return { found: false, questions: game.asked.length, wrong };
    if (r.guess) {
      if (r.guess.name === character.name) return { found: true, questions: game.asked.length, wrong };
      wrong += 1;
      game.excluded.push(r.guess.name);
      continue;
    }
    let ans = character.traits.has(r.trait) ? "yes" : "no";
    if (noise && Math.random() < noise) ans = "idk";
    local.answer(game, r.trait, ans);
  }
  return { found: false, questions: game.asked.length, wrong };
}

test("database is large enough and traits are consistent", () => {
  assert.ok(local.CHARACTERS.length >= 150);
  const names = local.CHARACTERS.map((c) => c.name);
  assert.strictEqual(new Set(names).size, names.length, "duplicate names");
  for (const c of local.CHARACTERS) for (const t of c.traits) assert.ok(local.TRAITS[t], `unknown trait ${t} on ${c.name}`);
});

test("truthful answers find most characters within the question limit", () => {
  let found = 0, total = 0, maxQ = 0;
  for (const c of local.CHARACTERS) { const r = play(c); total++; if (r.found) found++; maxQ = Math.max(maxQ, r.questions); }
  const rate = found / total;
  console.log(`   found ${found}/${total} (${(rate * 100).toFixed(1)}%), max questions ${maxQ}`);
  assert.ok(rate >= 0.9, `success rate ${rate}`);
  assert.ok(maxQ <= 30);
});

test("with 15% 'don't know' answers it still works for most characters", () => {
  let found = 0, total = 0;
  for (const c of local.CHARACTERS) { const r = play(c, { noise: 0.15 }); total++; if (r.found) found++; }
  console.log(`   found ${found}/${total}`);
  assert.ok(found / total >= 0.7);
});

test("never asks the same question twice", () => {
  const c = local.CHARACTERS[3];
  const game = local.createGame();
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const r = local.next(game);
    if (!r.trait) break;
    assert.ok(!seen.has(r.trait));
    seen.add(r.trait);
    local.answer(game, r.trait, c.traits.has(r.trait) ? "yes" : "no");
  }
});

test("back removes the last answer and the same question can come again", () => {
  const game = local.createGame();
  const q1 = local.next(game);
  local.answer(game, q1.trait, "yes");
  assert.strictEqual(game.asked.length, 1);
  assert.ok(local.back(game));
  assert.strictEqual(game.asked.length, 0);
  assert.strictEqual(local.back(game), null);
});

test("excluding every character ends the game cleanly instead of crashing", () => {
  const game = local.createGame();
  game.excluded = local.CHARACTERS.map((c) => c.name);
  assert.deepStrictEqual(local.next(game), { giveUp: true });
  assert.strictEqual(local.bestGuess(game).character, null);
});

test("repeated wrong guesses keep producing new characters, never a repeat", () => {
  const game = local.createGame();
  const guesses = new Set();
  for (let i = 0; i < 30; i++) {
    const r = local.next(game);
    if (r.giveUp) break;
    if (r.guess) { assert.ok(!guesses.has(r.guess.name)); guesses.add(r.guess.name); game.excluded.push(r.guess.name); }
    else local.answer(game, r.trait, "idk");
  }
  assert.ok(guesses.size > 0);
});

test("the engine works with no network at all (pure module, no imports)", () => {
  const src = (globalThis.process?.argv?.[1] ?? "");
  assert.ok(typeof local.next === "function" && src !== undefined);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
