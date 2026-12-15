import axios from "axios";
import { box, ASTA, normAr } from "../../utils/astaText.js";
import { request, describeError } from "../../utils/http.js";

export const AstaPlugin = {
  command: ["ارسم"],
  description: "توليد صورة بالذكاء الاصطناعي من وصف مكتوب بأستايلات مختلفة",
  usage: "ارسم [الأستايل] <الوصف>",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  cooldown: 15_000,
};

const STYLES = {
  "انيمي": { suffix: "anime style, studio ghibli, detailed anime art", emoji: "🌸" },
  "كرتون": { suffix: "cartoon style, pixar, vibrant colors", emoji: "🎨" },
  "زيتي": { suffix: "oil painting, classical art, rich textures", emoji: "🖼️" },
  "رسم_رصاص": { suffix: "pencil sketch, black and white, detailed drawing", emoji: "✏️" },
  "ماء": { suffix: "watercolor painting, soft colors, artistic", emoji: "💧" },
  "ثلاثي": { suffix: "3D render, hyperrealistic, cinema 4D, octane render", emoji: "🎭" },
  "فانتازيا": { suffix: "fantasy art, magical, epic, concept art", emoji: "🔮" },
  "سايبر": { suffix: "cyberpunk, neon lights, futuristic, dark atmosphere", emoji: "🌆" },
  "قديم": { suffix: "vintage, retro, old photo style, sepia", emoji: "📷" },
  "ابيض_اسود": { suffix: "black and white, monochrome, artistic photography", emoji: "⬛" },
};
const STYLE_NAMES = Object.keys(STYLES);
const STYLE_BY_NORM = new Map(STYLE_NAMES.map((n) => [normAr(n), n]));

const SESSION_TTL_MS = 5 * 60 * 1000;
const MAX_PROMPT_CHARS = 300;
const pending = new Map(); // sender -> { prompt, time }

function pruneSessions() {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.time > SESSION_TTL_MS) pending.delete(k);
}

function styleFrom(word) {
  const w = normAr(word || "");
  if (STYLE_BY_NORM.has(w)) return { name: STYLE_BY_NORM.get(w), byNumber: false };
  const n = Number.parseInt(w, 10);
  if (String(n) === w && n >= 1 && n <= STYLE_NAMES.length) return { name: STYLE_NAMES[n - 1], byNumber: true };
  return null;
}

const usageText = () => box("🎨 ارسم", [
  "اكتب وصف الصورة اللي عايز ترسمها:",
  "• {prefix}ارسم قطة لطيفة في حديقة",
  "• {prefix}ارسم انيمي قطة لطيفة (أستايل مباشر)",
  "",
  "بعد الوصف هتظهرلك الأستايلات وتختار برقمها.",
]);

const stylesText = (prompt) => box("🖌️ اختر الأستايل", [
  `📝 وصفك: ${prompt.slice(0, 40)}${prompt.length > 40 ? "..." : ""}`,
  "",
  ...STYLE_NAMES.map((n, i) => `${i + 1}- ${STYLES[n].emoji} ${n}`),
  "",
  "_اكتب: {prefix}ارسم <رقم الأستايل> — مثال: {prefix}ارسم 1_",
]);

async function toEnglish(text) {
  try {
    const r = await axios.get(
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(text)}`,
      { timeout: 8000 },
    );
    return r.data?.[0]?.map((x) => x?.[0]).filter(Boolean).join("") || text;
  } catch {
    return text; // لو الترجمة فشلت كمّل بالنص الأصلي
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// مصادر الصور بالترتيب: (1) Pollinations الرسمي لو فيه POLLINATIONS_API_KEY  (2) النسخة المجانية بدون مفتاح.
// النسخة المجانية محدودة (طلب كل ~15 ثانية) فبنعيد المحاولة مرة عند 429.
function imageSources(prompt) {
  const enc = encodeURIComponent(prompt);
  const seed = Math.floor(Math.random() * 1e6);
  const list = [];
  if (process.env.POLLINATIONS_API_KEY) {
    list.push({
      name: "Pollinations (API)",
      url: `https://gen.pollinations.ai/image/${enc}?model=flux&width=1024&height=1024&seed=${seed}`,
      headers: { Authorization: `Bearer ${process.env.POLLINATIONS_API_KEY}` },
    });
  }
  list.push({
    name: "Pollinations (free)",
    url: `https://image.pollinations.ai/prompt/${enc}?width=768&height=768&nologo=true&model=flux&seed=${seed}`,
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  return list;
}

async function fetchImage(src) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { res, data } = await request(src.url, { headers: src.headers, timeoutMs: 100_000, as: "buffer" });
      const type = String(res.headers.get("content-type") || "");
      if (!type.startsWith("image/")) throw new Error(`الرد مش صورة (${type || "بدون نوع"})`);
      if (data.length < 5000) throw new Error("الصورة الراجعة صغيرة جدًا");
      return data;
    } catch (e) {
      if (attempt === 1 && e?.status === 429) { await sleep(16_000); continue; } // حد الطلبات - استنى وجرّب تاني
      throw e;
    }
  }
}

