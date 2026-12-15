import fs from "node:fs/promises";
import path from "node:path";
import { openView, view, paged, pager } from "../../core/buttons/view.js";
import { fetchAudio } from "../../core/audioFetch.js";

const API = "https://www.mp3quran.net/api/v3/reciters?language=ar";
const ROOT = path.resolve(process.cwd(), "المكتبة_الصوتية");
const AUDIO = { ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".opus": "audio/ogg" };
const MAX_SIZE = 60 * 1024 * 1024;
const CACHE_MS = 12 * 60 * 60 * 1000;
const SURAHS = "الفاتحة,البقرة,آل عمران,النساء,المائدة,الأنعام,الأعراف,الأنفال,التوبة,يونس,هود,يوسف,الرعد,إبراهيم,الحجر,النحل,الإسراء,الكهف,مريم,طه,الأنبياء,الحج,المؤمنون,النور,الفرقان,الشعراء,النمل,القصص,العنكبوت,الروم,لقمان,السجدة,الأحزاب,سبأ,فاطر,يس,الصافات,ص,الزمر,غافر,فصلت,الشورى,الزخرف,الدخان,الجاثية,الأحقاف,محمد,الفتح,الحجرات,ق,الذاريات,الطور,النجم,القمر,الرحمن,الواقعة,الحديد,المجادلة,الحشر,الممتحنة,الصف,الجمعة,المنافقون,التغابن,الطلاق,التحريم,الملك,القلم,الحاقة,المعارج,نوح,الجن,المزمل,المدثر,القيامة,الإنسان,المرسلات,النبأ,النازعات,عبس,التكوير,الانفطار,المطففين,الانشقاق,البروج,الطارق,الأعلى,الغاشية,الفجر,البلد,الشمس,الليل,الضحى,الشرح,التين,العلق,القدر,البينة,الزلزلة,العاديات,القارعة,التكاثر,العصر,الهمزة,الفيل,قريش,الماعون,الكوثر,الكافرون,النصر,المسد,الإخلاص,الفلق,الناس".split(",");

let cache = { at: 0, list: [] };

async function reciters() {
  if (cache.list.length && Date.now() - cache.at < CACHE_MS) return cache.list;
  const res = await fetch(API, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const list = (data.reciters || []).filter((r) => r?.name && r.moshaf?.length);
  if (!list.length) throw new Error("empty");
  cache = { at: Date.now(), list };
  return list;
}

const norm = (s) => String(s || "").replace(/[إأآ]/g, "ا").replace(/ة/g, "ه").trim();

export const surahUrl = (server, n) => `${server.replace(/\/?$/, "/")}${String(n).padStart(3, "0")}.mp3`;

const surahScreen = (name, moshaf, page = 0) => async () => {
  const numbers = String(moshaf.surah_list || "").split(",").map(Number).filter((n) => n >= 1 && n <= 114);
  const p = paged(numbers, page);
  return {
    title: `🎧 ${name}`,
    body: `القارئ: ${name}\nالرواية: ${moshaf.name}\nالصفحة ${p.current + 1} من ${p.total}\nاختر السورة:`,
    items: p.rows.map((n) => ({
      label: `سورة ${SURAHS[n - 1]}`,
      action: {
        t: "run",
        fn: async ({ sock, msg, session }) => {
          try {
            const audio = await fetchAudio(surahUrl(moshaf.server, n));
            await sock.sendMessage(session.chatId, { audio, mimetype: "audio/mpeg", fileName: `${SURAHS[n - 1]} - ${name} - ${moshaf.name}.mp3` }, { quoted: msg });
          } catch (err) {
            console.error("[Quran]", err?.message || err);
            await sock.sendMessage(session.chatId, { text: `❌ ${/[\u0600-\u06FF]/.test(err?.message) ? err.message : "تعذر إرسال التلاوة، جرّب بعد شوية."}` }, { quoted: msg });
          }
        },
      },
    })),
    pager: pager(p.current, p.total, (i) => surahScreen(name, moshaf, i)),
    nav: { back: true, close: true },
  };
};

const moshafScreen = (reciter) => async (ctx) => {
  if (reciter.moshaf.length === 1) return surahScreen(reciter.name, reciter.moshaf[0])(ctx);
  return {
    title: `🎙 ${reciter.name}`,
    body: "اختر الرواية:",
    items: reciter.moshaf.map((m) => ({ label: m.name, description: `${m.name} • ${m.surah_total} سورة`, action: view(surahScreen(reciter.name, m)) })),
    nav: { back: true, close: true },
  };
};

const reciterScreen = (list, page = 0) => async () => {
  const p = paged(list, page);
  return {
    title: "🕌 القراء",
    body: `العدد: ${list.length} | الصفحة ${p.current + 1} من ${p.total}\nللبحث: مكتبة بحث اسم القارئ`,
    items: p.rows.map((r) => ({ label: r.name, description: r.name, action: view(moshafScreen(r)) })),
    pager: pager(p.current, p.total, (i) => reciterScreen(list, i)),
    nav: { back: true, close: true },
  };
};

async function localEntries(folder = "") {
  try {
    const entries = await fs.readdir(path.join(ROOT, folder), { withFileTypes: true });
    return entries
      .filter((e) => !e.name.startsWith(".") && (folder ? e.isFile() && AUDIO[path.extname(e.name).toLowerCase()] : e.isDirectory()))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, "ar", { numeric: true }));
  } catch {
    return [];
  }
}

