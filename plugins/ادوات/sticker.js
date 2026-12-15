import { makeSticker, StickerError, webpInfo } from "../../utils/stickerMaker.js";
import { AUDIO_STICKER, extractAudioM4a, createPendingStore, sendAudioSticker } from "../../utils/audioSticker.js";

export const AstaPlugin = {
  command: ["stick", "ستيكر", "ملصق", "asticker", "صوت_استيكر", "صوت_ستيك"],
  description: "تحويل صورة / فيديو / GIF إلى استيكر، وبصوت كمان",
  usage: "ستيكر [كامل] [صوت] (رد على صورة/فيديو/GIF) — ستيكر صوت (رد على فيديو أو على صوت ثم استيكر)",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
};

const MB = 1024 * 1024;
export const LIMITS = { imageBytes: 10 * MB, videoBytes: 25 * MB, stickerBytes: 2 * MB, maxConcurrent: 2 };
const FULL_WORDS = new Set(["كامل", "كاملة", "full", "contain", "fit"]);
const SOUND_WORDS = new Set(["صوت", "بصوت", "audio", "sound", "asticker"]);
const SOUND_COMMANDS = new Set(["asticker", "صوت_استيكر", "صوت_ستيك"]);

const WRAPPERS = ["ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension", "documentWithCaptionMessage", "editedMessage"];
function unwrap(message) {
  let m = message;
  for (let i = 0; i < 4 && m; i++) {
    const key = WRAPPERS.find((w) => m[w]?.message);
    if (!key) break;
    m = m[key].message;
  }
  return m || null;
}

function contextOf(m) {
  if (!m) return null;
  for (const v of Object.values(m)) if (v && typeof v === "object" && v.contextInfo) return v.contextInfo;
  return null;
}

