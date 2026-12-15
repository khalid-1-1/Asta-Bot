import permissions from "../../handlers/permissions.js";
import menuData from "../../handlers/menuData.js";
import { getBotName, getBotType } from "../../handlers/botInfo.js";

export const AstaPlugin = {
  command: ["رتبتي", "صلاحياتي"],
  description: "عرض رتبتك وعدد الأوامر المتاحة لك",
  usage: "رتبتي",
  category: "ادوات",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  asta: "on",
};

export function buildRankReport({ level, stats, botName, botType }) {
  return [
    "✧━── ❝ 𝑨𝑺𝑻𝑨 𝑩𝑶𝑻 ❞ ──━✧",
    "",
    `🏅 *رتبتك :* ${permissions.levelLabel(level)}`,
    `🤖 *البوت :* ${botName}`,
    `📌 *نوع البوت :* ${botType}`,
    "",
    `✅ *إجمالي الأوامر :* ${stats.total}`,
    `🛡 *أوامر النخبة :* ${stats.elite}`,
    `🔐 *أوامر الأونر :* ${stats.owner}`,
    `👑 *أوامر المطور :* ${stats.developer}`,
    `👑 *أوامر مالك البوت :* ${stats.botOwner}`,
    `📦 *الأوامر الأساسية :* ${stats.basic}`,
    "",
    "✧━── ❝ 𝑲𝒉𝒂𝒍𝒊𝒅 𝐯1 ❞ ──━✧",
  ].join("\n");
}

async function execute({ sock, msg, sender }) {
  const chatId = msg.key.remoteJid;
  const ctx = await menuData.resolveSenderContext({ sock, msg, sender });
  const level = Number.isInteger(ctx.senderLevel) ? ctx.senderLevel : await permissions.getSenderLevel({ sock, msg });
  const stats = menuData.commandStats({ ...ctx, senderLevel: level });
  const text = buildRankReport({ level, stats, botName: getBotName(), botType: getBotType() });
  return sock.sendMessage(chatId, { text }, { quoted: msg });
}

export default { AstaPlugin, execute };
