/**
 * plugins/إعدادات/settings.selftest.mjs
 * -----------------------------------------------------------------------
 * Real end-to-end test of the two WhatsApp commands that manage a bot's own
 * settings - "اعدادات" (plugins/إعدادات/settings.js) and "وضع"
 * (plugins/إعدادات/access-mode.js) - run through their REAL execute()
 * against the REAL core/account/accountSettings.js storage, with only
 * `sock.sendMessage` mocked (to capture what the bot would have replied).
 *
 * Covers:
 *   - viewing stays open to anyone the framework already let through (Elite+,
 *     enforced by the plugin's own `elite: "on"` flag, not tested here);
 *   - CHANGING a value needs msg.isOwner === true (the merged flag
 *     handlers/messages.js computes for: a dynamic Owner, OR the number this
 *     bot is linked to via fromMe, OR the hardcoded developer) - a non-owner
 *     is shown the current settings but nothing changes;
 *   - "اعدادات بريفكس/تشغيل/ايقاف" write to, and "وضع" reads/writes, the SAME
 *     accounts/<id>/config.json (core/account/accountSettings.js) - so a
 *     command-line change and a Dashboard change are always the same value;
 *   - "وضع" lets an account owner choose عام/نخبة/اونر but refuses مطور
 *     unless msg.isHardcodedOwner is also true (only the global developer
 *     may lock a bot to developer-only);
 *   - prefix validation is enforced through the real validatePrefix().
 *
 * Uses a scratch accounts/<id>/ directory only - never this project's own.
 * Run: node plugins/إعدادات/settings.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

let passed = 0, failed = 0;
async function test(name, fn) { try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; } }

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-settings-cmd-'));
process.env.ASTA_ACCOUNT_ROOT_DIR = scratch;
fs.mkdirSync(scratch, { recursive: true });

// Imported AFTER the env var is set, and re-read fresh each test via getAccountConfigPath(),
// so every test can safely reset the file without re-importing anything.
const { default: settingsCmd } = await import('./settings.js');
const { default: accessModeCmd } = await import('./access-mode.js');
const { getAccountConfigPath } = await import('../../core/account/paths.js');
const accountSettings = await import('../../core/account/accountSettings.js');

const configPath = getAccountConfigPath(null);
function resetConfig(initial = {}) {
    accountSettings.invalidateSettingsCache();
    fs.writeFileSync(configPath, JSON.stringify({ accountId: 'test', ...initial }));
}
function readStored() {
    return JSON.parse(fs.readFileSync(configPath, 'utf8')).settings;
}

/** A minimal mock of what execute({ sock, msg, args }) needs. Captures every reply text. */
function harness({ isOwner = false, isHardcodedOwner = false } = {}) {
    const replies = [];
    const sock = { sendMessage: async (jid, content) => { replies.push(content.text); return { key: {} }; } };
    const msg = { key: { remoteJid: '201000000000@s.whatsapp.net', fromMe: false }, isOwner, isHardcodedOwner };
    return { sock, msg, replies, lastReply: () => replies[replies.length - 1] };
}
const run = (cmd, args, ctx) => cmd.execute({ sock: ctx.sock, msg: ctx.msg, args, sender: { pn: '201000000000@s.whatsapp.net' } });

// ============================================================ اعدادات: viewing
await test('اعدادات (no args): shows current prefix/bot-state/mode - works whether or not the sender is the owner', async () => {
    resetConfig({ settings: { prefix: '!', bot: 'on', mode: 'elite' } });
    for (const isOwner of [false, true]) {
        const ctx = harness({ isOwner });
        await run(settingsCmd, [], ctx);
        assert.match(ctx.lastReply(), /البريفكس:\* !/);
        assert.match(ctx.lastReply(), /شغّال/);
        assert.match(ctx.lastReply(), /النخبة/);
    }
});

// ============================================================ اعدادات: editing requires the account owner
await test('اعدادات بريفكس: a NON-owner is refused (shown the settings, told editing needs the owner) and nothing changes', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    const ctx = harness({ isOwner: false });
    await run(settingsCmd, ['بريفكس', '!'], ctx);
    assert.match(ctx.lastReply(), /لصاحب البوت بس/);
    assert.strictEqual(readStored().prefix, '.', 'the file must be untouched');
});
await test('اعدادات بريفكس: the OWNER can change it, it is validated, and it is saved to the SAME file the Dashboard reads', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    const ctx = harness({ isOwner: true });
    await run(settingsCmd, ['بريفكس', '!'], ctx);
    assert.match(ctx.lastReply(), /اتغيّر البريفكس/);
    assert.strictEqual(readStored().prefix, '!');
    assert.strictEqual(accountSettings.getLiveSettings(configPath).prefix, '!', 'the Worker\'s own cache is invalidated immediately');

    const bad = harness({ isOwner: true });
    await run(settingsCmd, ['بريفكس'], bad); // no value given
    assert.match(bad.lastReply(), /اكتب الرمز/);
    const bad2 = harness({ isOwner: true });
    await run(settingsCmd, ['بريفكس', 'a b'], bad2); // invalid (space)
    assert.match(bad2.lastReply(), /❌/);
    assert.strictEqual(readStored().prefix, '!', 'invalid input never overwrites the last good value');
});
await test('اعدادات تشغيل / اعدادات ايقاف: the OWNER can turn the bot on/off; a non-owner cannot', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    const owner = harness({ isOwner: true });
    await run(settingsCmd, ['ايقاف'], owner);
    assert.strictEqual(readStored().bot, 'off');
    assert.match(owner.lastReply(), /متوقف/);
    const notOwner = harness({ isOwner: false });
    await run(settingsCmd, ['تشغيل'], notOwner);
    assert.strictEqual(readStored().bot, 'off', 'a non-owner cannot turn it back on');
    await run(settingsCmd, ['تشغيل'], owner);
    assert.strictEqual(readStored().bot, 'on');
});
await test('اعدادات: an unknown sub-command shows the help text and changes nothing', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    const ctx = harness({ isOwner: true });
    await run(settingsCmd, ['zzz'], ctx);
    assert.match(ctx.lastReply(), /غير معروف/);
    assert.strictEqual(readStored().bot, 'on');
});

