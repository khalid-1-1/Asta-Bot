import developer from "../../handlers/developer.js";
import { getControlEngine, SCOPE, REASON } from "../../core/control/controlEngine.js";

const AstaPlugin = Object.freeze({
  command: ["on", "off"],
  description: "تشغيل وإيقاف البوت: هنا (الجروب أو المحادثة الخاصة) / الكل / الجروبات / الخاص",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  asta: "on"
});

const SCOPE_WORDS = {
  "هنا": SCOPE.HERE,
  "here": SCOPE.HERE,
  "الكل": SCOPE.ALL,
  "كله": SCOPE.ALL,
  "all": SCOPE.ALL,
  "الجروبات": SCOPE.GROUPS,
  "جروبات": SCOPE.GROUPS,
  "groups": SCOPE.GROUPS,
  "الخاص": SCOPE.PRIVATE,
  "خاص": SCOPE.PRIVATE,
  "private": SCOPE.PRIVATE,
};

const SCOPE_LABEL = {
  [SCOPE.HERE]: "في هذه المحادثة",
  [SCOPE.ALL]: "في الحساب بالكامل",
  [SCOPE.GROUPS]: "في كل الجروبات",
  [SCOPE.PRIVATE]: "في كل المحادثات الخاصة",
};

const BLOCK_TEXT = {
  [REASON.ACCOUNT_OFF]: "البوت متوقف على مستوى الحساب كله. شغّله الأول بـ `{prefix}on الكل`.",
  [REASON.GROUPS_OFF]: "كل الجروبات متوقفة. شغّلها الأول بـ `{prefix}on الجروبات`.",
  [REASON.PRIVATE_OFF]: "كل المحادثات الخاصة متوقفة. شغّلها الأول بـ `{prefix}on الخاص`.",
};

function resolveScope(word, isGroup) {
  if (!word) return isGroup ? SCOPE.HERE : SCOPE.PRIVATE;
  return SCOPE_WORDS[word.toLowerCase()] || SCOPE_WORDS[word] || null;
}

async function execute({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  const isGroup = chatId.endsWith("@g.us");

  const bypassJid = developer.normalize(msg.key.remoteJid);
  if (!msg.key.fromMe && !msg.isOwner && !developer.getDeveloperNumbers().includes(bypassJid)) {
    return;
  }

  const value = msg.command === "off" ? "off" : "on";
  const scope = resolveScope((args?.[0] || "").trim(), isGroup);
  const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

  if (!scope) {
    return reply("❗ النطاق غير معروف. استخدم: هنا / الكل / الجروبات / الخاص");
  }
  const result = getControlEngine().setPower({ scope, value, chatId });

  if (!result.ok) {
    if (result.error === "blocked_by_global") {
      return reply(`🚫 ${BLOCK_TEXT[result.reason] || "الإيقاف العام مفعّل."}`);
    }
    if (result.error === "unsupported_chat") return reply("❗ `هنا` تعمل داخل الجروبات والمحادثات الخاصة فقط.");
    return reply("❌ تعذر تنفيذ الأمر.");
  }

  const stateText = value === "on" ? "تم تشغيل البوت ✅" : "تم إيقاف البوت ❌";
  let note = "";
  if (value === "on" && result.accountOff) note = "\nملحوظة: الحساب متوقف بالكامل، فلن يعمل شيء قبل `{prefix}on الكل`.";
  return reply(`${stateText} ${SCOPE_LABEL[scope]}${note}`);
}

export default { AstaPlugin, execute };
