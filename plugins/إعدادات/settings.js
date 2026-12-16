import { getAccountConfigPath } from '../../core/account/paths.js';
import { getLiveSettings, validatePrefix, writeSettings, invalidateSettingsCache, MAX_PREFIX_LENGTH } from '../../core/account/accountSettings.js';
import { rawArgs } from '../../utils/astaText.js';
import {
    loadZarfConfig,
    setZarfValue,
    zarfSummary,
    zarfHelp,
    zarfFeature,
    zarfTextTarget,
    sendZarfCard,
    readZarfMedia,
    zarfMediaMessage,
    mediaKind,
    MEDIA_LABELS,
    profileGuard,
    noteProfileChange,
    profileGuardMessage,
    applyProfilePicture,
    applyProfileName,
    applyProfileStatus,
} from '../../core/zarf/index.js';

const AstaPlugin = {
    command: "اعدادات",
    description: "عرض وتعديل إعدادات هذا البوت (البريفكس / تشغيل البوت / إعدادات الزرف) - متزامن مع لوحة التحكم",
    elite: "on",
    group: false,
    prv: false,
    lock: "off",
    dev: "off",
};

const MODE_LABELS = {
    public: "🌐 عام ( الجميع )",
    elite: "🔰 النخبة فأعلى",
    owner: "👑 الأونرات فأعلى",
    dev: "🛡 المطور فقط",
};

// قسم «اعدادات زرف» للمطور بس: handlers/messages.js بتحط isHardcodedOwner
// (المطور العالمي من .env) وsenderLevel (4 = مطور) على الرسالة قبل التنفيذ.
function isDeveloper(msg) {
    return msg?.isHardcodedOwner === true || Number(msg?.senderLevel) >= 4;
}

function summary(s) {
    return `
✧━── ❝ ⚙️ 𝑺𝑬𝑻𝑻𝑰𝑵𝑮𝑺 ❞ ──━✧

*البريفكس:* ${s.prefix === "" ? "( بدون )" : s.prefix}
*حالة البوت:* ${s.bot === "on" ? "🟢 شغّال" : "🔴 متوقف"}
*وضع الوصول:* ${MODE_LABELS[s.mode] || s.mode}`;
}

const HELP = `
*تعديل :*
\`{prefix}اعدادات بريفكس <رمز>\`   → تغيير البريفكس (1-${MAX_PREFIX_LENGTH} رمز، بدون مسافات أو فارغ)
\`{prefix}اعدادات تشغيل\`          → تشغيل البوت
\`{prefix}اعدادات ايقاف\`          → إيقاف البوت
\`{prefix}وضع <عام/نخبة/اونر>\`    → تغيير من يقدر يستخدم البوت

*كل تعديل بيتزامن فورًا مع لوحة التحكم.*

✧━── ❝ 𝑲𝒉𝒂𝒍𝒊𝒅 𝐯1 ❞ ──━✧`;

// سطر واحد بس بيظهر للمطور، عشان قسم الزرف ميبانش لحد تاني.
const ZARF_HINT = `
*الزرف (للمطور فقط):*
\`{prefix}اعدادات زرف\`              → لوحة إعدادات الزرف كاملة
\`{prefix}اعدادات زرف شغل <ميزة>\`   → تشغيل ميزة
\`{prefix}اعدادات زرف اطفى <ميزة>\`  → قفل ميزة
\`{prefix}اعدادات زرف صورة\`         → صورة بروفايل البوت (رد على صورة)
\`{prefix}اعدادات زرف اسم <نص>\`     → اسم البروفايل
\`{prefix}اعدادات زرف بايو <نص>\`    → حالة البروفايل`;

function apply(patch) {
    const configPath = getAccountConfigPath(null);
    if (!configPath) throw new Error("no account context");
    const next = writeSettings(configPath, patch);
    invalidateSettingsCache();
    return next;
}

/**
 * النص اللي بعد الكلمة رقم `count` في الرسالة الأصلية (بعد الأمر نفسه).
 * rawArgs بترجّع كل حاجة بعد أول كلمة، فبنشيل الكلمات اللي بعدها واحدة واحدة
 * عشان النص الطويل (بسطوره) يفضل زي ما هو.
 */
function textAfter(msg, count) {
    let rest = rawArgs(msg);
    for (let i = 0; i < count; i++) rest = rest.replace(/^\s*\S+\s*/, '');
    return rest.trim();
}

