import { getMainBotPriority } from "../../core/group/mainBotPriority.js";

export const AstaPlugin = {
  command: "اولوية",
  description: "التحكم في أولوية البوت الأساسي: تفعيل/إلغاء، والسماح لبوت فرعي بالعمل بجانبه",
  usage: "اولوية [ تفعيل | الغاء | سماح [رقم_الحساب] | منع [رقم_الحساب] ]",
  category: "المطورين",
  dev: "on",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  asta: "on",
};

const USAGE =
  "الأوامر:\n" +
  "• {prefix}اولوية — عرض الحالة\n" +
  "• {prefix}اولوية تفعيل — البوتات الفرعية تقف في أي جروب فيه البوت الأساسي وهو متصل\n" +
  "• {prefix}اولوية الغاء — كل البوتات تشتغل بدون أولوية\n" +
  "• {prefix}اولوية سماح [رقم_الحساب] — يسمح لبوت فرعي يتكلم جنب الأساسي\n" +
  "• {prefix}اولوية منع [رقم_الحساب] — يرجّعه يقف";

async function execute({ sock, msg, args }) {
  const chat = msg.key.remoteJid;
  const reply = (text) => sock.sendMessage(chat, { text }, { quoted: msg });
  const priority = getMainBotPriority();
  const action = String(args?.[0] || "").trim();
  const self = priority.accountId;

  if (!action) {
    const st = priority.readSettings();
    const allowed = Object.keys(st.allowed);
    return reply(
      `⚖️ *أولوية البوت الأساسي*\n\n` +
      `الحالة: ${st.enabled ? "✅ مفعّلة" : "⛔ ملغية"}\n` +
      `الحساب الحالي: ${self}${self === "default" ? " (الأساسي)" : st.allowed[self] ? " (مسموح له)" : ""}\n` +
      `المسموح لهم: ${allowed.length ? allowed.join("، ") : "لا أحد"}\n\n${USAGE}`
    );
  }

  if (action === "تفعيل") {
    priority.setEnabled(true);
    return reply("✅ تم تفعيل الأولوية: البوتات الفرعية هتقف في أي جروب فيه البوت الأساسي طول ما هو متصل (إلا المسموح لهم).");
  }

  if (action === "الغاء" || action === "إلغاء") {
    priority.setEnabled(false);
    return reply("⛔ تم إلغاء الأولوية: كل البوتات هتشتغل في الجروبات.");
  }

  if (action === "سماح" || action === "منع") {
    const target = String(args?.[1] || (self !== "default" ? self : "")).trim();
    if (!target) return reply("⚠️ اكتب رقم الحساب: اولوية " + action + " acc_xxxx");
    if (target === "default") return reply("ℹ️ البوت الأساسي مش محتاج سماح.");
    const res = priority.setAllowed(target, action === "سماح");
    if (!res) return reply("❌ رقم الحساب غير صالح.");
    return reply(action === "سماح" ? `✅ البوت ${target} هيشتغل جنب البوت الأساسي في كل الجروبات.` : `🔒 البوت ${target} هيقف في الجروبات اللي فيها البوت الأساسي.`);
  }

  return reply(USAGE);
}

export default { AstaPlugin, execute };
