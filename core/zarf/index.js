/**
 * core/zarf/index.js
 * -----------------------------------------------------------------------
 * كل اللي أوامر plugins/الزرف بتشترك فيه، في مكان واحد:
 *
 *   1. الإعدادات   - مصدر واحد (zarfConfig.json جوّه مجلد الحساب) بدل ما كل
 *                    ملف يبني نسخته من zarfConfig، وكل تعديل بيتحفظ على الديسك.
 *   2. الميديا     - حفظ صورة / فويس / صوت / فيديو جاي من رسالة، وقراءتها تاني.
 *   3. كارت المطور - نفس كارت أمر «المطور» (نص + منشن + زراير)، وبيتنزل نص
 *                    عادي لو الشات مش بيدعم الزراير.
 *   4. البروفايل   - تغيير صورة/اسم/بايو/حالة حساب البوت، مع حاجز وقت بين كل
 *                    تغيير والتاني (ده أخطر حاجة على الرقم).
 *
 * مفيش أي مكتبة خارجية بتتحمّل على مستوى الملف: البايلس و sharp بيتحملوا
 * عند الحاجة بس (await import) عشان الملف يفضل قابل للاختبار لوحده.
 */
import fs from "node:fs";
import path from "node:path";
import { getAccountDataDir } from "../account/paths.js";
import { readJsonSafe, writeJsonAtomic } from "../account/safeJson.js";
import { buildCard as buildCardInfo, loadChannel } from "../buttons/card.js";
import { createTransport } from "../buttons/transport.js";
import { getPrefix } from "../prefix.js";

export const DEFAULT_SITE = "https://khalid-hisham.vercel.app/";
export const DEFAULT_DASHBOARD = "https://astabot.indevs.in/";

/** الملفات اللي الميديا بتتحفظ فيها جوه مجلد الحساب (data/zarf). */
const MEDIA_FILES = Object.freeze({
  image: "image.jpeg",
  voice: "voice.ogg",
  audio: "audio.mp3",
  video: "video.mp4",
});

export const MEDIA_KINDS = Object.freeze(Object.keys(MEDIA_FILES));

export const MEDIA_LABELS = Object.freeze({
  image: "صورة",
  voice: "فويس",
  audio: "صوت",
  video: "فيديو",
});

/** الكلمات اللي بيستخدمها صاحب البوت وهو بيكتب نوع الميديا. */
export const MEDIA_WORDS = Object.freeze({
  "صورة": "image",
  "صوره": "image",
  "image": "image",
  "فويس": "voice",
  "voice": "voice",
  "صوت": "audio",
  "audio": "audio",
  "فيديو": "video",
  "video": "video",
});

export function mediaKind(word) {
  return MEDIA_WORDS[String(word ?? "").trim().toLowerCase()] || null;
}

// ---------------------------------------------------------------------------
// 1) الإعدادات
// ---------------------------------------------------------------------------

