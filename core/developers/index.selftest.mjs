/**
 * core/developers/index.selftest.mjs
 * -----------------------------------------------------------------------
 * اختبار كارت المطورين المشترك (core/developers/index.js): نفس الكارت
 * اللي أمر «المطور» بيبعته هو نفسه اللي كل أوامر الزرف بتبعته، والمنشن
 * بيتحسب صح (مركز المطورين، وبعده رقم صاحب البوت من .env، ومش الرقم
 * الافتراضي اللي جاي مع الكود)، والزراير الثلاثة موجودة دايمًا.
 *
 * Run: node core/developers/index.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); console.log(`PASS - ${name}`); passed++; }
    catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}

const card = await import('./index.js');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const devs = (...list) => list;
const khalid = { name: 'Khalid', alias: 'Kurama', title: 'المطور', whatsapp: '201111111111', links: [{ label: 'Website', url: 'https://khalid-hisham.vercel.app/' }] };
const omar = { name: 'Omar', alias: 'Dev', title: 'مطور', whatsapp: '201222222222', links: [] };

// ---------------------------------------------------------------- الشكل
await test('الكارت فيه تحية البوت وقسم المطورين وصندوق التحذير', async () => {
    const built = card.buildDeveloperCard({ developers: devs(khalid, omar), owners: [] });
    assert.ok(built.text.includes('𝕎𝕖𝕝𝕔𝕠𝕞𝕖 𝕥𝕠 『 𝐀𝐒𝐓𝐀 』'), 'تحية البوت في أول الكارت');
    assert.match(built.text, /مطورين البوت/);
    assert.match(built.text, /This number isn't/);
    assert.strictEqual(built.footer, 'Asta');
});

await test('كل مطور: سطر اسمه واسمه المستعار وتحته منشنه', async () => {
    const built = card.buildDeveloperCard({ developers: devs(khalid, omar), owners: [] });
    assert.match(built.text, /• \*Khalid\* • Kurama\n  @201111111111/);
    assert.match(built.text, /• \*Omar\* • Dev\n  @201222222222/);
    assert.deepStrictEqual(built.mentions, ['201111111111@s.whatsapp.net', '201222222222@s.whatsapp.net']);
});

await test('مطور من غير رقم: بينزل باسمه من غير سطر منشن', async () => {
    const built = card.buildDeveloperCard({ developers: devs({ name: 'Ali', alias: '' }), owners: [] });
    assert.match(built.text, /• \*Ali\*/);
    assert.strictEqual(built.text.includes('@'), false);
    assert.deepStrictEqual(built.mentions, []);
});

// ---------------------------------------------------------------- المنشن
await test('الرقم الافتراضي اللي جاي مع الكود مش بيتبعت كمنشن أبدًا', async () => {
    const built = card.buildDeveloperCard({
        developers: devs({ name: 'Khalid', alias: 'Kurama', whatsapp: '201000000000' }),
        owners: [],
    });
    assert.deepStrictEqual(built.mentions, [], 'مفيش رقم في .env: مفيش منشن خالص');
    assert.strictEqual(built.text.includes('@201000000000'), false, 'الرقم الافتراضي مش بيظهر كمنشن');
});

await test('الرقم الافتراضي بياخد مكانه رقم صاحب البوت من .env', async () => {
    const built = card.buildDeveloperCard({
        developers: devs({ name: 'Khalid', alias: 'Kurama', whatsapp: '201000000000' }, omar),
        owners: ['201555555555'],
    });
    assert.deepStrictEqual(built.mentions, ['201555555555@s.whatsapp.net', '201222222222@s.whatsapp.net']);
    assert.match(built.text, /@201555555555/);
    assert.strictEqual(built.text.includes('@201000000000'), false);
});

await test('الرقم المحفوظ في مركز المطورين بيغلب أي حاجة تانية', async () => {
    const built = card.buildDeveloperCard({ developers: devs(khalid), owners: ['201555555555'] });
    assert.deepStrictEqual(built.mentions, ['201111111111@s.whatsapp.net']);
});

await test('نفس الرقم مش بيتكرر في المنشن', async () => {
    const built = card.buildDeveloperCard({
        developers: devs({ name: 'Khalid', alias: 'Kurama', whatsapp: '201000000000' }, { name: 'Khalid 2', alias: 'K', whatsapp: '201555555555' }),
        owners: ['201555555555'],
    });
    assert.deepStrictEqual(built.mentions, ['201555555555@s.whatsapp.net']);
});

