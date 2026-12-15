import crypto from "crypto";
import fs from "fs";
import https from "https";
import os from "os";
import path from "path";
import { createZipStore } from "../../utils/zipStore.js";
import { box, ASTA } from "../../utils/astaText.js";
import { request, describeError } from "../../utils/http.js";
import { createSafeHttp, SafeHttpError } from "../../utils/safeHttp.js";
import { makeSticker, makeJpegThumb, detectInputKind, StickerError } from "../../utils/stickerMaker.js";

export const AstaPlugin = {
  command: ["حزمه", "حزمة", "ملصقات", "باكج"],
  description: "إنشاء حزمة ملصقات من بحث Pinterest (أو Bing كبديل) وإرسالها كباكج",
  usage: "حزمه <بحث> [عدد]",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  cooldown: 30_000,
};

// No paid service and no API key: Pinterest's public search first, Bing image search as the fallback.
const PINTEREST_BASE = "https://www.pinterest.com";
const PINTEREST_SEARCH_PATH = "/resource/BaseSearchResource/get/";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const PINTEREST_HEADERS = {
  accept: "application/json, text/javascript, */*, q=0.01",
  referer: "https://www.pinterest.com/",
  "user-agent": UA,
  "x-app-version": "a9522f",
  "x-pinterest-appstate": "active",
  "x-pinterest-pws-handler": "www/[username]/[slug].js",
  "x-requested-with": "XMLHttpRequest",
};
export const LIMITS = {
  maxCount: 100,          // images requested at most
  defaultCount: 10,
  packSize: 30,           // WhatsApp's maximum number of stickers in one pack: bigger requests are split
  concurrency: 4,         // images processed in parallel
  imageBytes: 10 * 1024 * 1024,
  downloadMs: 12_000,     // per image
  buildMs: 150_000,       // whole pack: after this the stickers already prepared are sent
  individualMax: 15,
};