const CARD_TEXT = `━━━━━━━━━━━━━━━━━

📌 𝕎𝕖𝕝𝕔𝕠𝕞𝕖 𝕥𝕠 『 𝐊𝐇𝐀𝐋𝐈𝐃 』 𝔹𝕠𝕥 🩸

╔═══════════════════╗
║  🩸 𝔻𝕖𝕧𝕖𝕝𝕠𝕡𝕖𝕣 ℂ𝕒𝕣𝕕 🩸
╠═══════════════════╣
║ 🧾 ℕ𝕒𝕞𝕖 : 𝐊𝐇𝐀𝐋𝐈𝐃 👑 🩸
║ 🎭 𝔸𝕝𝕚𝕒𝕤  :『 𝐊𝐔𝐑𝐀𝐌𝐀 』🕷
║ 🎂 𝔸𝕘𝕖   : 𝐓𝐖𝐎 𝐍𝐔𝐌𝐁𝐄𝐑𝐒
║ 🗣️ ℚ𝕦𝕠𝕥𝕖 : 𝐍𝐎 𝐋𝐈𝐌𝐈𝐓𝐒 🕶
║ 💻 ℍ𝕠𝕓𝕓𝕪 : 𝐏𝐑𝐎𝐆𝐑𝐀𝐌𝐌𝐈𝐍𝐆 👨‍💻
║ 🏙️ 𝔸𝕕𝕕𝕣𝕖𝕤𝕤 : 𝐄𝐆𝐘𝐏𝐓 🇪🇬
╠═══════════════════╣
║https://astabot.indevs.in/
║
║https://khalid-hisham.vercel.app
║
║ ⚠️ 𝑇ℎ𝑖𝑠 𝑛𝑢𝑚𝑏𝑒𝑟 𝑖𝑠𝑛'𝑡 𝑎 𝑏𝑜𝑡.
║ 𝐷𝑜𝑛'𝑡 𝑠𝑒𝑛𝑑 𝑐𝑜𝑚𝑚𝑎𝑛𝑑𝑠 𝑜𝑟 𝑦𝑜𝑢
║ 𝑤𝑖𝑙𝑙 𝑏𝑒 𝑏𝑙𝑜𝑐𝑘𝑒𝑑.
╚═══════════════════╝

━━━━━━━━━━━━━━━━━`;

export function defaultZarfConfig() {
  return {
    card: { status: "on" },
    reaction: { status: "on", emoji: "🩸" },
    group: {
      status: "on",
      descStatus: "on",
      newSubject: "𝑲𝒉𝒂𝒍𝒊𝒅 | 𝑲𝒖𝒓𝒂𝒎𝒂",
      newDescription: "𝑲𝒉𝒂𝒍𝒊𝒅 𝑶𝒘𝒏𝒔 𝒀𝒐𝒖𝒓 𝑨𝒓𝒆𝒂..🩸\n\n",
    },
    mention: { status: "on", text: "𝑲𝒉𝒂𝒍𝒊𝒅 | 𝑲𝒖𝒓𝒂𝒎𝒂" },
    finalMessage: { status: "on", text: CARD_TEXT },
    contact: { status: "off", name: "𝑲𝒉𝒂𝒍𝒊𝒅 𝑮𝒂𝒃𝒂𝒍𝒍𝒂𝒉", number: "201000000000" },
    media: { status: "off" },
    audio: { status: "off" },
    video: { status: "off" },
    // حاجز تغيير البروفايل: ده اللي بيحمي الرقم من التقييد
    profile: { minMinutesBetween: 10, maxPerDay: 5 },
  };
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** دمج عميق: أي مفتاح جديد في الافتراضي بيظهر، وأي قيمة محفوظة بتفضل. */
export function mergeZarfConfig(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    out[key] = isPlainObject(value) && isPlainObject(base?.[key]) ? mergeZarfConfig(base[key], value) : value;
  }
  return out;
}

export function zarfDataDir() {
  return getAccountDataDir(path.join(process.cwd(), "asta", "data"));
}

export function zarfConfigPath() {
  return path.join(zarfDataDir(), "zarfConfig.json");
}

/** الإعدادات الحالية: الافتراضي + أي تعديل محفوظ على الديسك. */
export function loadZarfConfig() {
  const saved = readJsonSafe(zarfConfigPath(), {}, { label: "zarfConfig.json" });
  return mergeZarfConfig(defaultZarfConfig(), saved);
}

export function saveZarfConfig(config) {
  writeJsonAtomic(zarfConfigPath(), config);
  return config;
}

export function updateZarfConfig(patch) {
  return saveZarfConfig(mergeZarfConfig(loadZarfConfig(), patch));
}

/** setZarfValue("group.status", "off") - تعديل مفتاح واحد وتخزينه. */
export function setZarfValue(dotted, value) {
  const config = loadZarfConfig();
  const parts = String(dotted || "").split(".").filter(Boolean);
  if (!parts.length) throw new Error("مسار إعداد غير صالح.");
  let node = config;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(node[parts[i]])) node[parts[i]] = {};
    node = node[parts[i]];
  }
  node[parts[parts.length - 1]] = value;
  return saveZarfConfig(config);
}