const localScreen = (folder = "", page = 0) => async () => {
  const names = await localEntries(folder);
  const p = paged(names, page);
  return {
    title: folder ? `📁 ${folder}` : "📁 تلاوات مضافة",
    body: names.length ? `الصفحة ${p.current + 1} من ${p.total}` : "لسه مفيش تلاوات مضافة.",
    items: p.rows.map((name) => ({
      label: folder ? name.replace(/\.[^.]+$/, "") : name,
      action: folder
        ? {
            t: "run",
            fn: async ({ sock, msg, session }) => {
              const file = path.join(ROOT, folder, name);
              await sock.sendMessage(session.chatId, { audio: await fs.readFile(file), mimetype: AUDIO[path.extname(name).toLowerCase()], fileName: name }, { quoted: msg });
            },
          }
        : view(localScreen(name)),
    })),
    pager: pager(p.current, p.total, (i) => localScreen(folder, i)),
    nav: { back: true, close: true },
  };
};

const home = async () => ({
  title: "🎧 المكتبة الصوتية",
  body: "تلاوات القرآن الكريم بأصوات القراء.",
  items: [
    { label: "🕌 كل القراء", action: { t: "run", fn: async ({ sock, msg, session, engine }) => {
      const list = await reciters();
      session.stack.push(session.current);
      session.current = { id: "__view", params: { build: reciterScreen(list) } };
      await engine.render(sock, session, { quoted: msg });
    } } },
    { label: "📁 تلاوات مضافة", action: view(localScreen()) },
  ],
  nav: { close: true },
});

const safePart = (s) => {
  const name = String(s || "").trim();
  return name && !/[\\/<>:"|?*\x00-\x1f]|^\./.test(name) && name.length <= 80 ? name : null;
};

async function addAudio(msg, reciter, title) {
  const audio = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage?.audioMessage;
  if (!audio) throw new Error("رد على ملف الصوت بالأمر.");
  const mime = audio.mimetype || "";
  const ext = mime.includes("ogg") ? ".ogg" : mime.includes("mp4") ? ".m4a" : ".mp3";
  const { downloadContentFromMessage } = await import("@whiskeysockets/baileys");
  const chunks = [];
  let size = 0;
  for await (const chunk of await downloadContentFromMessage(audio, "audio")) {
    size += chunk.length;
    if (size > MAX_SIZE) throw new Error("حجم الملف أكبر من 60 ميجا.");
    chunks.push(chunk);
  }
  await fs.mkdir(path.join(ROOT, reciter), { recursive: true });
  await fs.writeFile(path.join(ROOT, reciter, title + ext), Buffer.concat(chunks), { flag: "wx" });
}

export const AstaPlugin = {
  command: ["مكتبة", "قران"],
  description: "المكتبة الصوتية للقرآن الكريم والقراء",
  usage: "مكتبة",
  category: "المكتبة الصوتية",
  group: false,
  prv: false,
  elite: "off",
  lock: "off",
  dev: "off",
  asta: "on",
};

export async function execute({ sock, msg, args }) {
  const chat = msg.key.remoteJid;
  const reply = (text) => sock.sendMessage(chat, { text }, { quoted: msg });
  const [action, ...rest] = args || [];
  try {
    if (action === "اضف" || action === "أضف" || action === "حذف") {
      const { default: permissions } = await import("../../handlers/permissions.js");
      if ((await permissions.getSenderLevel({ sock, msg })) < permissions.LEVELS.DEVELOPER) return reply("⛔ الإضافة والحذف للمطور فقط.");
      const [reciter, title] = rest.join(" ").split("|").map(safePart);
      if (!reciter || !title) return reply("الاستخدام: {prefix}مكتبة اضف اسم القارئ | اسم السورة");
      if (action === "حذف") {
        const file = (await localEntries(reciter)).find((f) => f.replace(/\.[^.]+$/, "") === title);
        if (!file) return reply("❌ التلاوة مش موجودة.");
        await fs.unlink(path.join(ROOT, reciter, file));
        return reply("✅ تم الحذف.");
      }
      await addAudio(msg, reciter, title);
      return reply("✅ تمت إضافة التلاوة.");
    }
    if (action === "بحث") {
      const needle = norm(rest.join(" "));
      if (!needle) return reply("اكتب اسم القارئ بعد كلمة بحث.");
      const found = (await reciters()).filter((r) => norm(r.name).includes(needle));
      if (!found.length) return reply("🔎 مفيش قارئ بالاسم ده.");
      if (await openView({ sock, msg, build: reciterScreen(found) })) return;
      return reply(found.slice(0, 30).map((r) => r.name).join("\n"));
    }
    if (!(await openView({ sock, msg, build: home }))) return reply("الأزرار متعطلة (ASTA_BUTTONS=off).");
  } catch (err) {
    console.error("[Quran]", err?.message || err);
    return reply(`❌ ${/[\u0600-\u06FF]/.test(err?.message) ? err.message : "تعذر الوصول للمكتبة دلوقتي، جرّب بعد شوية."}`);
  }
}

export default { AstaPlugin, execute };
