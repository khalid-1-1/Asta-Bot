import { request, describeError } from "../../utils/http.js";
import { box } from "../../utils/astaText.js";

export const AstaPlugin = {
  command: ["فحص_الخدمات", "services"],
  description: "فحص الخدمات الخارجية التي تعتمد عليها الأوامر (للمطور)",
  usage: "فحص_الخدمات",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "on", // للمطور فقط
  cooldown: 20_000,
};

const has = (name) => Boolean(process.env[name]);

// كل فحص: [الاسم, دالة تنفّذ طلب خفيف]. أي خطأ = ❌ مع السبب.
const CHECKS = [
  ["توليد الصوت (Google TTS)", () => request("https://translate.google.com/translate_tts?ie=UTF-8&q=a&tl=en&client=tw-ob", { headers: { "User-Agent": "Mozilla/5.0" }, as: "buffer", timeoutMs: 10_000 })],
  ["أصوات المشاهير (anime-tts)", () => request(`${(process.env.ANIME_TTS_API || "https://engez.a7a.online/api/v1").replace(/\/+$/, "")}/tools/anime-tts?text=a&voice=${encodeURIComponent("ميسي")}`, { timeoutMs: 20_000 })],
  ["ارسم (Pollinations)", () => request("https://image.pollinations.ai/prompt/apple?width=64&height=64&nologo=true", { as: "buffer", timeoutMs: 30_000 })],
  ["ملصقات (Pinterest)", () => request("https://www.pinterest.com", { as: "text", timeoutMs: 12_000 })],
  ["ملصقات (Bing بديل)", () => request("https://www.bing.com/images/async?q=cat&first=0&count=3&mmasync=1", { as: "text", headers: { "User-Agent": "Mozilla/5.0" }, timeoutMs: 12_000 })],
  ["ميمز (telegra.ph)", () => request("https://telegra.ph/file/bdbdda3294d2f65bd5c23.jpg", { as: "buffer", timeoutMs: 12_000 })],
  ...(String(process.env.AKINATOR_REMOTE || "").toLowerCase() === "on" ? [["مارد (API الخارجي)", () => request(`${(process.env.AKINATOR_API || "https://mr-obito-api.vercel.app/api").replace(/\/+$/, "")}/akinator_start`, { method: "POST", timeoutMs: 10_000 })]] : []),
  ["ديبسيك (NoteGPT)", () => request("https://notegpt.io", { as: "text", timeoutMs: 12_000 })],
];

export default {
  AstaPlugin,

  async execute({ sock, msg }) {
    const chatId = msg.key.remoteJid;
    const results = await Promise.all(CHECKS.map(async ([name, fn]) => {
      const t0 = Date.now();
      try {
        await fn();
        return `✅ ${name} — ${Date.now() - t0}ms`;
      } catch (e) {
        return `❌ ${name} — ${describeError(e)}`;
      }
    }));

    const keys = [
      `${has("GROQ_API_KEY") ? "✅" : "⚪"} GROQ_API_KEY (التفريغ)`,
      `${has("OPENAI_API_KEY") ? "✅" : "⚪"} OPENAI_API_KEY (تفريغ بديل)`,
      `${has("DEEPSEEK_API_KEY") ? "✅" : "⚪"} DEEPSEEK_API_KEY (ديبسيك)`,
      `${has("POLLINATIONS_API_KEY") ? "✅" : "⚪"} POLLINATIONS_API_KEY (ارسم - اختياري)`,
    ];

    await sock.sendMessage(chatId, {
      text: box("🩺 فحص الخدمات", [
        ...results,
        "",
        "🔑 المفاتيح في .env:",
        ...keys,
        "",
        "ملاحظة: ❌ في «مارد» لا يمنع اللعب — بيتحوّل تلقائيًا للعبة الأوفلاين.",
        `_ffmpeg: ${process.env.FFMPEG_PATH || "من PATH"}_`,
      ]),
    }, { quoted: msg });
  },
};