/** الميزات اللي تتشغّل وتتقفل من «اعدادات زرف». */
export const ZARF_FEATURES = Object.freeze({
  "تفاعل": { path: "reaction.status", label: "التفاعل" },
  "كارت": { path: "card.status", label: "كارت المطور" },
  "جروب": { path: "group.status", label: "اسم الجروب" },
  "اسم-جروب": { path: "group.status", label: "اسم الجروب" },
  "وصف": { path: "group.descStatus", label: "وصف الجروب" },
  "منشن": { path: "mention.status", label: "المنشن" },
  "رسالة": { path: "finalMessage.status", label: "رسالة النهاية" },
  "كونتاكت": { path: "contact.status", label: "جهة الاتصال" },
  "صورة-جروب": { path: "media.status", label: "صورة الجروب" },
  "فويس": { path: "audio.status", label: "الفويس والصوت" },
  "صوت": { path: "audio.status", label: "الفويس والصوت" },
  "فيديو": { path: "video.status", label: "الفيديو" },
});

/** النصوص اللي تتعدّل من «اعدادات زرف». */
export const ZARF_TEXTS = Object.freeze({
  "منشن": "mention.text",
  "رسالة": "finalMessage.text",
  "اسم-جروب": "group.newSubject",
  "وصف": "group.newDescription",
  "كونتاكت-اسم": "contact.name",
  "كونتاكت-رقم": "contact.number",
});

export function zarfFeature(word) {
  return ZARF_FEATURES[String(word ?? "").trim()] || null;
}

export function zarfTextTarget(word) {
  return ZARF_TEXTS[String(word ?? "").trim()] || null;
}

const onOff = (value) => (value === "on" ? "🟢 شغّال" : "🔴 مقفول");

export function zarfSummary(config) {
  const cfg = config || loadZarfConfig();
  const media = (kind) => (hasZarfMedia(kind) ? "📎 متسجلة" : "✖ مفيش ملف");
  return [
    "✧━── ❝ 🩸 إعدادات الزرف ❞ ──━✧",
    "",
    `*كارت المطور:* ${onOff(cfg.card.status)}`,
    `*التفاعل:* ${onOff(cfg.reaction.status)} ${cfg.reaction.emoji || ""}`,
    `*اسم الجروب:* ${onOff(cfg.group.status)} — ${cfg.group.newSubject || "-"}`,
    `*وصف الجروب:* ${onOff(cfg.group.descStatus)}`,
    `*المنشن:* ${onOff(cfg.mention.status)} — ${cfg.mention.text || "-"}`,
    `*رسالة النهاية:* ${onOff(cfg.finalMessage.status)}`,
    `*جهة الاتصال:* ${onOff(cfg.contact.status)} — ${cfg.contact.name || "-"}`,
    `*صورة الجروب:* ${onOff(cfg.media.status)} — ${media("image")}`,
    `*الفويس والصوت:* ${onOff(cfg.audio.status)} — فويس ${media("voice")} | صوت ${media("audio")}`,
    `*الفيديو:* ${onOff(cfg.video.status)} — ${media("video")}`,
    `*حماية البروفايل:* كل ${cfg.profile.minMinutesBetween} دقيقة، ${cfg.profile.maxPerDay} في اليوم`,
    "",
    "✧━── ❝ 𝑲𝒉𝒂𝒍𝒊𝒅 𝐯1 ❞ ──━✧",
  ].join("\n");
}