export function findMedia(msg) {
  const own = unwrap(msg?.message);
  const quoted = unwrap(contextOf(own)?.quotedMessage);
  let sawSticker = false;
  for (const m of [quoted, own]) {
    if (!m) continue;
    if (m.imageMessage) return { node: m.imageMessage, type: "image", isVideo: false };
    if (m.videoMessage) return { node: m.videoMessage, type: "video", isVideo: true };
    const doc = m.documentMessage;
    const mime = String(doc?.mimetype || "");
    if (doc && (/^video\//i.test(mime) || /gif/i.test(mime))) return { node: doc, type: "document", isVideo: true };
    if (doc && /^image\//i.test(mime)) return { node: doc, type: "document", isVideo: false };
    if (m.stickerMessage) sawSticker = true;
  }
  return { sticker: sawSticker };
}

export function findSoundParts(msg) {
  const own = unwrap(msg?.message);
  const quoted = unwrap(contextOf(own)?.quotedMessage);
  for (const m of [quoted, own]) {
    if (!m) continue;
    const parts = {};
    const doc = m.documentMessage;
    const mime = String(doc?.mimetype || "");
    if (m.videoMessage) parts.video = { node: m.videoMessage, type: "video" };
    else if (doc && (/^video\//i.test(mime) || /gif/i.test(mime))) parts.video = { node: doc, type: "document" };
    if (m.audioMessage) parts.audio = { node: m.audioMessage, type: "audio" };
    if (m.stickerMessage) parts.sticker = { node: m.stickerMessage, type: "sticker" };
    if (parts.video || parts.audio || parts.sticker) return parts;
  }
  return {};
}

export function usedCommandOf(msg) {
  const m = unwrap(msg?.message) || {};
  const text = String(m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || m.documentMessage?.caption || "").trim();
  const first = text.split(/\s+/)[0] || "";
  return first.replace(/^[^\p{L}\p{N}_]+/u, "").toLowerCase();
}

export function isSoundMode(msg, args) {
  if (SOUND_COMMANDS.has(usedCommandOf(msg))) return true;
  return (Array.isArray(args) ? args : []).some((a) => SOUND_WORDS.has(String(a).toLowerCase()));
}

async function defaultDownload(node, type, maxBytes) {
  const { downloadContentFromMessage } = await import("@whiskeysockets/baileys");
  const stream = await downloadContentFromMessage(node, type);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBytes) throw new StickerError("TOO_BIG_INPUT", "❌ الملف كبير أوي. ابعت صورة أقل من 10MB أو فيديو أقل من 25MB.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createStickerCommand({
  download = defaultDownload,
  convert = makeSticker,
  extractAudio = extractAudioM4a,
  sendSound = sendAudioSticker,
  pending = createPendingStore(),
  log = console,
} = {}) {
  let running = 0;

  const logError = (...a) => { try { log.error?.(...a); } catch { } };
  const logWarn = (...a) => { try { log.warn?.(...a); } catch { } };

  async function soundFlow({ sock, msg, args, sender, reply }) {
    const jid = msg.key.remoteJid;
    const parts = findSoundParts(msg);
    if (!parts.video && !parts.audio && !parts.sticker) {
      return reply("⚠️ رد على فيديو بالأمر *{prefix}ستيكر صوت* وهطلعلك استيكر بصوت الفيديو.\nأو رد على صوت وبعدين على استيكر متحرك بنفس الأمر وهدمجهم.");
    }
    if (running >= LIMITS.maxConcurrent) return reply("⏳ في تحويلات كتير شغالة دلوقتي، جرّب بعد ثواني.");
    running += 1;
    try {
      if (parts.video) {
        const declared = Number(parts.video.node.fileLength?.low ?? parts.video.node.fileLength);
        if (Number.isFinite(declared) && declared > LIMITS.videoBytes) return reply(`❌ الملف كبير أوي (${Math.round(declared / MB)}MB). الحد ${Math.round(LIMITS.videoBytes / MB)}MB.`);
        const buffer = await download(parts.video.node, parts.video.type, LIMITS.videoBytes);
        if (!buffer?.length) return reply("❌ الملف فاضي أو ما نزلش كويس، ابعته تاني.");
        const fit = (Array.isArray(args) ? args : []).some((a) => FULL_WORDS.has(String(a).toLowerCase())) ? "contain" : "crop";
        const sticker = await convert(buffer, { fit });
        let audio = null;
        try {
          audio = await extractAudio(buffer, { maxSeconds: AUDIO_STICKER.maxSeconds });
        } catch (e) {
          if (!(e instanceof StickerError) || e.code !== "NO_AUDIO") throw e;
        }
        if (!audio) {
          await sock.sendMessage(jid, { sticker: sticker.buffer }, { quoted: msg });
          return reply("ℹ️ الفيديو ده مفيهوش صوت، فبعتّه استيكر عادي.");
        }
        await sendSound(sock, jid, { sticker: sticker.buffer, audio: audio.buffer, seconds: audio.seconds });
        return;
      }

      const key = `${jid}:${sender?.pn || msg.key.participant || jid}`;
      const state = { ...(pending.get(key) || {}) };

      if (parts.sticker) {
        const buf = await download(parts.sticker.node, "sticker", LIMITS.stickerBytes);
        if (!buf?.length) return reply("❌ فشل تحميل الاستيكر، ابعته تاني.");
        if (!webpInfo(buf)?.animated) return reply("❌ الاستيكر ده مش متحرك. الصوت بيشتغل مع الاستيكر المتحرك بس.");
        state.sticker = buf;
      }
      if (parts.audio) {
        const declared = Number(parts.audio.node.fileLength?.low ?? parts.audio.node.fileLength);
        if (Number.isFinite(declared) && declared > LIMITS.videoBytes) return reply(`❌ الملف كبير أوي (${Math.round(declared / MB)}MB). الحد ${Math.round(LIMITS.videoBytes / MB)}MB.`);
        const buf = await download(parts.audio.node, "audio", LIMITS.videoBytes);
        if (!buf?.length) return reply("❌ فشل تحميل الصوت، ابعته تاني.");
        const audio = await extractAudio(buf, { maxSeconds: AUDIO_STICKER.maxSeconds });
        state.audio = audio.buffer;
        state.seconds = audio.seconds;
      }

      if (!state.sticker) {
        pending.set(key, state);
        return reply("✅ تم تجهيز الصوت.\nدلوقتي رد على استيكر متحرك بالأمر *{prefix}ستيكر صوت*.");
      }
      if (!state.audio) {
        pending.set(key, state);
        return reply("✅ تم حفظ الاستيكر.\nدلوقتي رد على صوت بالأمر *{prefix}ستيكر صوت*.");
      }
      pending.delete(key);
      await sendSound(sock, jid, { sticker: state.sticker, audio: state.audio, seconds: state.seconds || 5 });
    } finally {
      running -= 1;
    }
  }

  async function execute({ sock, msg, args, sender }) {
    const jid = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(jid, { text }, { quoted: msg }).catch(() => {});
    try {
      if (isSoundMode(msg, args)) {
        try {
          return await soundFlow({ sock, msg, args, sender, reply });
        } catch (e) {
          if (e instanceof StickerError) {
            logWarn(`[sticker] ${e.code}${e.detail ? `: ${e.detail}` : ""}`);
            return reply(e.userText);
          }
          logError("[sticker] sound flow failed:", e?.message || e);
          return reply("❌ حصل خطأ أثناء عمل الاستيكر بالصوت. جرّب تاني.");
        }
      }

      const found = findMedia(msg);
      if (!found.node) {
        return reply(found.sticker ? "ℹ️ ده استيكر أصلًا. رد على صورة أو فيديو أو GIF علشان أحوله." : "⚠️ رد على صورة أو فيديو أو GIF (أو ابعتها مع الأمر) علشان أحوّلها لاستيكر.\nمثال: {prefix}ستيكر — أو ستيكر كامل لو عايز الصورة كلها من غير قص.\nولو عايزه بصوت: ستيكر صوت (رد على فيديو).");
      }
      const declared = Number(found.node.fileLength?.low ?? found.node.fileLength);
      const limit = found.isVideo ? LIMITS.videoBytes : LIMITS.imageBytes;
      if (Number.isFinite(declared) && declared > limit) return reply(`❌ الملف كبير أوي (${Math.round(declared / MB)}MB). الحد ${Math.round(limit / MB)}MB.`);

      if (running >= LIMITS.maxConcurrent) return reply("⏳ في تحويلات كتير شغالة دلوقتي، جرّب بعد ثواني.");
      running += 1;
      try {
        let buffer;
        try {
          buffer = await download(found.node, found.type === "document" ? "document" : found.type, limit);
        } catch (e) {
          if (e instanceof StickerError) return reply(e.userText);
          logError("[sticker] download failed:", e?.message || e);
          return reply("❌ مقدرتش أنزّل الملف (ممكن يكون انتهت صلاحيته). ابعته تاني.");
        }
        if (!buffer?.length) return reply("❌ الملف فاضي أو ما نزلش كويس، ابعته تاني.");

        const fit = (Array.isArray(args) ? args : []).some((a) => FULL_WORDS.has(String(a).toLowerCase())) ? "contain" : "crop";
        let result;
        try {
          result = await convert(buffer, { fit });
        } catch (e) {
          if (e instanceof StickerError) {
            logWarn(`[sticker] ${e.code}${e.detail ? `: ${e.detail}` : ""}`);
            return reply(e.userText);
          }
          logError("[sticker] convert failed:", e?.message || e);
          return reply("❌ حصل خطأ أثناء تحويل الاستيكر.");
        }
        try {
          await sock.sendMessage(jid, { sticker: result.buffer }, { quoted: msg });
        } catch (e) {
          logError("[sticker] send failed:", e?.message || e);
          return reply("❌ الاستيكر اتجهّز بس فشل إرساله. جرّب تاني.");
        }
      } finally {
        running -= 1;
      }
    } catch (e) {
      logError("[sticker]", e?.message || e);
      reply("❌ حدث خطأ أثناء المعالجة");
    }
  }

  return { execute };
}

const command = createStickerCommand();
export const execute = command.execute;

export default { AstaPlugin, execute };