async function repliedImage(msg) {
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const node = quoted?.imageMessage || msg.message?.imageMessage;
    if (!node) return null;
    const { downloadContentFromMessage } = await import("@whiskeysockets/baileys");
    const stream = await downloadContentFromMessage(node, "image");
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

/** كل تغيير في البروفايل بيعدي من هنا: الحاجز الزمني الأول، وبعده التغيير. */
async function withProfileGuard({ reply, change, done }) {
    const guard = profileGuard(loadZarfConfig());
    if (!guard.ok) return reply(profileGuardMessage(guard));
    try {
        await change();
        noteProfileChange();
        return reply(done);
    } catch (err) {
        return reply(`❌ ${err?.message || err}`);
    }
}

/** «اعدادات زرف» وكل أوامرها الفرعية - للمطور فقط. */
async function zarfPanel({ sock, msg, args }) {
    const chatId = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });
    const action = String(args[1] || "").trim();
    const word = String(args[2] || "").trim();

    if (!action) {
        const config = loadZarfConfig();
        await sendZarfCard({ sock, jid: chatId, msg, config, mention: false }).catch(() => {});
        return reply(`${zarfSummary(config)}\n\n${zarfHelp()}`.trim());
    }

    if (action === "شغل" || action === "شغّل" || action === "تشغيل") {
        const feature = zarfFeature(word);
        if (!feature) return reply("❗ ميزة غير معروفة.\n" + zarfHelp());
        setZarfValue(feature.path, "on");
        return reply(`✅ ${feature.label}: شغّال.`);
    }

    if (action === "اطفى" || action === "أطفى" || action === "ايقاف" || action === "إيقاف" || action === "قفل") {
        const feature = zarfFeature(word);
        if (!feature) return reply("❗ ميزة غير معروفة.\n" + zarfHelp());
        setZarfValue(feature.path, "off");
        return reply(`🔴 ${feature.label}: مقفول.`);
    }

    if (action === "انتظار") {
        const minutes = parseInt(word, 10);
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) return reply("❗ اكتب عدد دقايق بين 1 و 1440.");
        setZarfValue("profile.minMinutesBetween", minutes);
        return reply(`✅ حاجز تغيير البروفايل بقى ${minutes} دقيقة بين كل تغيير والتاني.`);
    }

    if (action === "صورة") {
        const buffer = await repliedImage(msg);
        if (!buffer || !buffer.length) return reply("❗ ارد على الصورة اللي عايزها صورة بروفايل للبوت واكتب: اعدادات زرف صورة");
        return withProfileGuard({
            reply,
            change: () => applyProfilePicture(sock, buffer),
            done: "✅ صورة بروفايل البوت اتغيّرت.",
        });
    }

    if (action === "اسم") {
        const value = textAfter(msg, 2);
        if (!value) return reply("❗ اكتب الاسم بعد الأمر: اعدادات زرف اسم <الاسم>");
        return withProfileGuard({
            reply,
            change: () => applyProfileName(sock, value),
            done: `✅ اسم بروفايل البوت بقى: ${value}`,
        });
    }

    if (action === "بايو" || action === "حالة" || action === "ستاتوس") {
        const value = textAfter(msg, 2);
        if (!value) return reply("❗ اكتب نص الحالة بعد الأمر: اعدادات زرف بايو <النص>");
        return withProfileGuard({
            reply,
            change: () => applyProfileStatus(sock, value),
            done: "✅ حالة بروفايل البوت اتغيّرت.",
        });
    }

    if (action === "ابعت" || action === "بعت") {
        const kind = mediaKind(word);
        if (!kind) return reply("❗ اكتب نوع الميديا: صورة | فويس | صوت | فيديو");
        const buffer = readZarfMedia(kind);
        if (!buffer) return reply(`✖ مفيش ${MEDIA_LABELS[kind]} محفوظة.`);
        return sock.sendMessage(chatId, zarfMediaMessage(kind, buffer), { quoted: msg });
    }

    const target = zarfTextTarget(action);
    if (target) {
        const value = textAfter(msg, 2);
        if (!value) return reply("❗ اكتب النص بعد الأمر.");
        setZarfValue(target, value);
        return reply("✅ النص اتحفظ.");
    }

    return reply("❗ أمر فرعي غير معروف.\n" + zarfHelp());
}

async function execute({ sock, msg, args = [], sender }) {
    const chatId = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

    const sub = (args[0] || "").trim().toLowerCase();

    if (sub === "زرف" || sub === "zarf") {
        if (!isDeveloper(msg)) return reply(`${summary(getLiveSettings())}\n\n🚫 قسم إعدادات الزرف للمطور بس.`.trim());
        return zarfPanel({ sock, msg, args });
    }

    if (!sub) {
        const extra = isDeveloper(msg) ? ZARF_HINT : "";
        return reply(`${summary(getLiveSettings())}\n${HELP}${extra}`.trim());
    }

    const WRITE_SUBCOMMANDS = ["بريفكس", "prefix", "تشغيل", "on", "ايقاف", "إيقاف", "off"];
    if (WRITE_SUBCOMMANDS.includes(sub) && msg.isOwner !== true) {
        return reply(`${summary(getLiveSettings())}\n\n🚫 تغيير الإعدادات لصاحب البوت بس.`.trim());
    }

    if (sub === "بريفكس" || sub === "prefix") {
        let value = args[1];

        // لازم تكتب رمز أو كلمة "فارغ" صراحةً - مش هنمسح البريفكس بالغلط لمجرد إنك
        // كتبت "اعدادات بريفكس" من غير ما تكمل.
        if (value === undefined || value.trim() === "") {
            return reply("❗ اكتب الرمز اللي عايزه بعد الكلمة (أو اكتب «فارغ» عشان تشغّل البوت من غير بريفكس).");
        }
        if (value === "فارغ") {
            value = "";
        }

        // يتم تشغيل دالة الفحص فقط إذا لم يكن البريفكس فارغاً
        if (value !== "") {
            const r = validatePrefix(value);
            if (!r.ok) return reply(`❌ ${r.error}`);
            value = r.value;
        }
        
        const next = apply({ prefix: value });
        return reply(`✅ اتغيّر البريفكس لـ: ${next.prefix === "" ? "( بدون )" : next.prefix}`);
    }


    if (sub === "تشغيل" || sub === "on") {
        const next = apply({ bot: "on" });
        return reply(`✅ البوت شغّال دلوقتي (${MODE_LABELS[next.mode] || next.mode}).`);
    }

    if (sub === "ايقاف" || sub === "إيقاف" || sub === "off") {
        apply({ bot: "off" });
        return reply("🔴 البوت متوقف دلوقتي.");
    }

    return reply(`❗ أمر فرعي غير معروف.\n${HELP}${isDeveloper(msg) ? ZARF_HINT : ""}`.trim());
}

export default { AstaPlugin, execute };
