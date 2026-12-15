import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { box } from "../../utils/astaText.js";
import { request, describeError } from "../../utils/http.js";

export const AstaPlugin = {
  command: ["تفريغ"],
  description: "تفريغ رسالة صوتية إلى نص (رد على الرسالة الصوتية)",
  usage: "تفريغ (بالرد على رسالة صوتية)",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  cooldown: 5000,
};

// الخدمة المجانية القديمة (2b.hidenfree.com) اتقفلت - الدومين بقى بيحوّل لموقع استضافة.
// دلوقتي التفريغ بيشتغل مباشرة مع Whisper عن طريق مفتاح API في ملف .env :
//   GROQ_API_KEY=...     (مجاني من console.groq.com - الأنسب)
//   أو OPENAI_API_KEY=...
// مفيش أي رفع لطرف تالت: الصوت بيتبعت مباشرة لمزوّد التفريغ بس.
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

function providers() {
  const list = [];
  if (process.env.GROQ_API_KEY) {
    list.push({
      name: "Groq Whisper",
      url: (process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "") + "/audio/transcriptions",
      key: process.env.GROQ_API_KEY,
      model: process.env.GROQ_STT_MODEL || "whisper-large-v3-turbo",
    });
  }
  if (process.env.OPENAI_API_KEY) {
    list.push({
      name: "OpenAI Whisper",
      url: (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "") + "/audio/transcriptions",
      key: process.env.OPENAI_API_KEY,
      model: process.env.OPENAI_STT_MODEL || "whisper-1",
    });
  }
  return list;
}

function extFromMime(mime = "") {
  const m = String(mime).toLowerCase();
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return "m4a";
  if (m.includes("wav")) return "wav";
  if (m.includes("webm")) return "webm";
  return "ogg"; // رسائل واتساب الصوتية = ogg/opus
}

async function downloadQuotedAudio(audioMessage) {
  const stream = await downloadContentFromMessage(audioMessage, "audio");
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_AUDIO_BYTES) throw new Error("الرسالة الصوتية كبيرة جدًا (الحد 24MB)");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function transcribeWith(provider, buffer, mime) {
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: mime || "audio/ogg" }), `audio.${extFromMime(mime)}`);
  form.append("model", provider.model);
  form.append("response_format", "verbose_json");
  form.append("temperature", "0");
  if (process.env.TRANSCRIBE_LANGUAGE) form.append("language", process.env.TRANSCRIBE_LANGUAGE); // مثال: ar
  const { data } = await request(provider.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${provider.key}` },
    body: form,
    timeoutMs: 120_000,
  });
  const text = String(data?.text || "").trim();
  if (!text) throw new Error("مفيش كلام واضح في الصوت");
  return { text, language: data?.language, duration: data?.duration };
}

export default {
  AstaPlugin,

  async execute({ sock, msg }) {
    const chatId = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {});

    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const audioMessage = quoted?.audioMessage;
    if (!audioMessage) {
      return reply(box("🎤 تفريغ صوتي", ["📌 رد على رسالة صوتية واكتب: {prefix}تفريغ"]));
    }

    const list = providers();
    if (!list.length) {
      return reply(box("⚙️ التفريغ محتاج إعداد", [
        "خدمة التفريغ المجانية القديمة اتقفلت.",
        "أضف مفتاح في ملف .env ثم أعد تشغيل البوت:",
        "",
        "GROQ_API_KEY=مفتاحك   (مجاني من console.groq.com)",
        "أو: OPENAI_API_KEY=مفتاحك",
      ]));
    }

    await react("🎤");
    try {
      const buffer = await downloadQuotedAudio(audioMessage);
      const errors = [];
      for (const p of list) {
        try {
          const r = await transcribeWith(p, buffer, audioMessage.mimetype);
          const lines = [r.text, ""];
          if (r.language) lines.push(`🌍 اللغة: ${r.language}`);
          if (r.duration) lines.push(`⏱️ المدة: ${Math.round(r.duration)} ثانية`);
          await reply(box("📝 التفريغ الصوتي", lines));
          await react("✅");
          return;
        } catch (e) {
          console.error(`[Transcribe] ${p.name}:`, e?.message || e);
          errors.push(`${p.name}: ${describeError(e)}`);
        }
      }
      throw new Error(errors.join("\n"));
    } catch (e) {
      await react("❌");
      await reply(`❌ تعذّر التفريغ\n${e?.message || "حدث خطأ غير معروف"}`);
    }
  },
};