// ── search ─────────────────────────────────────────────────────────────
const decodeEntities = (s) => String(s).replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\\u002f/gi, "/").replace(/\\\//g, "/");
const isGifUrl = (u) => /\.gif(\?|$)/i.test(u);

async function getPinterestCookies(http) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { res } = await http(PINTEREST_BASE, { headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" }, as: "text", timeoutMs: 15_000 });
      const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : String(res.headers.get("set-cookie") || "").split(/,(?=\s*[^;,]+=)/).filter(Boolean);
      const cookie = list.map((c) => c.split(";")[0].trim()).filter(Boolean).join("; ");
      if (cookie) return { cookie };
      lastError = "Pinterest مردّش بكوكيز (غالبًا الـIP محجوب)";
    } catch (e) {
      lastError = `Pinterest: ${e?.status ? `HTTP ${e.status}` : describeError(e)}`;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return { error: lastError };
}

/** Pinterest public search. Never throws: { static, animated, error }. */
export async function searchPinterest(query, needed = 100, { http = request } = {}) {
  const out = { static: [], animated: [], error: null };
  const { cookie, error } = await getPinterestCookies(http);
  if (!cookie) { out.error = error; return out; }
  let bookmarks = [""];
  for (let attempts = 0; attempts < 10 && out.static.length + out.animated.length < needed && bookmarks.length; attempts++) {
    try {
      const qs = new URLSearchParams({
        source_url: `/search/pins/?q=${encodeURIComponent(query)}`,
        data: JSON.stringify({ options: { isPrefetch: false, query, scope: "pins", bookmarks, page_size: 50 }, context: {} }),
        _: String(Date.now()),
      });
      const { data } = await http(`${PINTEREST_BASE}${PINTEREST_SEARCH_PATH}?${qs}`, { headers: { ...PINTEREST_HEADERS, cookie }, timeoutMs: 15_000 });
      const results = data?.resource_response?.data?.results;
      if (!Array.isArray(results)) { out.error = out.error || "Pinterest رجّع رد غير متوقع"; break; }
      let any = false;
      for (const r of results) {
        const im = r?.images;
        const url = im?.orig?.url || im?.["736x"]?.url || im?.["474x"]?.url || im?.["236x"]?.url; // orig first, smaller sizes as fallback
        if (typeof url !== "string" || !/^https?:\/\//i.test(url)) continue;
        any = true;
        (isGifUrl(url) ? out.animated : out.static).push(url);
      }
      if (!any) break;
      const next = data?.resource_response?.bookmark;
      if (!next || next === "-end-") break;
      bookmarks = [next];
    } catch (e) {
      out.error = `Pinterest: ${e?.status ? `HTTP ${e.status}` : describeError(e)}`;
      break;
    }
  }
  return { static: [...new Set(out.static)].slice(0, needed), animated: [...new Set(out.animated)].slice(0, needed), error: out.error };
}

/** Bing image search (still images; best-effort HTML parsing). Returns [{ url, thumb }]; never throws for "no results". */
export async function searchBing(query, needed = 30, { http = request } = {}) {
  const found = new Map();
  let lastError = null;
  for (let page = 0; page < 3 && found.size < needed; page++) {
    try {
      const { data } = await http(
        `https://www.bing.com/images/async?q=${encodeURIComponent(query)}&first=${page * 35}&count=35&mmasync=1&adlt=moderate`,
        { headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" }, as: "text", timeoutMs: 15_000 },
      );
      const html = String(data);
      let added = 0;
      // each result has a JSON blob (HTML-escaped) with murl (full image) and turl (Bing's own thumbnail)
      for (const m of html.matchAll(/class="iusc"[^>]*\sm="([^"]+)"/g)) {
        try {
          const meta = JSON.parse(decodeEntities(m[1]));
          const url = decodeEntities(meta.murl || "");
          if (/^https?:\/\//i.test(url) && !found.has(url)) { found.set(url, { url, thumb: /^https?:\/\//i.test(meta.turl || "") ? decodeEntities(meta.turl) : null }); added++; }
        } catch { /* skip the broken entry */ }
      }
      if (!added) { // layout changed: fall back to the plain murl pattern
        for (const m of html.matchAll(/murl&quot;:&quot;(https?:\/\/.+?)&quot;/g)) {
          const url = decodeEntities(m[1]);
          if (!found.has(url)) { found.set(url, { url, thumb: null }); added++; }
        }
      }
      if (!added) break;
    } catch (e) {
      lastError = e;
      break;
    }
  }
  if (!found.size && lastError) throw lastError;
  return [...found.values()].filter((i) => !isGifUrl(i.url)).slice(0, needed);
}

/** Pinterest first, Bing when Pinterest gives nothing or less than needed. Reports what went wrong. */
export async function searchImages(query, count, deps = {}) {
  const pin = deps.pinterest || searchPinterest;
  const bing = deps.bing || searchBing;
  const problems = [];
  const sources = { static: [], animated: [] };
  let via = "Pinterest";
  const found = await pin(query, count);
  if (found.error) problems.push(found.error);
  sources.static = found.static.map((url) => ({ url, thumb: null }));
  sources.animated = found.animated.map((url) => ({ url, thumb: null }));
  const have = () => sources.static.length + sources.animated.length;
  if (have() < count) {
    try {
      const items = await bing(query, Math.max((count - have()) * 2, 20));
      const known = new Set([...sources.static, ...sources.animated].map((i) => i.url));
      const extra = items.filter((i) => !known.has(i.url));
      if (extra.length) { sources.static.push(...extra); via = have() === extra.length ? "Bing" : "Pinterest + Bing"; }
    } catch (e) {
      problems.push(`Bing: ${e?.status ? `HTTP ${e.status}` : describeError(e)}`);
    }
  }
  return { ...sources, via, problems };
}

// ── download (SSRF-safe: public addresses only, DNS-pinned, redirects re-checked, size/time caps) ──
const safe = createSafeHttp();
export async function downloadImage(url, { http = safe, tmpRoot, timeoutMs = LIMITS.downloadMs, ports = [80, 443] } = {}) {
  fs.mkdirSync(tmpRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpRoot, "asta-pk-dl-"));
  const file = path.join(dir, "img.bin");
  try {
    await http.downloadToFile(url, file, {
      maxBytes: LIMITS.imageBytes, timeoutMs, protocols: ["https:", "http:"], ports,
      headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36", Accept: "image/*,*/*;q=0.5" },
      validateHead: ({ contentType }) => { if (/^(text|application\/(json|xml|xhtml))/.test(contentType)) throw new SafeHttpError("BAD_TYPE", "not an image"); },
      inspect: (head) => { const k = detectInputKind(head); if (!["png", "jpeg", "gif", "webp"].includes(k)) throw new SafeHttpError("BAD_TYPE", "not an image"); return k; },
    });
    return fs.readFileSync(file);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ── tray icon / thumbnail (sharp when installed, ffmpeg otherwise) ──
export async function makeTray(srcBuffer) {
  const r = await makeSticker(srcBuffer, { side: 252, forceStatic: true, fit: "crop" });
  return r.buffer;
}
export const makeThumbnail = (srcBuffer) => makeJpegThumb(srcBuffer, { side: 252 });

// ── رفع الحزمة إلى سيرفر واتساب ─────────────────────────────────────────
const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest();
const toB64Url = (buffer) => Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

export async function uploadToServer(sock, buffer, { hkdf, mediaPath, mediaKey = crypto.randomBytes(32) }) {
  const expanded = Buffer.from(crypto.hkdfSync("sha256", mediaKey, Buffer.alloc(32), Buffer.from(hkdf), 112));
  const iv = expanded.subarray(0, 16);
  const cipherKey = expanded.subarray(16, 48);
  const macKey = expanded.subarray(48, 80);
  const cipher = crypto.createCipheriv("aes-256-cbc", cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(buffer), cipher.final()]);
  const mac = crypto.createHmac("sha256", macKey).update(iv).update(encrypted).digest().subarray(0, 10);
  const encBuffer = Buffer.concat([encrypted, mac]);
  const fileSha256 = sha256(buffer);
  const fileEncSha256 = sha256(encBuffer);

  const iq = await sock.query({
    tag: "iq",
    attrs: { id: sock.generateMessageTag?.() ?? Date.now().toString(), to: "s.whatsapp.net", type: "set", xmlns: "w:m" },
    content: [{ tag: "media_conn", attrs: {} }],
  });
  const mediaConn = iq.content?.find((v) => v.tag === "media_conn");
  if (!mediaConn) throw new Error("media_conn غير موجود");
  const auth = mediaConn.attrs?.auth;
  if (!auth) throw new Error("auth غير موجود");
  const hosts = (mediaConn.content || []).filter((v) => v.tag === "host").map((v) => v.attrs?.hostname).filter(Boolean);
  if (!hosts.length) throw new Error("لا يوجد host للرفع");

  const token = encodeURIComponent(toB64Url(fileEncSha256));
  let lastError = null; // (كانت غير معرّفة في الكود الأصلي وتسبب ReferenceError)
  for (const host of hosts) {
    try {
      const json = await new Promise((resolve, reject) => {
        const url = new URL(`https://${host}${mediaPath}/${token}?auth=${encodeURIComponent(auth)}&token=${token}`);
        const req = https.request({
          hostname: url.hostname, port: 443, path: url.pathname + url.search, method: "POST", timeout: 120_000,
          headers: {
            Origin: "https://web.whatsapp.com", Referer: "https://web.whatsapp.com/",
            "Content-Type": "application/octet-stream", "Content-Length": encBuffer.length,
          },
        }, (res) => {
          let body = "";
          res.on("data", (c) => { body += c; });
          res.on("end", () => {
            if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`فشل الرفع ${res.statusCode}`));
            try { resolve(JSON.parse(body)); } catch { reject(new Error("رد غير JSON")); }
          });
        });
        req.on("timeout", () => req.destroy(new Error("انتهت مهلة الرفع")));
        req.on("error", reject);
        req.write(encBuffer);
        req.end();
      });
      const directPath = json.direct_path ?? json.directPath ?? json.url ?? json.path;
      if (!directPath) throw new Error("directPath غير موجود");
      return { mediaKey, fileLength: buffer.length, fileSha256, fileEncSha256, directPath, ...json };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError ?? new Error("جميع محاولات الرفع فشلت");
}

// لو رسالة الباكج نفسها فشلت/مش مدعومة: ابعت الملصقات واحد واحد (دايمًا شغال)
export async function sendIndividually(sock, chatId, msg, pack) {
  const limit = Math.min(pack.length, LIMITS.individualMax);
  for (let i = 0; i < limit; i++) {
    await sock.sendMessage(chatId, { sticker: pack[i].buffer }, { quoted: i === 0 ? msg : undefined });
    if (i < limit - 1) await new Promise((r) => setTimeout(r, 700));
  }
  return limit;
}

export async function sendStickerPack(sock, chatId, msg, pack, query, { label = "", tray = makeTray, thumb = makeThumbnail, upload = uploadToServer } = {}) {
  const stickersMetadata = [];
  const files = [];
  for (const item of pack) {
    const fileName = `${toB64Url(sha256(item.buffer))}.webp`;
    if (files.some((f) => f.name === fileName)) continue; // نفس الصورة مرتين
    files.push({ name: fileName, data: item.buffer });
    stickersMetadata.push({
      fileName, isAnimated: item.isAnimated, emojis: [""], accessibilityLabel: "", isLottie: false, mimetype: "image/webp",
    });
  }

  const trayIconFileName = "tray_icon.webp";
  const traySource = (pack.find((v) => !v.isAnimated) || pack[0])?.src;
  const trayBuffer = await tray(traySource);
  files.push({ name: trayIconFileName, data: trayBuffer });

  const archive = createZipStore(files);
  const packUpload = await upload(sock, archive, { hkdf: "WhatsApp Sticker Pack Keys", mediaPath: "/mms/sticker-pack" });
  const thumbnailBuffer = await thumb(traySource);
  const thumbUpload = await upload(sock, thumbnailBuffer, {
    hkdf: "WhatsApp Sticker Pack Thumbnail Keys", mediaPath: "/mms/thumbnail-sticker-pack", mediaKey: packUpload.mediaKey,
  });

  await sock.relayMessage(chatId, {
    messageContextInfo: { messageSecret: crypto.randomBytes(32) },
    stickerPackMessage: {
      stickerPackId: `Pack_${crypto.randomBytes(8).toString("hex")}`,
      name: label ? `${ASTA} ${label}` : ASTA,
      publisher: ASTA,
      packDescription: query,
      stickers: stickersMetadata,
      fileLength: packUpload.fileLength,
      fileSha256: packUpload.fileSha256,
      fileEncSha256: packUpload.fileEncSha256,
      mediaKey: packUpload.mediaKey,
      directPath: packUpload.directPath,
      mediaKeyTimestamp: Math.floor(Date.now() / 1000),
      stickerPackSize: packUpload.fileLength,
      stickerPackOrigin: 2,
      trayIconFileName,
      thumbnailDirectPath: thumbUpload.directPath,
      thumbnailSha256: thumbUpload.fileSha256,
      thumbnailEncSha256: thumbUpload.fileEncSha256,
      thumbnailHeight: 252,
      thumbnailWidth: 252,
      imageDataHash: thumbUpload.fileSha256.toString("base64"),
    },
  }, { quoted: msg });
}


const chunk = (list, size) => { const out = []; for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size)); return out; };

/**
 * Builds the pack: images are downloaded and converted in small parallel batches. One bad image never stops the pack;
 * everything is counted so the user is told "X of Y". Stops at `count` stickers or at the time budget.
 */
export async function buildPack(items, { count, download, convert, now = Date.now, budgetMs = LIMITS.buildMs, stats }) {
  const pack = [];
  const startedAt = now();
  for (let i = 0; i < items.length && pack.length < count; i += LIMITS.concurrency) {
    if (now() - startedAt > budgetMs) { stats.timedOut = true; break; }
    const batch = items.slice(i, i + LIMITS.concurrency);
    const done = await Promise.all(batch.map(async (item) => {
      stats.tried++;
      try {
        let src;
        try { src = await download(item.url); } catch (e) {
          if (!item.thumb) throw e;
          src = await download(item.thumb); // Bing's own thumbnail when the original site refuses
        }
        const r = await convert(src);
        return { buffer: r.buffer, isAnimated: Boolean(r.animated), src };
      } catch (e) {
        stats.failed++;
        stats.reasons[e instanceof StickerError ? e.code : e instanceof SafeHttpError ? e.code : "ERR"] = (stats.reasons[e instanceof StickerError ? e.code : e instanceof SafeHttpError ? e.code : "ERR"] || 0) + 1;
        return null;
      }
    }));
    for (const item of done) if (item && pack.length < count) pack.push(item);
  }
  return pack;
}

export function createPackCommand({
  search = searchImages,
  download = (url) => downloadImage(url, { tmpRoot: process.env.ASTA_ACCOUNT_CACHE_DIR || os.tmpdir() }),
  convert = (buf) => makeSticker(buf, { tmpRoot: process.env.ASTA_ACCOUNT_CACHE_DIR || os.tmpdir() }),
  sendPack = sendStickerPack,
  sendMany = sendIndividually,
  log = console,
} = {}) {
  async function execute({ sock, msg, args }) {
    const chatId = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

    if (!args?.length) {
      return reply(box("📦 حزمة ملصقات", ["📌 الاستخدام: {prefix}ملصقات <بحث> [عدد]", "📋 مثال: {prefix}ملصقات anime 10"]));
    }

    let query = args.join(" ");
    let count = LIMITS.defaultCount;
    const last = args[args.length - 1];
    if (args.length > 1 && /^\d+$/.test(last)) {
      count = Math.min(LIMITS.maxCount, Math.max(1, Number.parseInt(last, 10)));
      query = args.slice(0, -1).join(" ");
    }

    const status = await sock.sendMessage(chatId, { text: `📦 جاري البحث عن: ${query}` }, { quoted: msg });
    const removeStatus = () => (status?.key ? sock.sendMessage(chatId, { delete: status.key }).catch(() => {}) : null);

    try {
      const found = await search(query, count);
      const items = [...found.static, ...found.animated];
      if (!items.length) {
        await removeStatus();
        return reply(box("📦 مفيش نتائج", [
          `مقدرتش أجيب صور لـ: ${query}`,
          ...(found.problems || []).map((p) => `• ${p}`),
          "",
          "💡 جرّب كلمة بحث تانية (بالإنجليزي غالبًا أفضل).",
        ]));
      }

      const stats = { tried: 0, failed: 0, reasons: {}, timedOut: false };
      // still images first (faster), then GIFs; extra candidates are used to replace the ones that fail
      const pack = await buildPack(items, { count, download, convert, stats });
      await removeStatus();

      if (!pack.length) {
        const reasons = Object.entries(stats.reasons).map(([k, v]) => `${k}×${v}`).join("، ");
        try { log.warn?.(`[stickers-pack] nothing could be prepared (${stats.tried} tried: ${reasons})`); } catch { /* ignore */ }
        return reply(box("📦 تعذر تجهيز أي ملصق", [
          `جربت ${stats.tried} صورة وكلها فشلت${reasons ? ` (${reasons})` : ""}.`,
          "• لو الأسباب CONVERT_FAILED/NO_FFMPEG: تأكد إن ffmpeg مثبت (بيتلقى لوحده من PATH).",
          "• لو BLOCKED_ADDRESS/HTTP_STATUS/TIMEOUT: مواقع الصور رفضت التحميل، جرّب بحث تاني.",
        ]));
      }

      const mode = (process.env.STICKER_PACK_MODE || "auto").toLowerCase(); // auto | pack | individual
      const note = pack.length < count
        ? `📦 جهزت ${pack.length} من ${count} ملصق${stats.failed ? ` (${stats.failed} صورة اتخطّت لأنها فشلت)` : ""}${stats.timedOut ? " — الوقت خلص" : ""}.`
        : null;

      if (mode === "individual") {
        const n = await sendMany(sock, chatId, msg, pack);
        if (note || n < pack.length) await reply(`${note || ""}${n < pack.length ? ` اتبعت ${n} ملصق منفرد من ${pack.length}.` : ""}`.trim());
        return;
      }
      const groups = chunk(pack, LIMITS.packSize);
      let sentPacks = 0;
      for (let i = 0; i < groups.length; i++) {
        try {
          await sendPack(sock, chatId, msg, groups[i], query, { label: groups.length > 1 ? `${i + 1}/${groups.length}` : "" });
          sentPacks++;
        } catch (e) {
          try { log.error?.("[stickers-pack] فشل إرسال الباكج:", e?.message || e); } catch { /* ignore */ }
          if (mode === "pack") throw e;
          const n = await sendMany(sock, chatId, msg, groups[i]);
          await reply(`📦 تم إرسال ${n} ملصق منفرد (رسالة الباكج لم تنجح: ${describeError(e)}) — المصدر: ${found.via}`);
        }
      }
      if (sentPacks && note) await reply(note);
    } catch (e) {
      try { log.error?.("[stickers-pack]", e?.message || e); } catch { /* ignore */ }
      await removeStatus();
      await reply(`❌ خطأ: ${e?.message || "غير معروف"}`);
    }
  }
  return { execute };
}

const command = createPackCommand();
export const execute = command.execute;

export default { AstaPlugin, execute };
