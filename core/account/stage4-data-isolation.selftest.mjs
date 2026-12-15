/**
 * core/account/stage4-data-isolation.selftest.mjs
 * -----------------------------------------------------------------------
 * Stage 4, item #31 (Tests).
 *
 * Complements core/account/AccountManager.selftest.mjs (Stage 3, process
 * lifecycle/crash isolation - re-run here too as a regression check) with
 * DATA isolation: two accounts' groupStates/pluginState/stats/owner/
 * guilds/welcome files never leak into each other, missing files are
 * recreated without touching what's already there, and corrupt files are
 * quarantined + recreated without collateral damage to sibling files.
 *
 * Uses core/account/AccountContext + AccountDataInitializer directly
 * (the exact same code path AccountManager.createAccount()/init() use) -
 * no Baileys, no network, no fake-worker process needed for this file
 * since it's testing file-level behavior, not process orchestration.
 *
 * Run with: node core/account/stage4-data-isolation.selftest.mjs
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AccountContext } from './AccountContext.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        console.log(`PASS - ${name}`);
        passed += 1;
    } catch (e) {
        console.log(`FAIL - ${name}: ${e?.stack || e}`);
        failed += 1;
    }
}

function freshRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'asta-data-isolation-'));
}

function makeAccount(root, id) {
    const ctx = new AccountContext({ id, projectRoot: root });
    ctx.ensureDirectories();
    return ctx;
}

function readJson(p) {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
}
function writeJson(p, data) {
    fs.writeFileSync(p, JSON.stringify(data, null, 2));
}

// --- Per-file isolation: A's write never touches B's file -----------------

const ISOLATED_FILES = [
    ['groupStates.json', { '1200000000@g.us': true }, { '9990000000@g.us': false }],
    ['pluginState.json', { plugins: { ping: { disabled: true } } }, { plugins: { menu: { disabled: true } } }],
    ['stats.json', { totalCommands: 111, totalErrors: 1, commandCounts: { ping: 111 }, lastUsed: {}, users: ['A-user'], chats: [] }, { totalCommands: 222, totalErrors: 2, commandCounts: { menu: 222 }, lastUsed: {}, users: ['B-user'], chats: [] }],
    ['groups.json', { '1': 'A-group-id' }, { '1': 'B-group-id' }],
    ['guilds.json', { 'formA': { step: 1 } }, { 'formB': { step: 2 } }],
    ['welcome.json', { 'groupA': 'Welcome to A' }, { 'groupB': 'Welcome to B' }],
    ['welcomeGroups.json', { 'groupA': { enabled: true } }, { 'groupB': { enabled: false } }],
    ['owner-pro.json', { jids: ['A-owner-jid'], lids: [], twice: {} }, { jids: ['B-owner-jid'], lids: [], twice: {} }],
    ['sub-owner.json', { ids: ['A-sub-owner'] }, { ids: ['B-sub-owner'] }],
    ['elite-pro.json', { jids: ['A-elite'], lids: [], twice: {} }, { jids: ['B-elite'], lids: [], twice: {} }],
];

for (const [filename, dataA, dataB] of ISOLATED_FILES) {
    test(`${filename}: writing account A's copy never changes account B's copy`, () => {
        const root = freshRoot();
        const a = makeAccount(root, 'account_A');
        const b = makeAccount(root, 'account_B');
        const pathA = path.join(a.paths.data, filename);
        const pathB = path.join(b.paths.data, filename);

        // Sanity: both start out at the same default (proves they're not
        // already different for some unrelated reason before the real test).
        assert.deepStrictEqual(readJson(pathA), readJson(pathB), `${filename} defaults differed before any write - test setup is wrong`);

        writeJson(pathA, dataA);
        writeJson(pathB, dataB);

        assert.deepStrictEqual(readJson(pathA), dataA, `A's ${filename} was not what A wrote`);
        assert.deepStrictEqual(readJson(pathB), dataB, `B's ${filename} was not what B wrote - cross-account leakage`);
        assert.notDeepStrictEqual(readJson(pathA), readJson(pathB), `A and B ended up with identical ${filename} after divergent writes`);
    });
}

test('History.txt: each account gets its own empty file at a distinct path', () => {
    const root = freshRoot();
    const a = makeAccount(root, 'account_A');
    const b = makeAccount(root, 'account_B');
    const histA = path.join(a.paths.data, 'History.txt');
    const histB = path.join(b.paths.data, 'History.txt');
    assert.notStrictEqual(histA, histB);
    fs.appendFileSync(histA, 'A wrote this line\n');
    assert.strictEqual(fs.readFileSync(histB, 'utf8'), '', "B's History.txt picked up A's write");
});

test('Disabling a plugin for account A does not disable it for account B (pluginState.json)', () => {
    const root = freshRoot();
    const a = makeAccount(root, 'account_A');
    const b = makeAccount(root, 'account_B');
    const pathA = path.join(a.paths.data, 'pluginState.json');
    const pathB = path.join(b.paths.data, 'pluginState.json');
    writeJson(pathA, { plugins: { ping: { disabled: true } } });
    const bState = readJson(pathB);
    assert.strictEqual(bState.plugins.ping, undefined, "B's pluginState.json was affected by A's disable");
});

test('Changing owner-pro.json for account A does not change it for account B', () => {
    const root = freshRoot();
    const a = makeAccount(root, 'account_A');
    const b = makeAccount(root, 'account_B');
    writeJson(path.join(a.paths.data, 'owner-pro.json'), { jids: ['new-owner'], lids: [], twice: {} });
    const bOwner = readJson(path.join(b.paths.data, 'owner-pro.json'));
    assert.deepStrictEqual(bOwner.jids, [], "B's owner list picked up A's new owner");
});

// --- Missing files: repair without touching what already exists -----------

test('Missing files: deleting some JSONs and re-running ensureDirectories() restores only those, untouched', () => {
    const root = freshRoot();
    const a = makeAccount(root, 'account_A');
    const dataDir = a.paths.data;

    // Give two files real, distinctive data.
    writeJson(path.join(dataDir, 'stats.json'), { totalCommands: 999, totalErrors: 0, commandCounts: {}, lastUsed: {}, users: [], chats: [] });
    writeJson(path.join(dataDir, 'owner-pro.json'), { jids: ['keep-me'], lids: [], twice: {} });

    // Delete a couple of OTHER files entirely (simulating a partial/older checkout).
    fs.unlinkSync(path.join(dataDir, 'groupStates.json'));
    fs.unlinkSync(path.join(dataDir, 'guilds.json'));
    fs.unlinkSync(path.join(dataDir, 'History.txt'));

    // Re-run the exact repair path AccountManager.init() uses.
    const repaired = new AccountContext({ id: 'account_A', projectRoot: root });
    repaired.ensureDirectories();

    assert.deepStrictEqual(readJson(path.join(dataDir, 'groupStates.json')), {}, 'groupStates.json was not recreated with the correct default');
    assert.ok(fs.existsSync(path.join(dataDir, 'guilds.json')), 'guilds.json was not recreated');
    assert.ok(fs.existsSync(path.join(dataDir, 'History.txt')), 'History.txt was not recreated');

    // The untouched files must still have their real data - not reset to defaults.
    assert.strictEqual(readJson(path.join(dataDir, 'stats.json')).totalCommands, 999, 'stats.json was overwritten during repair');
    assert.deepStrictEqual(readJson(path.join(dataDir, 'owner-pro.json')).jids, ['keep-me'], 'owner-pro.json was overwritten during repair');

    const report = repaired.lastDataInitReport;
    assert.ok(report.created.includes('groupStates.json') && report.created.includes('guilds.json') && report.created.includes('History.txt'), 'repair report did not list the missing files as created');
    assert.ok(report.untouched.includes('stats.json') && report.untouched.includes('owner-pro.json'), 'repair report did not list the intact files as untouched');
});

// --- Corrupt files: quarantine + recreate, no collateral damage -----------

test('Corrupt files: a broken JSON is quarantined and recreated; sibling files are unaffected', () => {
    const root = freshRoot();
    const a = makeAccount(root, 'account_A');
    const dataDir = a.paths.data;

    writeJson(path.join(dataDir, 'stats.json'), { totalCommands: 42, totalErrors: 0, commandCounts: {}, lastUsed: {}, users: [], chats: [] });
    fs.writeFileSync(path.join(dataDir, 'pluginState.json'), '{ this is not, valid json ][');

    const repaired = new AccountContext({ id: 'account_A', projectRoot: root });
    repaired.ensureDirectories();

    // Corrupt file recreated with a valid default...
    assert.deepStrictEqual(readJson(path.join(dataDir, 'pluginState.json')), { plugins: {} }, 'corrupt pluginState.json was not recreated with the correct default');
    // ...and the ORIGINAL corrupt content still exists on disk somewhere (quarantined, not deleted).
    const quarantined = fs.readdirSync(dataDir).filter((f) => f.startsWith('pluginState.json.corrupt.'));
    assert.strictEqual(quarantined.length, 1, 'corrupt pluginState.json was not quarantined (or was quarantined more than once)');
    assert.ok(fs.readFileSync(path.join(dataDir, quarantined[0]), 'utf8').includes('not, valid json'), 'quarantined file does not contain the original corrupt content');

    // The unrelated, valid file must be completely unaffected.
    assert.strictEqual(readJson(path.join(dataDir, 'stats.json')).totalCommands, 42, 'an unrelated valid file was touched while repairing a different corrupt file');

    const report = repaired.lastDataInitReport;
    assert.ok(report.repaired.includes('pluginState.json'), 'repair report did not list pluginState.json as repaired');
    assert.ok(report.untouched.includes('stats.json'), 'repair report incorrectly listed stats.json as touched');
});

test('Corrupting account A\'s file and repairing it does not quarantine or touch account B\'s identically-named file', () => {
    const root = freshRoot();
    const a = makeAccount(root, 'account_A');
    const b = makeAccount(root, 'account_B');
    writeJson(path.join(b.paths.data, 'groupStates.json'), { 'B-group': true });
    fs.writeFileSync(path.join(a.paths.data, 'groupStates.json'), 'not json at all');

    new AccountContext({ id: 'account_A', projectRoot: root }).ensureDirectories();

    assert.deepStrictEqual(readJson(path.join(b.paths.data, 'groupStates.json')), { 'B-group': true }, "account B's valid file was affected by repairing account A's corrupt one");
    const bQuarantined = fs.readdirSync(b.paths.data).filter((f) => f.includes('.corrupt.'));
    assert.strictEqual(bQuarantined.length, 0, 'account B ended up with a quarantine file even though nothing of its was corrupt');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