// ---------------------------------------------------------------- الزراير
await test('الزراير: الموقع الشخصي وقناة البوت ولوحة التحكم', async () => {
    const buttons = card.developerCardButtons({ developers: devs(khalid), env: {} });
    assert.deepStrictEqual(buttons.map((b) => b.label), ['🌐 موقعي الشخصي', '📢 قناة البوت', '🖥️ لوحة التحكم']);
    assert.strictEqual(buttons[0].url, 'https://khalid-hisham.vercel.app/');
    assert.match(buttons[1].url, /whatsapp\.com\/channel\//);
});

await test('زر اللوحة دايمًا موجود: الدومين الرسمي لو PUBLIC_URL مش متظبّط', async () => {
    const buttons = card.developerCardButtons({ developers: devs(khalid), env: {} });
    const dashboard = buttons.find((b) => b.label.includes('لوحة التحكم'));
    assert.ok(dashboard, 'زر اللوحة لازم يكون موجود');
    assert.match(dashboard.url, /^https:\/\/astabot\.indevs\.in\/?$/);
});

await test('زر اللوحة بياخد PUBLIC_URL لو متظبّط', async () => {
    const buttons = card.developerCardButtons({ developers: devs(khalid), env: { PUBLIC_URL: 'panel.example.com' } });
    assert.strictEqual(buttons.find((b) => b.label.includes('لوحة التحكم')).url, 'https://panel.example.com');
});

await test('زر الموقع بياخد أول لينك شكله موقع من مركز المطورين', async () => {
    const withSite = [{ name: 'X', alias: '', links: [{ label: 'GitHub', url: 'https://github.com/x' }, { label: 'Portfolio', url: 'https://x.dev/' }] }];
    assert.strictEqual(card.siteUrl(withSite), 'https://x.dev/');
    assert.strictEqual(card.siteUrl([]), card.DEFAULT_SITE);
});

// ---------------------------------------------------------------- البعث
await test('البعث: جروب = رسالة واحدة، خاص = نفس النص مع لينكات الزراير', async () => {
    const sent = [];
    const sock = { user: { id: '201000000000@s.whatsapp.net' }, sendMessage: async (jid, content) => { sent.push(content); return { key: { id: 'm1' } }; } };
    const view = card.buildDeveloperCard({ developers: devs(khalid), owners: [] });

    await card.sendDeveloperCard({ sock, chatId: '1203630@g.us', view });
    await card.sendDeveloperCard({ sock, chatId: '201000000000@s.whatsapp.net', view });

    assert.strictEqual(sent.length, 2);
    assert.strictEqual(sent[0].text, card.cardAsText(view));
    assert.strictEqual(sent[1].text, card.cardAsText(view));
    assert.deepStrictEqual(sent[1].mentions, ['201111111111@s.whatsapp.net']);
    assert.match(sent[1].text, /لوحة التحكم: https:\/\/astabot\.indevs\.in/);
});

// ---------------------------------------------------------------- مصدر واحد
await test('أمر «المطور» بيستخدم نفس الباني، مش نسخة من الكارت', async () => {
    const src = fs.readFileSync(path.join(repoRoot, 'plugins', 'المطورين', 'Owner.js'), 'utf8');
    assert.match(src, /from "\.\.\/\.\.\/core\/developers\/index\.js"/);
    assert.match(src, /sendDeveloperCard/);
    assert.strictEqual(src.includes('مطورين البوت'), false, 'مفيش نص كارت جوه الأمر نفسه');
    assert.strictEqual(src.includes("isn't"), false, 'مفيش نص كارت جوه الأمر نفسه');
});

await test('كل أوامر الزرف بتبعت نفس الكارت من نفس الباني', async () => {
    const dir = path.join(repoRoot, 'plugins', 'الزرف');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
    const senders = files.filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('sendZarfCard('));
    assert.ok(senders.length >= 6, `لازم كل أوامر الزرف تبعت الكارت (لقيت ${senders.join(', ')})`);
    for (const f of senders) {
        const src = fs.readFileSync(path.join(dir, f), 'utf8');
        assert.strictEqual(src.includes('مطورين البوت'), false, `${f}: مفيش نص كارت جوه الأمر`);
    }
});

await test('مفيش أي أثر للكارت القديم في الريبو', async () => {
    const banned = ['TWO NUMBERS', 'NO LIMITS', 'Hobby', 'Address :', '『 𝐊𝐇𝐀𝐋𝐈𝐃 』', 'finalMessage', 'Developer Card'];
    const skip = new Set(['node_modules', '.git', 'asta']);
    const hits = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (skip.has(entry.name)) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { walk(full); continue; }
            if (!/\.(js|mjs|json|md)$/.test(entry.name)) continue;
            if (/\.selftest\.mjs$/.test(entry.name)) continue;
            const text = fs.readFileSync(full, 'utf8');
            for (const word of banned) {
                if (text.includes(word)) hits.push(`${path.relative(repoRoot, full)}: ${word}`);
            }
        }
    };
    walk(repoRoot);
    assert.deepStrictEqual(hits, [], 'لسه فيه أثر للكارت القديم');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