// ============================================================ وضع: who may run it, and what they may choose
await test('وضع (no args): shows the current mode and the options available to THIS sender (مطور only shown to the hardcoded developer)', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    const owner = harness({ isOwner: true, isHardcodedOwner: false });
    await run(accessModeCmd, [], owner);
    assert.doesNotMatch(owner.lastReply(), /وضع مطور/, 'a regular account owner is never offered the developer option');
    const dev = harness({ isOwner: true, isHardcodedOwner: true });
    await run(accessModeCmd, [], dev);
    assert.match(dev.lastReply(), /وضع مطور/);
});
await test('وضع: neither a non-owner nor a plain viewer can change the mode', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    const ctx = harness({ isOwner: false, isHardcodedOwner: false });
    await run(accessModeCmd, ['نخبة'], ctx);
    assert.strictEqual(ctx.replies.length, 0, 'silently ignored, like a command that does not apply to them');
    assert.strictEqual(readStored().mode, 'public');
});
await test('وضع عام/نخبة/اونر: the account OWNER (dynamic Owner or the bot\'s own linked number) can set any of these three', async () => {
    for (const [word, expected] of [['عام', 'public'], ['نخبة', 'elite'], ['اونر', 'owner'], ['أونر', 'owner']]) {
        resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
        const ctx = harness({ isOwner: true, isHardcodedOwner: false });
        await run(accessModeCmd, [word], ctx);
        assert.strictEqual(readStored().mode, expected, word);
        assert.match(ctx.lastReply(), /تم تفعيل الوضع/, word);
    }
});
await test('وضع مطور: refused for a regular account owner (would lock them out of their own bot) - even English "dev"', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    for (const word of ['مطور', 'المطور', 'dev']) {
        const ctx = harness({ isOwner: true, isHardcodedOwner: false });
        await run(accessModeCmd, [word], ctx);
        assert.match(ctx.lastReply(), /متاح للمطور العالمي بس/, word);
        assert.strictEqual(readStored().mode, 'public', word);
    }
});
await test('وضع مطور: allowed for the hardcoded global developer only', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    const dev = harness({ isOwner: true, isHardcodedOwner: true });
    await run(accessModeCmd, ['مطور'], dev);
    assert.strictEqual(readStored().mode, 'dev');
    assert.match(dev.lastReply(), /تم تفعيل الوضع.*مطور/);
});
await test('وضع: an unrecognised word is refused with a helpful message and changes nothing', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    const ctx = harness({ isOwner: true });
    await run(accessModeCmd, ['zzz'], ctx);
    assert.match(ctx.lastReply(), /وضع غير معروف/);
    assert.strictEqual(readStored().mode, 'public');
});

// ============================================================ cross-command sync
await test('اعدادات and وضع read/write the SAME per-account file: a prefix set by one command shows in the other\'s view', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    const owner = harness({ isOwner: true, isHardcodedOwner: true });
    await run(settingsCmd, ['بريفكس', '#'], owner);
    await run(accessModeCmd, ['اونر'], owner);
    const view = harness({ isOwner: true });
    await run(settingsCmd, [], view);
    assert.match(view.lastReply(), /البريفكس:\* #/);
    assert.match(view.lastReply(), /الأونرات فأعلى/);
});
await test('...and this is exactly what the Dashboard reads: same file, same accountSettings.readSettings()', async () => {
    resetConfig({ settings: { prefix: '.', bot: 'on', mode: 'public' } });
    await run(settingsCmd, ['بريفكس', '$'], harness({ isOwner: true }));
    assert.strictEqual(accountSettings.readSettings(configPath).prefix, '$');
});

console.log(`\n${passed} passed, ${failed} failed`);
delete process.env.ASTA_ACCOUNT_ROOT_DIR;
fs.rmSync(scratch, { recursive: true, force: true });
if (failed) process.exit(1);
