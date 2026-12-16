/**
 * core/zarf/zarf.selftest.mjs
 * -----------------------------------------------------------------------
 * اختبار حقيقي لطبقة الزرف المشتركة (core/zarf/index.js) وقسم «اعدادات زرف»
 * المدمج في أمر «اعدادات» (plugins/إعدادات/settings.js)، من غير أي اتصال
 * واتساب: sock متعمول بيتسجل كل رسالة كان البوت هيبعتها.
 *
 * بيغطي:
 *   - الإعدادات: الافتراضي، والحفظ على الديسك، ودمج أي مفتاح جديد، وإن
 *     تعديل مفتاح واحد مبيضيّعش الباقي؛
 *   - الميديا: حفظ/قراءة صورة وفويس، وجسم الرسالة المناسب لكل نوع
 *     (الفويس ptt، الصوت مش ptt)؛
 *   - كارت المطوّر: نصه من finalMessage، وفيه زرار «إعدادات زرف» بلينك
 *     wa.me بالبريفكس الصح، وبيتنزل نص عادي لو الشات مش بيدعم الزراير؛
 *   - حاجز البروفايل: أول تغيير بيعدي، اللي بعده بيتمنع بالوقت، والحد
 *     اليومي بيقفل؛
 *   - «اعدادات زرف» للمطور بس: غير المطور بيترفض ومفيش أي تغيير،
 *     والمطور بيشغّل/يقفل ميزة ويعدّل نص، والتغيير بيفضل محفوظ.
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
    for (const f of ['zarfConfig.json', 'zarfProfile.json']) {
        try { fs.rmSync(path.join(dataDir, f), { force: true }); } catch {}
    }
    try { fs.rmSync(path.join(dataDir, 'zarf'), { recursive: true, force: true }); } catch {}
};

// ---------------------------------------------------------------- الإعدادات
await test('الافتراضي: كارت المطوّر شغّال، رسالة النهاية فيها لينك الداشبورد الجديد', async () => {
    resetZarf();
    const cfg = zarf.loadZarfConfig();
    assert.strictEqual(cfg.card.status, 'on');
    assert.strictEqual(cfg.finalMessage.status, 'on');
    assert.match(cfg.finalMessage.text, /astabot\.indevs\.in/);
    assert.strictEqual(cfg.profile.minMinutesBetween, 10);
});

await test('تعديل مفتاح واحد بيتحفظ على الديسك ومبيضيّعش باقي الإعدادات', async () => {
    resetZarf();
    zarf.setZarfValue('group.status', 'off');
    zarf.setZarfValue('mention.text', 'نص منشن جديد');
    const saved = JSON.parse(fs.readFileSync(zarf.zarfConfigPath(), 'utf8'));
    assert.strictEqual(saved.group.status, 'off');
    assert.strictEqual(saved.group.newSubject.length > 0, true, 'اسم الجروب القديم لازم يفضل');
    const cfg = zarf.loadZarfConfig();
    assert.strictEqual(cfg.mention.text, 'نص منشن جديد');
    assert.strictEqual(cfg.reaction.status, 'on');
});

await test('ملف إعدادات قديم ناقص: المفاتيح الجديدة بتظهر بالافتراضي', async () => {
    resetZarf();
    fs.writeFileSync(zarf.zarfConfigPath(), JSON.stringify({ reaction: { status: 'off' } }));
    const cfg = zarf.loadZarfConfig();
    assert.strictEqual(cfg.reaction.status, 'off');
    assert.strictEqual(cfg.card.status, 'on', 'المفتاح الجديد بياخد الافتراضي');
    assert.strictEqual(cfg.audio.status, 'off');
});

await test('ملخص الإعدادات بيعرض حالة كل ميزة', async () => {
    resetZarf();
    const text = zarf.zarfSummary(zarf.loadZarfConfig());
    assert.match(text, /كارت المطور/);
    assert.match(text, /حماية البروفايل/);
    assert.match(text, /اسم الجروب/);
});

// ---------------------------------------------------------------- الميديا
await test('حفظ وقراءة الصورة والفويس، وجسم الرسالة المناسب لكل نوع', async () => {
    resetZarf();
    zarf.saveZarfMedia('image', Buffer.from('fake-image'));
    zarf.saveZarfMedia('voice', Buffer.from('fake-voice'));
    assert.strictEqual(zarf.hasZarfMedia('image'), true);
    assert.strictEqual(zarf.readZarfMedia('voice').toString(), 'fake-voice');

    const voice = zarf.zarfMediaMessage('voice', Buffer.from('v'));
    assert.strictEqual(voice.ptt, true, 'الفويس لازم يتبعت فويس نوت');
    const audio = zarf.zarfMediaMessage('audio', Buffer.from('a'));
    assert.strictEqual(audio.ptt, false);
    assert.strictEqual(zarf.zarfMediaMessage('image', Buffer.from('i')).image.toString(), 'i');
    assert.strictEqual(zarf.zarfMediaMessage('video', Buffer.from('m')).mimetype, 'video/mp4');
});

await test('أنواع الميديا بالعربي: صورة/فويس/صوت/فيديو', async () => {
    assert.strictEqual(zarf.mediaKind('صورة'), 'image');
    assert.strictEqual(zarf.mediaKind('فويس'), 'voice');
    assert.strictEqual(zarf.mediaKind('صوت'), 'audio');
    assert.strictEqual(zarf.mediaKind('فيديو'), 'video');
    assert.strictEqual(zarf.mediaKind('كلام'), null);
});

// ---------------------------------------------------------------- الكارت
await test('كارت المطوّر: نصه من finalMessage وفيه زرار إعدادات زرف وزراير لينكات', async () => {
    resetZarf();
    const card = zarf.buildZarfCard({ config: zarf.loadZarfConfig(), botNumber: '201000000000' });
    assert.match(card.text, /astabot\.indevs\.in/);
    assert.strictEqual(card.ctas.length, 3);
    assert.match(card.ctas[0].label, /إعدادات زرف/);
    assert.match(card.ctas[0].url, /^https:\/\/wa\.me\/201000000000\?text=/);
    assert.match(decodeURIComponent(card.ctas[0].url), /اعدادات زرف/);
    assert.ok(card.ctas.some((c) => /khalid-hisham/.test(c.url)));
});

await test('كارت المطوّر: لو رسالة النهاية مقفولة بيرجع كارت مختصر فيه التحذير', async () => {
    resetZarf();
    zarf.setZarfValue('finalMessage.status', 'off');
    const card = zarf.buildZarfCard({ config: zarf.loadZarfConfig(), botNumber: '201000000000' });
    assert.doesNotMatch(card.text, /astabot\.indevs\.in/);
    assert.match(card.text, /isn't/);
});

await test('الشات اللي مش بيدعم الزراير: الكارت بينزل نص عادي بلينكاته', async () => {
    resetZarf();
    const sent = [];
    const sock = {
        user: { id: '201000000000:12@s.whatsapp.net' },
        sendMessage: async (jid, content) => { sent.push(content); return { key: { id: 'm1' } }; },
    };
    const ok = await zarf.sendZarfCard({ sock, jid: '201000000000@s.whatsapp.net', msg: { key: { remoteJid: '201000000000@s.whatsapp.net' } }, config: zarf.loadZarfConfig() });
    assert.strictEqual(ok, true);
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0].text, /إعدادات زرف: https:\/\/wa\.me\//);
});

await test('كارت المطوّر مقفول: مفيش أي رسالة بتتبعت', async () => {
    resetZarf();
    zarf.setZarfValue('card.status', 'off');
    const sent = [];
    const sock = { user: { id: '201000000000@s.whatsapp.net' }, sendMessage: async (j, c) => { sent.push(c); } };
    const ok = await zarf.sendZarfCard({ sock, jid: '201000000000@s.whatsapp.net', config: zarf.loadZarfConfig() });
    assert.strictEqual(ok, false);
    assert.strictEqual(sent.length, 0);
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
    const sock = {
        user: { id: '201000000000@s.whatsapp.net' },
        sendMessage: async (jid, content) => { replies.push(content.text ?? content); return { key: { id: 'x' } }; },
    };
    const msg = {
        key: { remoteJid: '201000000000@s.whatsapp.net', fromMe: false },
        isOwner,
        isHardcodedOwner,
        senderLevel: level ?? (isHardcodedOwner ? 4 : 2),
        message: { conversation: text },
    };
    return { sock, msg, replies, last: () => replies[replies.length - 1] };
}
const run = (args, ctx) => settingsCmd.execute({ sock: ctx.sock, msg: ctx.msg, args, sender: { pn: '201000000000@s.whatsapp.net' } });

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

await test('اعدادات زرف: المطور بيقفل ويفتح ميزة، والتغيير بيفضل محفوظ', async () => {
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

await test('اعدادات زرف: تعديل نص المنشن بيحفظ النص كامل', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true, text: '.اعدادات زرف منشن كلام طويل فيه مسافات' });
    await run(['زرف', 'منشن', 'كلام', 'طويل', 'فيه', 'مسافات'], dev);
    assert.match(dev.last(), /اتحفظ/);
    assert.strictEqual(zarf.loadZarfConfig().mention.text, 'كلام طويل فيه مسافات');
});

await test('اعدادات زرف: ميزة مش معروفة بترجع المساعدة من غير ما تغيّر حاجة', async () => {
    resetZarf();
    const dev = harness({ isHardcodedOwner: true, text: '.اعدادات زرف شغل كلام' });
    await run(['زرف', 'شغل', 'كلام'], dev);
    assert.match(dev.last(), /ميزة غير معروفة/);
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
