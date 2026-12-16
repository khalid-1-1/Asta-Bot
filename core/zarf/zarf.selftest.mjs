/**
 * core/zarf/zarf.selftest.mjs
 * -----------------------------------------------------------------------
 * اختبار حقيقي لطبقة الزرف المشتركة (core/zarf/index.js) وقسم «اعدادات زرف»
 * المدمج في أمر «اعدادات» (plugins/إعدادات/settings.js)، من غير أي اتصال
 * واتساب: sock متعمول بيتسجل كل رسالة كان البوت هيبعتها.
 *
 * بيغطي:
 *   - الإعدادات: أربع مفاتيح بالظبط (كارت / صورة الجروب / اسم الجروب / وصف
 *     الجروب)، والحفظ على الديسك، ودمج أي مفتاح جديد، وإن تعديل مفتاح واحد
 *     مبيضيّعش الباقي؛
 *   - اللي اتشال: المنشن المستقلة، وجهة الاتصال، وكل ميديا (حفظ/إرسال صورة
 *     وفويس وصوت وفيديو)؛
 *   - كارت المطوّر: نفس كارت أمر «المطور» بالظبط (core/developers) - بيانات
 *     المطورين بالمنشن وزراير اللوحة والموقع، من غير أي منشن لأعضاء الجروب؛
 *   - صورة الجروب: بتاخد صورة البوت نفسها؛
 *   - حاجز البروفايل وأوامر بروفايل البوت (صورة/اسم/بايو)؛
 *   - «اعدادات زرف» للمطور بس.
 *
 * Run: node core/zarf/zarf.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); console.log(`PASS - ${name}`); passed++; }
    catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-zarf-'));
const dataDir = path.join(scratch, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.ASTA_ACCOUNT_ROOT_DIR = scratch;
process.env.ASTA_ACCOUNT_DATA_DIR = dataDir;

const zarf = await import('./index.js');
const { default: settingsCmd } = await import('../../plugins/إعدادات/settings.js');

const resetZarf = () => {
    for (const f of ['zarfConfig.json', 'zarfProfile.json', 'group.jpeg', 'image.jpeg']) {
        try { fs.rmSync(path.join(dataDir, f), { force: true }); } catch {}
    }
};

// ---------------------------------------------------------------- الإعدادات
await test('الافتراضي: الكارت واسم الجروب ووصفه شغالين، صورة الجروب مقفولة', async () => {
    resetZarf();
    const cfg = zarf.loadZarfConfig();
    assert.strictEqual(cfg.card.status, 'on');
    assert.strictEqual(cfg.group.status, 'on');
    assert.strictEqual(cfg.group.descStatus, 'on');
    assert.strictEqual(cfg.media.status, 'off');
    assert.strictEqual(cfg.profile.minMinutesBetween, 10);
});

await test('مفاتيح الإعدادات أربعة بالظبط: كارت / صورة الجروب / اسم الجروب / وصف', async () => {
    const paths = [...new Set(Object.values(zarf.ZARF_FEATURES).map((f) => f.path))].sort();
    assert.deepStrictEqual(paths, ['card.status', 'group.descStatus', 'group.status', 'media.status']);
});

await test('المنشن المستقلة وجهة الاتصال وكل الميديا اتشالوا من الإعدادات', async () => {
    resetZarf();
    const cfg = zarf.loadZarfConfig();
    assert.strictEqual(cfg.mention, undefined);
    assert.strictEqual(cfg.contact, undefined);
    assert.strictEqual(cfg.audio, undefined);
    assert.strictEqual(cfg.video, undefined);
    for (const word of ['منشن', 'كونتاكت', 'فويس', 'صوت', 'فيديو', 'تفاعل', 'رسالة']) {
        assert.strictEqual(zarf.zarfFeature(word), null, `المفتاح «${word}» لازم يكون اتشال`);
    }
    assert.strictEqual(zarf.zarfTextTarget('كونتاكت-اسم'), null);
    assert.strictEqual(zarf.zarfTextTarget('كونتاكت-رقم'), null);
});

await test('تعديل مفتاح واحد بيتحفظ على الديسك ومبيضيّعش باقي الإعدادات', async () => {
    resetZarf();
    zarf.setZarfValue('group.status', 'off');
    zarf.setZarfValue('group.newSubject', 'نص كارت جديد');
    const saved = JSON.parse(fs.readFileSync(zarf.zarfConfigPath(), 'utf8'));
    assert.strictEqual(saved.group.status, 'off');
    assert.strictEqual(saved.group.newSubject.length > 0, true, 'اسم الجروب القديم لازم يفضل');
    const cfg = zarf.loadZarfConfig();
    assert.strictEqual(cfg.group.newSubject, 'نص كارت جديد');
    assert.strictEqual(cfg.card.status, 'on');
});

await test('ملف إعدادات قديم ناقص: المفاتيح الجديدة بتظهر بالافتراضي', async () => {
    resetZarf();
    fs.writeFileSync(zarf.zarfConfigPath(), JSON.stringify({ group: { status: 'off' } }));
    const cfg = zarf.loadZarfConfig();
    assert.strictEqual(cfg.group.status, 'off');
    assert.strictEqual(cfg.card.status, 'on', 'المفتاح الجديد بياخد الافتراضي');
    assert.strictEqual(cfg.media.status, 'off');
});

await test('ملخص الإعدادات بيعرض المفاتيح الأربعة بس', async () => {
    resetZarf();
    const text = zarf.zarfSummary(zarf.loadZarfConfig());
    assert.match(text, /كارت المطور/);
    assert.match(text, /صورة الجروب/);
    assert.match(text, /اسم الجروب/);
    assert.match(text, /وصف الجروب/);
    for (const gone of ['جهة الاتصال', 'الفويس', 'الفيديو', 'المنشن', 'رسالة النهاية', 'التفاعل']) {
        assert.strictEqual(text.includes(gone), false, `«${gone}» لازم تختفي من الملخص`);
    }
});

await test('المساعدة بتعرض المفاتيح الأربعة وأوامر بروفايل البوت', async () => {
    const help = zarf.zarfHelp();
    assert.match(help, /كارت \| صورة-جروب \| اسم-جروب \| وصف/);
    assert.match(help, /بروفايل البوت/);
    assert.match(help, /اعدادات زرف بايو/);
    assert.strictEqual(help.includes('ابعت'), false, 'أمر إرسال الميديا لازم يكون اتشال');
});

// ---------------------------------------------------------------- الكارت
const devcard = await import('../developers/index.js');

// بيانات المطورين بتيجي من مركز المطورين في اللوحة، والاختبار بيحطها في مجلد مؤقت.
const devDataDir = path.join(scratch, 'dashboard-data');
fs.mkdirSync(devDataDir, { recursive: true });
process.env.DASHBOARD_DATA_DIR = devDataDir;
fs.writeFileSync(path.join(devDataDir, 'developers.json'), JSON.stringify({
    version: 1,
    developers: [
        { name: 'Khalid', alias: 'Kurama', title: 'المطور', whatsapp: '201111111111', links: [{ label: 'Website', url: 'https://khalid-hisham.vercel.app/' }] },
        { name: 'Omar', alias: 'Dev', title: 'مطور', whatsapp: '201222222222', links: [] },
    ],
}));

const cardSock = (sent) => ({
    user: { id: '201000000000:12@s.whatsapp.net' },
    groupMetadata: async () => ({ participants: [{ id: '111@s.whatsapp.net' }, { id: '222@s.whatsapp.net' }, { id: '333@s.whatsapp.net' }] }),
    sendMessage: async (jid, content) => { sent.push(content); return { key: { id: 'm1' } }; },
});

await test('كارت الزرف = كارت أمر «المطور» بالظبط: نفس النص ونفس المنشن ونفس الزراير', async () => {
    resetZarf();
    const sent = [];
    const ok = await zarf.sendZarfCard({ sock: cardSock(sent), jid: '1203630@g.us', msg: { key: { remoteJid: '1203630@g.us' } } });
    assert.strictEqual(ok, true);
    assert.strictEqual(sent.length, 1, 'رسالة واحدة بس: الكارت نفسه');

    const expected = devcard.buildDeveloperCard();
    assert.strictEqual(sent[0].text, devcard.cardAsText(expected), 'نفس الباني، مش نسخة من النص');
    assert.deepStrictEqual(sent[0].mentions, expected.mentions);

    assert.match(sent[0].text, /مطورين البوت/);
    assert.match(sent[0].text, /@201111111111/);
    assert.match(sent[0].text, /@201222222222/);
    assert.match(sent[0].text, /https:\/\/astabot\.indevs\.in/);
    assert.match(sent[0].text, /https:\/\/khalid-hisham\.vercel\.app/);
    assert.match(sent[0].text, /قناة البوت/);
});

await test('المنشن للمطورين بس: أعضاء الجروب مش بيتعملهم منشن', async () => {
    resetZarf();
    const sent = [];
    await zarf.sendZarfCard({ sock: cardSock(sent), jid: '1203630@g.us', msg: { key: { remoteJid: '1203630@g.us' } } });
    assert.deepStrictEqual(sent[0].mentions, ['201111111111@s.whatsapp.net', '201222222222@s.whatsapp.net']);
    assert.strictEqual(sent[0].text.includes('@111'), false);
});

await test('الشات الخاص: الكارت بينزل نص + لينكات (نفس النص بالظبط)', async () => {
    resetZarf();
    const sent = [];
    const ok = await zarf.sendZarfCard({ sock: cardSock(sent), jid: '201000000000@s.whatsapp.net', msg: { key: { remoteJid: '201000000000@s.whatsapp.net' } } });
    assert.strictEqual(ok, true);
    const expected = devcard.buildDeveloperCard();
    assert.strictEqual(sent[0].text, devcard.cardAsText(expected));
    assert.match(sent[0].text, /لوحة التحكم: https:\/\/astabot\.indevs\.in/);
});

await test('الكارت القديم اتشال من الزرف: مفيش نص قديم ولا منشن جماعي ولا باني تاني', async () => {
    const src = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
    for (const gone of ['CARD_TEXT', 'finalMessage', 'zarfMentionJids', 'buildZarfCard']) {
        assert.strictEqual(src.includes(gone), false, `«${gone}» لسه في core/zarf/index.js`);
    }
});

await test('ميزة المنشن المستقلة اتشالت من الأوامر', async () => {
    const zarfCmd = fs.readFileSync(new URL('../../plugins/الزرف/zarf.js', import.meta.url), 'utf8');
    const finishCmd = fs.readFileSync(new URL('../../plugins/الزرف/finish.js', import.meta.url), 'utf8');
    assert.strictEqual(/mention\.status|mention\.text/.test(zarfCmd), false, 'أمر زرف مبقاش يبعت رسالة منشن لوحده');
    assert.strictEqual(/mention\.status|mention\.text/.test(finishCmd), false, 'kickall مبقاش يبعت رسالة منشن لوحده');
});

await test('أوامر الزرف مبقى فيها كونتاكت ولا إرسال ميديا', async () => {
    const zarfCmd = fs.readFileSync(new URL('../../plugins/الزرف/zarf.js', import.meta.url), 'utf8');
    const finishCmd = fs.readFileSync(new URL('../../plugins/الزرف/finish.js', import.meta.url), 'utf8');
    for (const [name, src] of [['زرف', zarfCmd], ['kickall', finishCmd]]) {
        for (const gone of ['contact.status', 'audio.status', 'video.status', 'readZarfMedia', 'zarfMediaMessage', 'saveZarfMedia']) {
            assert.strictEqual(src.includes(gone), false, `${name}: «${gone}» لسه موجود`);
        }
    }
});

await test('كارت المطوّر مقفول: مفيش أي رسالة بتتبعت', async () => {
    resetZarf();
    zarf.setZarfValue('card.status', 'off');
    const sent = [];
    const ok = await zarf.sendZarfCard({ sock: cardSock(sent), jid: '201000000000@s.whatsapp.net' });
    assert.strictEqual(ok, false);
    assert.strictEqual(sent.length, 0);
});

// ---------------------------------------------------------------- صورة الجروب
await test('صورة الجروب: بتتحفظ مرة واحدة وبعدها هي اللي بتتحط، ولو مفيش بتاخد صورة البوت', async () => {
    resetZarf();
    assert.strictEqual(zarf.zarfGroupPicturePath(), null);
    const botImage = path.join(dataDir, 'image.jpeg');
    fs.writeFileSync(botImage, Buffer.from('fake-bot-image'));
    assert.strictEqual(zarf.zarfGroupPicturePath(), botImage, 'من غير صورة جروب محفوظة بياخد صورة البوت');

    const saved = zarf.saveZarfGroupPicture(Buffer.from('fake-group-image'));
    assert.strictEqual(saved, zarf.zarfGroupPictureFile());
    assert.strictEqual(fs.readFileSync(saved, 'utf8'), 'fake-group-image');
    assert.strictEqual(zarf.zarfGroupPicturePath(), saved, 'الصورة المحفوظة بتغلب صورة البوت');
    assert.throws(() => zarf.saveZarfGroupPicture(Buffer.alloc(0)), /فاضي/);
});

// ---------------------------------------------------------------- حاجز البروفايل
await test('حاجز البروفايل: أول تغيير بيعدي، اللي بعده بيتمنع بالوقت، والحد اليومي بيقفل', async () => {
    resetZarf();
    const cfg = zarf.loadZarfConfig();
    const t0 = Date.parse('2026-12-16T10:00:00Z');

    assert.deepStrictEqual(zarf.profileGuard(cfg, t0), { ok: true });
    zarf.noteProfileChange(t0);

    const blocked = zarf.profileGuard(cfg, t0 + 60000);
    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.reason, 'wait');
    assert.match(zarf.profileGuardMessage(blocked), /استنى/);

    const later = t0 + 11 * 60000;
    assert.strictEqual(zarf.profileGuard(cfg, later).ok, true, 'بعد الحاجز بيعدي تاني');

    for (let i = 0; i < 5; i++) zarf.noteProfileChange(later + i * 11 * 60000);
    const daily = zarf.profileGuard(cfg, later + 10 * 11 * 60000);
    assert.strictEqual(daily.ok, false);
    assert.strictEqual(daily.reason, 'daily');
});

// ---------------------------------------------------------------- اعدادات زرف
function harness({ isOwner = true, isHardcodedOwner = false, text = '', level } = {}) {
    const replies = [];
    const sent = [];
    const sock = {
        user: { id: '201000000000@s.whatsapp.net' },
        sendMessage: async (jid, content, options) => { sent.push({ jid, content, options }); replies.push(content.text ?? content); return { key: { id: 'x' } }; },
    };
    const msg = {
        key: { remoteJid: '201000000000@s.whatsapp.net', fromMe: false },
        isOwner,
        isHardcodedOwner,
        senderLevel: level ?? (isHardcodedOwner ? 4 : 2),
        message: { conversation: text },
    };
    return { sock, msg, replies, sent, last: () => replies[replies.length - 1] };
}
const run = (args, ctx) => settingsCmd.execute({ sock: ctx.sock, msg: ctx.msg, args, sender: { pn: '201000000000@s.whatsapp.net' } });

await test('اعدادات زرف من غير اختيار: يبعت الملخص والمساعدة بس، من غير كارت أو منشن', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true });
    await run(['زرف'], dev);
    assert.strictEqual(dev.sent.length, 1, 'يبعت رسالة واحدة بس');
    assert.match(dev.last(), /إعدادات الزرف/);
    assert.match(dev.last(), /المفاتيح \(للمطور فقط\)/);
    assert.doesNotMatch(dev.last(), /astabot\.indevs\.in|Developer ℂ/);
    assert.strictEqual(Object.hasOwn(dev.sent[0].content, 'mentions'), false, 'رسالة الملخص من غير منشن');
});

await test('اعدادات (بدون أوامر): قسم الزرف بيظهر للمطور بس', async () => {
    resetZarf();
    const owner = harness({ isHardcodedOwner: false });
    await run([], owner);
    assert.doesNotMatch(owner.last(), /اعدادات زرف/, 'صاحب البوت العادي مش بيشوف القسم');
    const dev = harness({ isHardcodedOwner: true });
    await run([], dev);
    assert.match(dev.last(), /اعدادات زرف/);
});

await test('اعدادات زرف: غير المطور بيترفض ومفيش أي إعداد بيتغيّر', async () => {
    resetZarf();
    const ctx = harness({ isHardcodedOwner: false, text: '.اعدادات زرف اطفى كارت' });
    await run(['زرف', 'اطفى', 'كارت'], ctx);
    assert.match(ctx.last(), /للمطور بس/);
    assert.strictEqual(zarf.loadZarfConfig().card.status, 'on');
});

await test('اعدادات زرف: المطور بيقفل ويفتح مفتاح، والتغيير بيفضل محفوظ', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true, text: '.اعدادات زرف اطفى كارت' });
    await run(['زرف', 'اطفى', 'كارت'], dev);
    assert.match(dev.last(), /كارت المطور: مقفول/);
    assert.strictEqual(zarf.loadZarfConfig().card.status, 'off');

    const dev2 = harness({ isHardcodedOwner: true, text: '.اعدادات زرف شغل كارت' });
    await run(['زرف', 'شغل', 'كارت'], dev2);
    assert.match(dev2.last(), /كارت المطور: شغّال/);
    assert.strictEqual(zarf.loadZarfConfig().card.status, 'on');
});

await test('اعدادات زرف: صورة الجروب واسمها ووصفها بيتقفلوا ويتفتحوا', async () => {
    resetZarf();
    for (const [word, check] of [
        ['صورة-جروب', (c) => c.media.status],
        ['اسم-جروب', (c) => c.group.status],
        ['وصف', (c) => c.group.descStatus],
    ]) {
        const off = harness({ isHardcodedOwner: true });
        await run(['زرف', 'اطفى', word], off);
        assert.strictEqual(check(zarf.loadZarfConfig()), 'off', `«${word}» لازم يتقفل`);
        const on = harness({ isHardcodedOwner: true });
        await run(['زرف', 'شغل', word], on);
        assert.strictEqual(check(zarf.loadZarfConfig()), 'on', `«${word}» لازم يتفتح`);
    }
});

await test('اعدادات زرف: تعديل نص الكارت القديم بقى أمر فرعي غير معروف', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true, text: '.اعدادات زرف رسالة كلام' });
    await run(['زرف', 'رسالة', 'كلام'], dev);
    assert.match(dev.last(), /أمر فرعي غير معروف/);
});

await test('اعدادات زرف: مفتاح مش معروف بترجع المساعدة من غير ما تغيّر حاجة', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true, text: '.اعدادات زرف شغل كلام' });
    await run(['زرف', 'شغل', 'كلام'], dev);
    assert.match(dev.last(), /مفتاح غير معروف/);
});

await test('اعدادات زرف ابعت: أمر الميديا القديم بقى غير معروف', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true, text: '.اعدادات زرف ابعت صورة' });
    await run(['زرف', 'ابعت', 'صورة'], dev);
    assert.match(dev.last(), /أمر فرعي غير معروف/);
});

await test('اعدادات زرف صورة-جروب: من غير صورة بيطلب رد على صورة ومش بيحفظ حاجة', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true, text: '.اعدادات زرف صورة-جروب' });
    await run(['زرف', 'صورة-جروب'], dev);
    assert.match(dev.last(), /رد على الصورة/);
    assert.strictEqual(fs.existsSync(zarf.zarfGroupPictureFile()), false);
});

await test('اعدادات زرف صورة: من غير صورة بيطلب رد على صورة ومش بيغيّر حاجة', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true, text: '.اعدادات زرف صورة' });
    await run(['زرف', 'صورة'], dev);
    assert.match(dev.last(), /ارد على الصورة/);
    assert.strictEqual(fs.existsSync(path.join(dataDir, 'zarfProfile.json')), false);
});

await test('اعدادات زرف بايو: بيغيّر الحالة عبر السوكيت وبيسجّل التغيير في حاجز البروفايل', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true, text: '.اعدادات زرف بايو كلام جديد' });
    dev.sock.updateProfileStatus = async (value) => { dev.sock.status = value; };
    await run(['زرف', 'بايو', 'كلام', 'جديد'], dev);
    assert.strictEqual(dev.sock.status, 'كلام جديد');
    assert.match(dev.last(), /اتغيّرت/);
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'zarfProfile.json'), 'utf8'));
    assert.strictEqual(state.count, 1);
});

await test('اعدادات زرف اسم: سوكيت مش بيدعم تغيير الاسم بيرجع رسالة واضحة', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true, text: '.اعدادات زرف اسم اسم جديد' });
    await run(['زرف', 'اسم', 'اسم', 'جديد'], dev);
    assert.match(dev.last(), /مش بتدعم تغيير الاسم/);
});

console.log(`\n${passed} passed, ${failed} failed`);
delete process.env.ASTA_ACCOUNT_ROOT_DIR;
delete process.env.ASTA_ACCOUNT_DATA_DIR;
fs.rmSync(scratch, { recursive: true, force: true });
if (failed) process.exit(1);
