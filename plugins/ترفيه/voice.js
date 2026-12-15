import { synthesize, VOICES } from "../../utils/tts.js";
import { box, argsText, quotedText, normAr } from "../../utils/astaText.js";

export const AstaPlugin = {
  command: ["انطق", "صوت", "توليد_الصوت", "صوت-أنمي", "anime-tts"],
  description: "توليد اصوات ",
  usage: "انطق [اسم الصوت] <النص>",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  cooldown: 3000,
};

const MAX_DEFAULT_CHARS = 200;
const MAX_VOICE_CHARS = 300;

const VOICE_LOOKUP = new Map(VOICES.map((v) => [normAr(v), v]));
const LIST_WORDS = new Set(["قائمة", "الاصوات", "اصوات", "مساعدة", "help", "list"]);

const react = (sock, msg, emoji) =>
  sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } }).catch(() => {});

function helpText() {
  return box("🎙️ توليد الصوت", [
    "📌 *الاستخدام:*",
    "• {prefix}انطق <النص> ← صوت البوت الافتراضي",
    "• {prefix}انطق <اسم الصوت> <النص> ← صوت مشهور/أنمي",
    "• أو رد على رسالة نصية واكتب: {prefix}توليد_الصوت [اسم الصوت]",
    "",
    "🗣️ *الأصوات المتاحة:*",
    VOICES.map((v) => `• ${v}`).join("\n"),
    "",
    "📋 *أمثلة:*",
    "• {prefix}انطق مرحبا بالجميع",
    "• {prefix}انطق غوكو السلام عليكم",
    "",
    "_الاختصارات: صوت | توليد_الصوت | صوت-أنمي_",
  ]);
}


export default {
  AstaPlugin,

  async execute({ sock, msg, args }) {
    const chatId = msg.key.remoteJid;
    const words = [...(args || [])];

    if (words.length && LIST_WORDS.has(normAr(words[0]))) {
      return sock.sendMessage(chatId, { text: helpText() }, { quoted: msg });
    }

    let voice = null;
    if (words.length) {
      const found = VOICE_LOOKUP.get(normAr(words[0]));
      if (found) {
        voice = found;
        words.shift();
      }
    }

    const text = argsText(words) || quotedText(msg);
    if (!text) {
      return sock.sendMessage(chatId, { text: helpText() }, { quoted: msg });
    }

    const limit = voice ? MAX_VOICE_CHARS : MAX_DEFAULT_CHARS;
    if (text.length > limit) {
      return sock.sendMessage(chatId, {
        text: `❌ النص طويل (${text.length} حرف). الحد الأقصى ${limit} حرف${voice ? "" : " للصوت الافتراضي"}.`,
      }, { quoted: msg });
    }

    await react(sock, msg, "⏳");

    try {
      const result = await synthesize({ text, voice });
      await sock.sendMessage(chatId, {
        audio: result.buffer,
        mimetype: result.mimetype,
        ptt: result.ptt,
      }, { quoted: msg });
      await react(sock, msg, "✅");
    } catch (err) {
      console.error("[voice]", err?.message || err);
      await react(sock, msg, "❌");
      await sock.sendMessage(chatId, { text: `❌ تعذّر توليد الصوت: ${err?.message || "خطأ غير معروف"}` }, { quoted: msg });
    }
  },
};