export function zarfHelp() {
  return [
    "*التعديل (للمطور فقط):*",
    "`{prefix}اعدادات زرف شغل <ميزة>`",
    "`{prefix}اعدادات زرف اطفى <ميزة>`",
    "`{prefix}اعدادات زرف <منشن|رسالة|اسم-جروب|وصف> <النص>`",
    "`{prefix}اعدادات زرف صورة` ← رد على صورة",
    "`{prefix}اعدادات زرف اسم <اسم البروفايل>`",
    "`{prefix}اعدادات زرف بايو <نص الحالة>`",
    "`{prefix}اعدادات زرف ابعت <صورة|فويس|صوت|فيديو>`",
    "`{prefix}اعدادات زرف انتظار <دقايق>` ← حاجز تغيير البروفايل",
    "",
    "*الميزات:* تفاعل | كارت | جروب | وصف | منشن | رسالة | كونتاكت | صورة-جروب | فويس | فيديو",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// 2) الميديا
// ---------------------------------------------------------------------------

export function zarfMediaDir() {
  return path.join(zarfDataDir(), "zarf");
}

/** مكان الحفظ (بيتكتب فيه دايمًا). */
export function zarfMediaPath(kind) {
  const file = MEDIA_FILES[kind];
  return file ? path.join(zarfMediaDir(), file) : null;
}

/** الملف الموجود فعلًا: الجديد الأول وبعده المسارات القديمة اللي كانت في الكود. */
export function resolveZarfMediaPath(kind) {
  const candidates = {
    image: ["zarf/image.jpeg", "image.jpeg", "zarf/image.jpg"],
    voice: ["zarf/voice.ogg"],
    audio: ["zarf/audio.mp3", "AUDIO.mp3"],
    video: ["zarf/video.mp4", "zarf.mp4"],
  }[kind] || [];
  for (const rel of candidates) {
    const file = path.join(zarfDataDir(), rel);
    if (fs.existsSync(file)) return file;
  }
  if (kind === "image") {
    const shared = path.join(process.cwd(), "asta", "image.jpeg");
    if (fs.existsSync(shared)) return shared;
  }
  return null;
}

export function hasZarfMedia(kind) {
  return Boolean(resolveZarfMediaPath(kind));
}

export function readZarfMedia(kind) {
  const file = resolveZarfMediaPath(kind);
  if (!file) return null;
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

export function saveZarfMedia(kind, buffer) {
  const file = zarfMediaPath(kind);
  if (!file) throw new Error("نوع ميديا غير معروف.");
  if (!buffer || !buffer.length) throw new Error("الملف فاضي.");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buffer);
  return file;
}

/** جسم رسالة واتساب المناسب للميديا المحفوظة. */
export function zarfMediaMessage(kind, buffer, caption = "") {
  if (!buffer) return null;
  if (kind === "image") return { image: buffer, mimetype: "image/jpeg", ...(caption ? { caption } : {}) };
  if (kind === "voice") return { audio: buffer, mimetype: "audio/ogg; codecs=opus", ptt: true };
  if (kind === "audio") return { audio: buffer, mimetype: "audio/mpeg", ptt: false };
  if (kind === "video") return { video: buffer, mimetype: "video/mp4" };
  return null;
}

// ---------------------------------------------------------------------------
// 3) كارت المطور
// ---------------------------------------------------------------------------

function readDevelopers() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), "dashboard", "data", "developers.json"), "utf8"));
    return (Array.isArray(raw?.developers) ? raw.developers : []).filter((d) => d && (d.name || d.alias));
  } catch {
    return [];
  }
}

