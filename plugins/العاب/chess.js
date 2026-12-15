import { getButtonsEngine, getButtonsTransport, isButtonsEnabled } from "../../core/buttons/index.js";

// لعبة الشطرنج: صفحة HTML بتتخدم من سيرفر الداشبورد (dashboard/public/games/chess.html)
// والأمر بيبعت كارت فيه زرار "العب" بيفتح الصفحة. مفيش حالة محفوظة هنا، اللعبة كلها في المتصفح.
const GAME_PATH = "/assets/games/chess.html";

const AstaPlugin = Object.freeze({
  command: ["شطرنج", "chess"],
  description: "لعبة شطرنج ضد البوت (كارت بزرار يفتح اللعبة)",
  usage: "شطرنج",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  cooldown: 3000,
});

export function gameUrl(env = process.env) {
  const base = String(env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
  return base ? `${base}${GAME_PATH}` : null;
}

const TEXT = [
  "♟️ *شطرنج — CHESS ULTRA*",
  "",
  "العب ضد البوت بكل قواعد الشطرنج:",
  "• 3 مستويات: سهل / عادي / صعب",
  "• ساعة وقت، تراجع ×3، تلميح ×2",
  "",
  "دوس على الزرار تحت وابدأ 👇",
].join("\n");

const FOOTER = "الشطرنج بيتفتح في المتصفح";

export async function execute({ sock, msg }) {
  const chatId = msg.key.remoteJid;
  const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

  const url = gameUrl();
  if (!url) {
    return reply("⚠️ لعبة الشطرنج محتاجة رابط الداشبورد العام. ضيف PUBLIC_URL في ملف .env (مثال: https://example.com) وأعد تشغيل البوت.");
  }

  const transport = getButtonsTransport();
  if (isButtonsEnabled() && transport.modeFor(chatId) === "native") {
    let card = null;
    try {
      card = getButtonsEngine().getCard();
    } catch {
      card = null;
    }
    try {
      return await transport.sendNative(
        sock,
        chatId,
        { text: TEXT, footer: FOOTER, cta: { label: "♟️ العب الآن", url }, quick: [], list: null, card },
        { quoted: msg }
      );
    } catch (err) {
      console.error("[CHESS] native card failed, sending link:", err?.message || err);
    }
  }

  return reply(`${TEXT.replace("دوس على الزرار تحت وابدأ 👇", "افتح الرابط وابدأ 👇")}\n\n${url}`);
}

export default { AstaPlugin, execute };
