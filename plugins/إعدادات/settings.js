import { getAccountConfigPath } from '../../core/account/paths.js';
import { getLiveSettings, validatePrefix, writeSettings, invalidateSettingsCache, MAX_PREFIX_LENGTH } from '../../core/account/accountSettings.js';

const AstaPlugin = {
    command: "اعدادات",
    description: "عرض وتعديل إعدادات هذا البوت (البريفكس / تشغيل البوت) - متزامن مع لوحة التحكم",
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

function apply(patch) {
    const configPath = getAccountConfigPath(null);
    if (!configPath) throw new Error("no account context");
    const next = writeSettings(configPath, patch);
    invalidateSettingsCache();
    return next;
}

async function execute({ sock, msg, args }) {
    const chatId = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

    const sub = (args[0] || "").trim().toLowerCase();


    if (!sub) {
        return reply(`${summary(getLiveSettings())}\n${HELP}`.trim());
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

    return reply(`❗ أمر فرعي غير معروف.\n${HELP}`.trim());
}

export default { AstaPlugin, execute };
