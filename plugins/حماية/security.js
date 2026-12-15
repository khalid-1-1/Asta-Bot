import permissions from "../../handlers/permissions.js";
import { getProtection } from "../../core/security/index.js";
import { runSecurityCommand } from "../../core/security/securityCommand.js";

// نظام الحماية: روابط / جهات اتصال / سبام / تكرار / أوامر إدارية.
// المنطق في core/security/ ؛ الإعدادات خاصة بحساب البوت ده بس (security.json في بياناته).
// العرض للنخبة، والتعديل للأونر فأعلى (بيتحقق منه الأمر نفسه بنظام الرتب الموجود).
const AstaPlugin = Object.freeze({
  command: ["حماية", "حمايه"],
  description: "إدارة نظام الحماية ({prefix}حماية مساعدة)",
  usage: "حماية [عرض|تفعيل|ايقاف|روابط|جهات|سبام|تكرار|سجل|مساعدة]",
  elite: "off",
  group: false,
  prv: false,
  lock: "on",
  dev: "off",
  asta: "on"
});

async function execute({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  const level = permissions.toLegacyLevel(await permissions.getSenderLevel({ sock, msg }));
  const protection = await getProtection();
  const res = runSecurityCommand({
    args,
    level,
    groupJid: chatId.endsWith("@g.us") ? chatId : null,
    store: protection.store,
    audit: protection.audit,
  });
  return sock.sendMessage(chatId, { text: res.text }, { quoted: msg });
}

export default { AstaPlugin, execute };