async function generate(sock, msg, styleName, prompt) {
  const chatId = msg.key.remoteJid;
  const style = STYLES[styleName];
  await sock.sendMessage(chatId, { react: { text: "🎨", key: msg.key } }).catch(() => {});
  await sock.sendMessage(chatId, {
    text: box("🎨 جاري الرسم...", [
      `🖌️ الأستايل: ${styleName}`,
      `📝 الوصف: ${prompt.slice(0, 50)}${prompt.length > 50 ? "..." : ""}`,
      "⏳ انتظر قليلًا...",
    ]),
  }, { quoted: msg });

  try {
    const english = await toEnglish(prompt);
    const full = `${english}, ${style.suffix}, high quality, highly detailed`;
    let image = null;
    const errors = [];
    for (const src of imageSources(full)) {
      try {
        image = await fetchImage(src);
        break;
      } catch (e) {
        console.error(`[art] ${src.name}:`, e?.message || e);
        errors.push(`${src.name}: ${describeError(e)}`);
      }
    }
    if (!image) throw new Error(errors.join("\n") || "فشل الرسم — جرب وصف مختلف");

    await sock.sendMessage(chatId, {
      image,
      caption: box(`${style.emoji} تم الرسم!`, [
        `📝 الوصف: ${prompt.slice(0, 60)}${prompt.length > 60 ? "..." : ""}`,
        `🖌️ الأستايل: ${styleName}`,
        `📁 الحجم: ${(image.length / 1024).toFixed(2)} KB`,
      ]),
    }, { quoted: msg });
    await sock.sendMessage(chatId, { react: { text: "✅", key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error("[art]", err?.message || err);
    await sock.sendMessage(chatId, { react: { text: "❌", key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatId, {
      text: box("❌ فشل الرسم", [`⚠️ ${err?.message || "حدث خطأ غير متوقع"}`, "💡 تأكد من POLLINATIONS_API_KEY في .env ثم أعد تشغيل البوت"]),
    }, { quoted: msg });
  }
}

export default {
  AstaPlugin,

  async execute({ sock, msg, args, sender }) {
    const chatId = msg.key.remoteJid;
    const who = sender?.pn || sender?.lid || msg.key.participant || chatId;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });
    const words = args || [];
    pruneSessions();

    if (!words.length) return reply(usageText());

    const first = styleFrom(words[0]);
    const rest = words.slice(1).join(" ").trim();

    // اختيار أستايل لوصف محفوظ (ارسم 3)
    if (first && !rest) {
      const s = pending.get(who);
      if (!s) return reply(`⚠️ اكتب الوصف أولًا.\n\n${usageText()}`);
      pending.delete(who);
      return generate(sock, msg, first.name, s.prompt);
    }

    // أستايل مباشر بالاسم + وصف (ارسم انيمي قطة) - الرقم لا يُعتبر أستايل هنا عشان "ارسم 3 قطط"
    if (first && !first.byNumber && rest) {
      if (rest.length > MAX_PROMPT_CHARS) return reply(`❌ الوصف طويل (الحد ${MAX_PROMPT_CHARS} حرف).`);
      return generate(sock, msg, first.name, rest);
    }

    // وصف جديد -> اعرض الأستايلات
    const prompt = words.join(" ").trim();
    if (prompt.length > MAX_PROMPT_CHARS) return reply(`❌ الوصف طويل (الحد ${MAX_PROMPT_CHARS} حرف).`);
    pending.set(who, { prompt, time: Date.now() });
    return reply(stylesText(prompt));
  },
};
