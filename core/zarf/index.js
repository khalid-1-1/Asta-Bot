/**
 * core/zarf/index.js
 * -----------------------------------------------------------------------
 * كل اللي أوامر plugins/الزرف بتشترك فيه، في مكان واحد:
 *
 *   1. الإعدادات   - مصدر واحد (zarfConfig.json جوّه مجلد الحساب) بدل ما كل
 *                    ملف يبني نسخته من zarfConfig، وكل تعديل بيتحفظ على الديسك.
 *   2. صورة الجروب - نفس صورة البوت، بتتحط صورة للجروب لما الميزة تكون شغالة.
 *   3. كارت المطور - اللي أوامر الزرف بتبعته: نفس كارت أمر «المطور»
 *                    بالظبط (core/developers)، بمنشن المطورين وزراير اللوحة.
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
import { sendDeveloperCard } from "../developers/index.js";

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
    media: { status: "off" },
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
  "كارت": { path: "card.status", label: "كارت المطور" },
  "صورة-جروب": { path: "media.status", label: "صورة الجروب" },
  "جروب": { path: "group.status", label: "اسم الجروب" },
  "اسم-جروب": { path: "group.status", label: "اسم الجروب" },
  "وصف": { path: "group.descStatus", label: "وصف الجروب" },
});

/** النصوص اللي تتعدّل من «اعدادات زرف». */
export const ZARF_TEXTS = Object.freeze({
  "اسم-جروب": "group.newSubject",
  "وصف": "group.newDescription",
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
  return [
    "✧━── ❝ 🩸 إعدادات الزرف ❞ ──━✧",
    "",
    `*كارت المطور:* ${onOff(cfg.card.status)}`,
    `*صورة الجروب:* ${onOff(cfg.media.status)}`,
    `*اسم الجروب:* ${onOff(cfg.group.status)} — ${cfg.group.newSubject || "-"}`,
    `*وصف الجروب:* ${onOff(cfg.group.descStatus)}`,
    "",
    "✧━── ❝ 𝑲𝒉𝒂𝒍𝒊𝒅 𝐯1 ❞ ──━✧",
  ].join("\n");
}

export function zarfHelp() {
  return [
    "*المفاتيح (للمطور فقط):*",
    "`{prefix}اعدادات زرف شغل <مفتاح>`",
    "`{prefix}اعدادات زرف اطفى <مفتاح>`",
    "",
    "*المفاتيح:* كارت | صورة-جروب | اسم-جروب | وصف",
    "",
    "*تعديل النصوص:*",
    "`{prefix}اعدادات زرف اسم-جروب <الاسم>`",
    "`{prefix}اعدادات زرف وصف <الوصف>`",
    "",
    "*بروفايل البوت (أوامر، مش مفاتيح):*",
    "`{prefix}اعدادات زرف صورة-جروب` ← رد على صورة (صورة الجروب)",
    "`{prefix}اعدادات زرف صورة` ← رد على صورة (بروفايل البوت)",
    "`{prefix}اعدادات زرف اسم <اسم البروفايل>`",
    "`{prefix}اعدادات زرف بايو <نص الحالة>`",
    "`{prefix}اعدادات زرف انتظار <دقايق>` ← حاجز تغيير البروفايل",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// 2) صورة الجروب
// ---------------------------------------------------------------------------

/** ملف صورة الجروب المحفوظة (بتتسجل مرة واحدة من أمر «اعدادات زرف صورة-جروب»). */
export function zarfGroupPictureFile() {
  return path.join(zarfDataDir(), "group.jpeg");
}

/** بيحفظ صورة الجروب اللي اختارها المطور، وبترجع المسار. */
export function saveZarfGroupPicture(buffer) {
  if (!buffer || !buffer.length) throw new Error("الملف فاضي.");
  const file = zarfGroupPictureFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buffer);
  return file;
}

/**
 * الصورة اللي بتتحط صورة للجروب: المحفوظة الأول، ولو مفيش، صورة البوت نفسها.
 * بيرجع المسار أو null لو مفيش أي صورة.
 */
export function zarfGroupPicturePath() {
  const candidates = [
    zarfGroupPictureFile(),
    path.join(zarfDataDir(), "image.jpeg"),
    path.join(process.cwd(), "asta", "image.jpeg"),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 3) كارت المطور
// ---------------------------------------------------------------------------

/** رقم البوت نفسه. */
export function ownJid(sock) {
  const digits = String(sock?.user?.id || "").split("@")[0].split(":")[0].replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : "";
}

/**
 * كارت المطور اللي كل أوامر الزرف بتبعته: نفس كارت أمر «المطور» بالظبط،
 * من نفس الباني (core/developers) - مش نسخة تانية من النص.
 * بيرجع true لو اتبعت. لو `card.status` مقفول بيرجع false من غير ما يبعت حاجة.
 */
export async function sendZarfCard({ sock, jid, msg } = {}) {
  const cfg = loadZarfConfig();
  if (cfg?.card?.status === "off") return false;
  const chatId = jid || msg?.key?.remoteJid;
  if (!chatId) return false;

  try {
    return await sendDeveloperCard({ sock, chatId, quoted: msg });
  } catch (err) {
    console.error("[ZARF] card failed:", err?.message || err);
    return false;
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
  ZARF_FEATURES,
  ZARF_TEXTS,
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
  zarfGroupPictureFile,
  saveZarfGroupPicture,
  zarfGroupPicturePath,
  ownJid,
  sendZarfCard,
  profileGuard,
  noteProfileChange,
  profileGuardMessage,
  applyProfilePicture,
  applyProfileName,
  applyProfileStatus,
};