function siteFrom(devs) {
  for (const d of devs) {
    const hit = (d.links || []).find((l) => /portfolio|website|site|موقع/i.test(String(l?.label || "")) && /^https?:\/\//i.test(String(l?.url || "")));
    if (hit) return hit.url;
  }
  return DEFAULT_SITE;
}

export function zarfDashboardUrl() {
  const raw = String(process.env.PUBLIC_URL || "").trim();
  if (!raw) return DEFAULT_DASHBOARD;
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

/** رقم البوت نفسه (اللي بيتحط في لينك الإعدادات). */
export function ownJid(sock) {
  const digits = String(sock?.user?.id || "").split("@")[0].split(":")[0].replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : "";
}

export function buildZarfCard({ config, botNumber } = {}) {
  const cfg = config || defaultZarfConfig();
  const devs = readDevelopers();
  const channel = loadChannel();

  const people = [];
  const mentions = [];
  for (const d of devs) {
    const digits = String(d.whatsapp || "").replace(/\D/g, "");
    const head = [`• *${d.name || d.alias}*`, d.alias && d.name ? `• ${d.alias}` : ""].filter(Boolean).join(" ");
    people.push(digits ? `${head}\n  @${digits}` : head);
    if (digits) mentions.push(`${digits}@s.whatsapp.net`);
  }

  const configured = String(cfg?.finalMessage?.text || "").trim();
  const body = cfg?.finalMessage?.status === "on" && configured
    ? configured
    : [
      "📌 𝕎𝕖𝕝𝕔𝕠𝕞𝕖 𝕥𝕠 『 𝐊𝐇𝐀𝐋𝐈𝐃 』 𝔹𝕠𝕥 🩸",
      ...(people.length ? ["👥 *مطورين البوت*\n" + people.join("\n\n")] : []),
      "╔═════════════════╗\n║ ⚠️ This number isn't\n║ a bot. Don't send\n║ commands or\n║ you will be blocked.\n╚═════════════════╝",
    ].join("\n\n");

  const ctas = [];
  if (botNumber) {
    const command = `${getPrefix()}اعدادات زرف`;
    ctas.push({ label: "⚙️ إعدادات زرف", url: `https://wa.me/${botNumber}?text=${encodeURIComponent(command)}` });
  }
  ctas.push({ label: "🌐 موقعي الشخصي", url: siteFrom(devs) });
  ctas.push({ label: "🖥️ لوحة التحكم", url: zarfDashboardUrl() });

  const tail = channel.url ? `\n\n📢 قناة البوت: ${channel.url}` : "";
  return { text: `${body}${tail}`, mentions, ctas: ctas.slice(0, 3) };
}

/**
 * بيبعت كارت المطور بالزراير. بيرجع true لو اتبعت (بزراير أو نص).
 * لو `card.status` مقفول بيرجع false من غير ما يبعت حاجة.
 */
export async function sendZarfCard({ sock, jid, msg, config } = {}) {
  const cfg = config || loadZarfConfig();
  if (cfg?.card?.status === "off") return false;
  const chatId = jid || msg?.key?.remoteJid;
  if (!chatId) return false;

  const botNumber = ownJid(sock).split("@")[0];
  const { text, mentions, ctas } = buildZarfCard({ config: cfg, botNumber });
  const quoted = msg ? { quoted: msg } : {};

  try {
    await createTransport().sendNative(sock, chatId, { text, footer: "Asta", ctas, mentions, card: buildCardInfo() }, quoted);
    return true;
  } catch {
    const links = ctas.map((c) => `${c.label}: ${c.url}`).join("\n");
    try {
      await sock.sendMessage(chatId, { text: `${text}\n\n${links}`, mentions }, quoted);
      return true;
    } catch (err) {
      console.error("[ZARF] card failed:", err?.message || err);
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// 4) بروفايل الواتساب (حساب البوت نفسه)
// ---------------------------------------------------------------------------

function profileStatePath() {
  return path.join(zarfDataDir(), "zarfProfile.json");
}

/**
 * هل ينفع نغيّر البروفايل دلوقتي؟
 * بيرجع { ok:true } أو { ok:false, reason, minutes|max }.
 */
export function profileGuard(config, now = Date.now()) {
  const cfg = config || loadZarfConfig();
  const minMinutes = Math.max(1, Number(cfg?.profile?.minMinutesBetween) || 10);
  const maxPerDay = Math.max(1, Number(cfg?.profile?.maxPerDay) || 5);
  const state = readJsonSafe(profileStatePath(), {}, { label: "zarfProfile.json" }) || {};
  const day = new Date(now).toISOString().slice(0, 10);
  const usedToday = state.day === day ? Number(state.count) || 0 : 0;
  const last = Number(state.last) || 0;
  const waitMs = last ? last + minMinutes * 60000 - now : 0;

  if (waitMs > 0) return { ok: false, reason: "wait", minutes: Math.ceil(waitMs / 60000) };
  if (usedToday >= maxPerDay) return { ok: false, reason: "daily", max: maxPerDay };
  return { ok: true };
}

export function noteProfileChange(now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const state = readJsonSafe(profileStatePath(), {}, { label: "zarfProfile.json" }) || {};
  const usedToday = state.day === day ? Number(state.count) || 0 : 0;
  writeJsonAtomic(profileStatePath(), { day, count: usedToday + 1, last: now });
}

export function profileGuardMessage(guard) {
  if (guard?.reason === "wait") return `⏳ استنى ${guard.minutes} دقيقة كمان قبل أي تغيير تاني في البروفايل (حماية للرقم من التقييد).`;
  if (guard?.reason === "daily") return `⛔ وصلت لحد ${guard.max} تغييرات بروفايل في اليوم. جرّب بكرة (حماية للرقم من التقييد).`;
  return "⏳ مش وقته دلوقتي.";
}

async function prepareImage(buffer) {
  try {
    const mod = await import("sharp");
    const sharp = mod.default || mod;
    return await sharp(buffer).resize(640, 640, { fit: "cover" }).jpeg({ quality: 80 }).toBuffer();
  } catch {
    return buffer;
  }
}

export async function applyProfilePicture(sock, buffer) {
  const jid = ownJid(sock);
  if (!jid) throw new Error("مش عارف رقم البوت.");
  if (!buffer || !buffer.length) throw new Error("مفيش صورة.");
  const prepared = await prepareImage(buffer);

  let firstError = null;
  if (typeof sock.updateProfilePicture === "function") {
    try {
      await sock.updateProfilePicture(jid, prepared);
      return true;
    } catch (err) {
      firstError = err;
    }
  }
  if (typeof sock.query !== "function") throw firstError || new Error("نسخة البايلس مش بتدعم تغيير الصورة.");
  await sock.query({
    tag: "iq",
    attrs: { target: jid, to: "@s.whatsapp.net", type: "set", xmlns: "w:profile:picture" },
    content: [{ tag: "picture", attrs: { type: "image" }, content: prepared }],
  });
  return true;
}

export async function applyProfileName(sock, name) {
  const value = String(name || "").trim();
  if (!value) throw new Error("اكتب الاسم.");
  if (value.length > 25) throw new Error("اسم البروفايل أقصاه 25 حرف.");
  if (typeof sock.updateProfileName !== "function") throw new Error("نسخة البايلس على السيرفر مش بتدعم تغيير الاسم.");
  await sock.updateProfileName(value);
  return true;
}

export async function applyProfileStatus(sock, text) {
  const value = String(text || "").trim();
  if (!value) throw new Error("اكتب نص الحالة.");
  if (value.length > 139) throw new Error("الحالة أقصاها 139 حرف.");
  if (typeof sock.updateProfileStatus !== "function") throw new Error("نسخة البايلس على السيرفر مش بتدعم تغيير الحالة.");
  await sock.updateProfileStatus(value);
  return true;
}

export default {
  DEFAULT_SITE,
  DEFAULT_DASHBOARD,
  MEDIA_KINDS,
  MEDIA_LABELS,
  MEDIA_WORDS,
  ZARF_FEATURES,
  ZARF_TEXTS,
  mediaKind,
  defaultZarfConfig,
  mergeZarfConfig,
  zarfDataDir,
  zarfConfigPath,
  loadZarfConfig,
  saveZarfConfig,
  updateZarfConfig,
  setZarfValue,
  zarfFeature,
  zarfTextTarget,
  zarfSummary,
  zarfHelp,
  zarfMediaDir,
  zarfMediaPath,
  resolveZarfMediaPath,
  hasZarfMedia,
  readZarfMedia,
  saveZarfMedia,
  zarfMediaMessage,
  zarfDashboardUrl,
  ownJid,
  buildZarfCard,
  sendZarfCard,
  profileGuard,
  noteProfileChange,
  profileGuardMessage,
  applyProfilePicture,
  applyProfileName,
  applyProfileStatus,
};
