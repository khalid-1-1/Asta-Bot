import { getControlEngine, SCOPE } from "../../core/control/controlEngine.js";

// Stage 9 (multi-user SaaS): the access mode is a per-ACCOUNT setting stored in
// this account's own config.json (it used to be a line of the shared
// asta/config.js, so one bot's change applied to every user's bot).
//
// Who may use this command (Command Control follow-up): the account's OWNER
// - which includes a dynamic Owner ("اونر اضف") and, automatically, the
//   number this bot is linked to (see the fromMe handling in
//   handlers/messages.js) - may set the bot to عام (public) / نخبة (elite) /
//   اونر (owner). Only the hardcoded global developer (handlers/developer.js)
//   may also choose مطور (developer-only): that would otherwise let an
//   account's own owner lock themselves out of their own bot, leaving only
//   the global developer able to use it.

const AstaPlugin = {
  command: ["وضع", "الوضع", "mode"],
  description: "التحكم في وضع الوصول للبوت: للحساب كله أو لجروب بعينه (هنا / الكل)",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  asta: "on",
};


const MODE_ALIASES = {
  "عام": "public",
  "عامة": "public",
  "public": "public",

  "نخبة": "elite",
  "النخبة": "elite",
  "elite": "elite",

  "اونر": "owner",
  "أونر": "owner",
  "اونرات": "owner",
  "أونرات": "owner",
  "owner": "owner",

  "مطور": "dev",
  "المطور": "dev",
  "مطورين": "dev",
  "dev": "dev",
};

const MODE_LABELS = {
  public: "🌐 عام ( الجميع )",
  elite: "🔰 النخبة فأعلى",
  owner: "👑 الأونرات فأعلى",
  dev: "🛡 المطور فقط",
};

const SCOPE_WORDS = {
  "هنا": SCOPE.HERE,
  "here": SCOPE.HERE,
  "الكل": SCOPE.ALL,
  "كله": SCOPE.ALL,
  "all": SCOPE.ALL,
};

const RESET_WORDS = new Set(["افتراضي", "الافتراضي", "default", "وراثة", "reset"]);

async function execute({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  const isGroup = chatId.endsWith("@g.us");
  const engine = getControlEngine();
  const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

  const isDev = msg.isHardcodedOwner === true;
  const isAccountOwner = msg.isOwner === true;
  if (!isDev && !isAccountOwner) {
    return;
  }

  const input = (args[0] || "").trim();
  const scopeWord = (args[1] || "").trim();

  if (!input) {
    const info = engine.describe(chatId);
    const lines = [
      "✧━── ❝ 𝑾𝑶𝑹𝑲𝑰𝑵𝑮 𝑴𝑶𝑫𝑬 ❞ ──━✧",
      "",
      `*وضع الحساب:* ${MODE_LABELS[info.accountMode] || info.accountMode}`,
    ];
    if (isGroup) {
      lines.push(`*وضع هذا الجروب:* ${MODE_LABELS[info.mode] || info.mode}${info.modeSource === "account" ? " (موروث من الحساب)" : " (مخصص)"}`);
    }
    if (info.customGroupModes) lines.push(`*جروبات بوضع مخصص:* ${info.customGroupModes}`);
    lines.push(
      "",
      "*استخدم:*",
      "`{prefix}وضع عام` → الحساب بالكامل",
      "`{prefix}وضع نخبة الكل` → الحساب بالكامل",
      "`{prefix}وضع اونر هنا` → هذا الجروب فقط",
      "`{prefix}وضع افتراضي هنا` → الجروب يرجع يرث وضع الحساب",
    );
    if (isDev) lines.push("`{prefix}وضع مطور` / `{prefix}وضع مطور هنا`");
    lines.push("", "✧━── ❝ 𝑲𝒉𝒂𝒍𝒊𝒅 𝐯1 ❞ ──━✧");
    return await reply(lines.join("\n"));
  }

  let scope = SCOPE.ALL;
  if (scopeWord) {
    scope = SCOPE_WORDS[scopeWord.toLowerCase()] || SCOPE_WORDS[scopeWord];
    if (!scope) return await reply("❗ النطاق غير معروف. استخدم: هنا أو الكل");
  }

  if (RESET_WORDS.has(input.toLowerCase())) {
    if (scope !== SCOPE.HERE) return await reply("❗ للرجوع للوضع الافتراضي اكتب: `{prefix}وضع افتراضي هنا` داخل الجروب");
    if (!isGroup) return await reply("❗ `هنا` تعمل داخل الجروبات فقط.");
    engine.clearGroupMode(chatId);
    const now = engine.describe(chatId);
    return await reply(`✅ الجروب بقى يرث وضع الحساب: ${MODE_LABELS[now.mode] || now.mode}`);
  }

  const target = MODE_ALIASES[input.toLowerCase()] || MODE_ALIASES[input];
  if (!target) {
    return await reply("❗ وضع غير معروف. جرب: عام / نخبة / اونر" + (isDev ? " / مطور" : ""));
  }

  if (target === "dev" && !isDev) {
    return await reply("🚫 وضع «مطور» متاح للمطور العالمي بس، عشان ميقفلش عليك بوتك. جرب: عام / نخبة / اونر");
  }

  if (scope === SCOPE.HERE && !isGroup) {
    return await reply("❗ `هنا` تعمل داخل الجروبات فقط. لتغيير وضع الحساب اكتب {prefix}الوضع من غير `هنا`.");
  }

  try {
    const result = engine.setMode({ scope, mode: target, chatId });
    if (!result.ok) return await reply("❌ تعذر تغيير الوضع.");
    const where = scope === SCOPE.HERE ? "لهذا الجروب فقط" : "للحساب بالكامل";
    await reply(`✅ تم تفعيل الوضع: ${MODE_LABELS[target]} ${where}`);
  } catch (err) {
    await reply("❌ حصل خطأ أثناء تغيير الوضع.");
  }
}

export default { AstaPlugin, execute };
