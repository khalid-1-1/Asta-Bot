// plugins/ادوات/audio-merge.js
// دمج عدة رسائل صوتية / ملفات صوتية في ملف MP3 واحد. المنطق كله في utils/audioMerge.js
// (ده الغلاف بتاع واتساب بس، زي تحميل -> utils/downloader.js).
//
//   1) رد على فويس بـ  .دمج_صوت        (أو .دمجصوت)   -> بتبدأ جلسة والمقطع ده بيتضاف
//   2) ابعت باقي الفويسات / الملفات الصوتية بالترتيب      -> بتتضاف تلقائي
//   3) .إنهاء_الدمج                                      -> بيتبعت ملف MP3 واحد
//      .حالة_الدمج  = عدد المقاطع   |   .إلغاء_الدمج = إلغاء ومسح الملفات المؤقتة
//
// الحدود قابلة للتعديل من .env (AUDIO_MERGE_MAX_CLIPS, AUDIO_MERGE_MAX_CLIP_MB, AUDIO_MERGE_MAX_TOTAL_MB,
// AUDIO_MERGE_MAX_CLIP_SECONDS, AUDIO_MERGE_MAX_TOTAL_SECONDS, AUDIO_MERGE_MAX_SESSIONS,
// AUDIO_MERGE_IDLE_MINUTES, AUDIO_MERGE_TIMEOUT_SECONDS) - شوف limitsFromEnv في utils/audioMerge.js.
//
// المقاطع اللي بتتبعت بعد البداية مش أوامر (مفيش بريفكس)، فبتوصل للإضافة عن طريق `onMessage`
// (handlers/passiveHooks.js).
import os from "os";
import path from "path";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { getAccountCacheDir, getAccountId } from "../../core/account/paths.js";
import { normAr } from "../../utils/astaText.js";
import { createAudioMergeService, limitsFromEnv, MergeError, normalizeId } from "../../utils/audioMerge.js";

// ---------------------------------------------------------------------------------------------
// الخدمة: واحدة لكل عملية (حساب). بتتخزن على globalThis عشان "حدث" (Hot Reload) ميضيعش الجلسات
// الشغالة ولا يسيب مؤقتات يتيمة.
// ---------------------------------------------------------------------------------------------
const SERVICE_KEY = Symbol.for("asta.audioMerge.service");

function getService() {
  if (!globalThis[SERVICE_KEY]) {
    const accountId = getAccountId();
    // accounts/<id>/cache لو الحساب متفعّل (كل حساب في فولدر لوحده)، وإلا فولدر مؤقت باسم الحساب.
    const cache = getAccountCacheDir(path.join(os.tmpdir(), "asta-audio-merge", accountId));
    globalThis[SERVICE_KEY] = createAudioMergeService({
      baseDir: path.join(cache, "audio-merge"),
      accountId,
      limits: limitsFromEnv(),
    });
  }
  return globalThis[SERVICE_KEY];
}

// ---------------------------------------------------------------------------------------------
// استخراج الصوت من الرسالة (فويس، ملف صوتي، ملف صوتي مرسل كمستند، مقتبسة، معاد توجيهها، مؤقتة/عرض مرة)
// ---------------------------------------------------------------------------------------------
const WRAPPERS = ["ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension", "documentWithCaptionMessage"];
const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|amr|weba)$/i;
const GENERIC_DOC_MIME = new Set(["", "application/octet-stream", "application/ogg"]);

function unwrap(message) {
  let m = message;
  for (let i = 0; i < 4 && m; i++) {
    const key = WRAPPERS.find((k) => m[k]?.message);
    if (!key) break;
    m = m[key].message;
  }
  return m || null;
}

function isAudioDocument(doc) {
  const mime = String(doc?.mimetype || "").toLowerCase().split(";")[0].trim();
  if (mime.startsWith("audio/")) return true;
  return GENERIC_DOC_MIME.has(mime) && AUDIO_EXT.test(String(doc?.fileName || ""));
}

/** { node, type } لو الرسالة فيها صوت نقدر نحمّله، وإلا null. */
export function extractAudioRef(message) {
  const m = unwrap(message);
  if (!m) return null;
  if (m.audioMessage) return { node: m.audioMessage, type: "audio" };
  if (m.documentMessage && isAudioDocument(m.documentMessage)) return { node: m.documentMessage, type: "document" };
  return null;
}

const declaredBytes = (node) => {
  const n = Number(String(node?.fileLength ?? ""));
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const clipSource = (ref) => ({
  open: () => downloadContentFromMessage(ref.node, ref.type),
  declaredBytes: declaredBytes(ref.node),
});

// ---------------------------------------------------------------------------------------------
// المرسِل: مفاتيح الهوية (pn + lid) عشان نفس الشخص يتعرّف حتى لو واتساب بعت الرقم مرة كـ pn ومرة كـ lid
// ---------------------------------------------------------------------------------------------
function senderIds(sender, msg) {
  // رسائل صاحب الحساب (fromMe): messages.js بيحط في sender.lid رقم الطرف التاني في الخاص، فمنعتمدش عليه
  // (وإلا صوت الطرف التاني يتحسب لجلسة المالك). هوية المالك الثابتة هي sender.pn (رقم البوت).
  const fields = msg?.key?.fromMe ? [sender?.pn] : [sender?.pn, sender?.lid];
  // messages.js بيبني "undefined@lid" لو الحساب مالوش lid - مش هوية حقيقية، فبنشيلها.
  return [...new Set(fields.map(normalizeId).filter((id) => id && id !== "undefined"))];
}

// رسائل البوت نفسه (fromMe + id بصيغة Baileys) بترجع لنا في messages.upsert - مش لازم تتضاف لجلسة المالك.
const isBotEcho = (msg) => msg?.key?.fromMe === true && /^3EB0[0-9A-F]{16,}$/i.test(String(msg?.key?.id || ""));

// ---------------------------------------------------------------------------------------------
// الرسائل (عربي مصري بسيط). تفاصيل الأخطاء الداخلية بتتسجل في الكونسول بس.
// ---------------------------------------------------------------------------------------------
const mins = (seconds) => Math.max(1, Math.round(seconds / 60));
const mb = (bytes) => Math.round(bytes / (1024 * 1024));
const mmss = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;

const T = {
  noSession: "❌ مفيش جلسة دمج صوتية نشطة.",
  generic: "❌ حصلت مشكلة أثناء معالجة الصوت. حاول مرة تانية.",
  busy: "⏳ الدمج شغال دلوقتي، استنى لحظات.",
  started: (p) => `🎙️ بدأ تجميع المقاطع الصوتية. ابعت باقي الفويسات بالترتيب، ولما تخلص اكتب ${p}إنهاء_الدمج.`,
  added: (n) => `✅ تم إضافة المقطع رقم ${n}.`,
  status: (s) =>
    `📊 عدد المقاطع المجمعة: ${s.clips}.` +
    (s.pending ? `\n⏳ فيه ${s.pending} لسه بيتجهّز.` : "") +
    (s.seconds >= 1 ? `\n⏱️ المدة تقريبًا: ${mmss(s.seconds)}.` : ""),
  cancelled: "🗑️ تم إلغاء جلسة الدمج ومسحت كل المقاطع.",
  expired: "⌛ جلسة الدمج انتهت عشان مفيش نشاط، ومسحت المقاطع. ابدأ من الأول لو عايز.",
  done: "✅ تم دمج المقاطع الصوتية بنجاح. اتفضل الملف النهائي.",
  needReply: (p) => `↩️ رد على رسالة صوتية بالأمر ${p}دمج_صوت عشان تبدأ جلسة الدمج.`,
  notAudio: "❌ الرسالة اللي رديت عليها مش صوت. رد على فويس أو ملف صوتي.",
  alreadyActive: (p, n) => `🎙️ عندك جلسة دمج شغالة (${n} مقطع). ابعت الفويسات، ولما تخلص اكتب ${p}إنهاء_الدمج.`,
  tooFew: (n) => `⚠️ محتاج مقطعين على الأقل عشان أدمجهم. المقاطع الحالية: ${n}.`,
  sessionsFull: "⏳ فيه جلسات دمج كتير شغالة دلوقتي. جرّب كمان شوية.",
};

function clipFailure(code, limits, prefix) {
  switch (code) {
    case "TOO_BIG": return `❌ حجم المقطع كبير (الحد الأقصى ${mb(limits.maxClipBytes)} ميجا)، ومتضافش.`;
    case "TOTAL_TOO_BIG": return `❌ إجمالي حجم المقاطع وصل للحد الأقصى (${mb(limits.maxTotalBytes)} ميجا)، والمقطع ده متضافش. اكتب ${prefix}إنهاء_الدمج.`;
    case "CLIP_TOO_LONG": return `❌ المقطع طويل (الحد الأقصى ${mins(limits.maxClipSeconds)} دقيقة للمقطع)، ومتضافش.`;
    case "TOTAL_TOO_LONG": return `❌ إجمالي مدة المقاطع هيعدّي الحد الأقصى (${mins(limits.maxTotalSeconds)} دقيقة)، والمقطع ده متضافش. اكتب ${prefix}إنهاء_الدمج.`;
    case "LIMIT_CLIPS": return `❌ وصلت للحد الأقصى لعدد المقاطع (${limits.maxClips}). اكتب ${prefix}إنهاء_الدمج أو ${prefix}إلغاء_الدمج.`;
    case "BAD_AUDIO":
    case "EMPTY": return "❌ المقطع ده تالف أو الصيغة مش مدعومة، ومتضافش.";
    case "DOWNLOAD_FAILED": return "❌ معرفتش أنزّل المقطع ده. ابعته تاني.";
    case "BUSY": return T.busy;
    default: return T.generic;
  }
}

// ---------------------------------------------------------------------------------------------
// أدوات الإرسال
// ---------------------------------------------------------------------------------------------
const reply = (sock, msg, text) => sock.sendMessage(msg.key.remoteJid, { text }, { quoted: msg });
const react = (sock, msg, emoji) => sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } }).catch(() => {});

async function sendWithRetry(fn) {
  try { return await fn(); } catch (e) {
    await new Promise((r) => setTimeout(r, 2000));
    return fn(); // محاولة تانية بس: متنفعش نضيّع الدمج كله بسبب تهنيجة إرسال
  }
}

/** البريفكس اللي المستخدم كتب بيه الأمر (من نص الرسالة نفسها). */
function usedPrefix(msg) {
  const text = msg?.message?.conversation || msg?.message?.extendedTextMessage?.text || "";
  const token = String(text).trim().split(/\s+/)[0] || "";
  const cmd = String(msg?.command || "");
  return cmd && token.toLowerCase().endsWith(cmd) ? token.slice(0, token.length - cmd.length) : "";
}

const quotedOf = (msg) => msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage || null;

function makeExpiryNotifier(sessionMeta) {
  return async ({ chatId }) => {
    try { await sessionMeta.sock?.sendMessage(chatId, { text: T.expired }); } catch { /* الـ socket ممكن يكون اتغيّر - إشعار اختياري */ }
  };
}

// ---------------------------------------------------------------------------------------------
// الإضافة
// ---------------------------------------------------------------------------------------------
const ACTIONS = new Map([
  ["دمج_صوت", "start"], ["دمجصوت", "start"],
  ["حالة_الدمج", "status"],
  ["الغاء_الدمج", "cancel"],
  ["انهاء_الدمج", "finish"],
]);

/** يضيف مقطع للجلسة ويرد على المستخدم برقمه (أو بسبب الرفض). */
async function addAndReport({ sock, msg, session, ref, sourceId }) {
  const svc = getService();
  const prefix = session.meta.prefix ?? "";
  session.meta.sock = sock;
  let handle;
  try {
    handle = svc.addClip(session, { ...clipSource(ref), sourceId });
  } catch (e) {
    if (e instanceof MergeError && e.code === "DUPLICATE") return null; // نفس الرسالة اتبعتت مرتين من واتساب
    await reply(sock, msg, clipFailure(e instanceof MergeError ? e.code : "PROCESS_FAILED", svc.limits, prefix)).catch(() => {});
    return null;
  }
  return {
    index: handle.index,
    finish: async () => {
      const res = await handle.done;
      if (res.ok) return reply(sock, msg, T.added(res.index)).catch(() => {});
      if (res.code === "NOT_ACTIVE") return null; // الجلسة اتلغت/انتهت وإحنا بنجهّز المقطع
      return reply(sock, msg, clipFailure(res.code, svc.limits, prefix)).catch(() => {});
    },
  };
}

async function cmdStart({ sock, msg, sender }) {
  const svc = getService();
  const chatId = msg.key.remoteJid;
  const ids = senderIds(sender || msg.sender, msg);
  const prefix = usedPrefix(msg);
  const quoted = quotedOf(msg);
  const ref = quoted ? extractAudioRef(quoted) : null;

  let session = svc.findSession(chatId, ids);

  if (session) {
    session.meta.sock = sock;
    if (quoted && !ref) return reply(sock, msg, T.notAudio);
    if (!ref) return reply(sock, msg, T.alreadyActive(session.meta.prefix ?? prefix, svc.status(session).clips));
    const added = await addAndReport({ sock, msg, session, ref });
    return added?.finish();
  }

  if (!quoted) return reply(sock, msg, T.needReply(prefix));
  if (!ref) return reply(sock, msg, T.notAudio);

  const meta = { prefix, sock };
  try {
    session = svc.startSession({ chatId, ids, meta, onExpire: makeExpiryNotifier(meta) });
  } catch (e) {
    if (e instanceof MergeError && e.code === "LIMIT_SESSIONS") return reply(sock, msg, T.sessionsFull);
    console.error("[audio-merge] start failed:", e?.message || e);
    return reply(sock, msg, T.generic);
  }

  // مكان المقطع الأول بيتحجز فورًا (قبل أي await) فالفويسات اللي بعده تتحط بعده بالترتيب.
  const added = await addAndReport({ sock, msg, session, ref });
  await reply(sock, msg, T.started(prefix)).catch(() => {});
  return added?.finish();
}

async function cmdStatus({ sock, msg, sender }) {
  const svc = getService();
  const session = svc.findSession(msg.key.remoteJid, senderIds(sender || msg.sender, msg));
  if (!session) return reply(sock, msg, T.noSession);
  session.meta.sock = sock;
  return reply(sock, msg, T.status(svc.status(session)));
}

async function cmdCancel({ sock, msg, sender }) {
  const svc = getService();
  const session = svc.findSession(msg.key.remoteJid, senderIds(sender || msg.sender, msg));
  if (!session) return reply(sock, msg, T.noSession);
  try {
    svc.cancel(session);
  } catch (e) {
    return reply(sock, msg, e instanceof MergeError && e.code === "BUSY" ? T.busy : T.generic);
  }
  return reply(sock, msg, T.cancelled);
}

async function cmdFinish({ sock, msg, sender }) {
  const svc = getService();
  const chatId = msg.key.remoteJid;
  const session = svc.findSession(chatId, senderIds(sender || msg.sender, msg));
  if (!session) return reply(sock, msg, T.noSession);
  session.meta.sock = sock;

  await react(sock, msg, "⏳");
  try {
    await svc.finish(session, async ({ buffer }) => {
      await sendWithRetry(() =>
        sock.sendMessage(chatId, {
          audio: buffer,
          mimetype: "audio/mpeg",
          ptt: false, // ملف صوتي عادي، مش Voice Note
          fileName: `audio_merged_${Date.now()}.mp3`,
        }, { quoted: msg }));
    });
    await react(sock, msg, "✅");
    return reply(sock, msg, T.done);
  } catch (e) {
    await react(sock, msg, "❌");
    const code = e instanceof MergeError ? e.code : "PROCESS_FAILED";
    if (code === "TOO_FEW") return reply(sock, msg, T.tooFew(svc.status(session).clips));
    if (code === "BUSY") return reply(sock, msg, T.busy);
    if (code === "NOT_ACTIVE") return reply(sock, msg, T.noSession);
    console.error("[audio-merge] finish failed:", e?.message || e);
    return reply(sock, msg, T.generic);
  }
}

const HANDLERS = { start: cmdStart, status: cmdStatus, cancel: cmdCancel, finish: cmdFinish };

/**
 * Hook للرسائل اللي مش أوامر (handlers/passiveHooks.js بيناديه): لو صاحب الرسالة عنده جلسة دمج في
 * نفس المحادثة والرسالة فيها صوت، بتتضاف للجلسة. الجلسات مفصولة بالمحادثة + المرسِل (+ الحساب لأن كل
 * حساب بيشتغل في عملية وفولدر لوحده).
 */
async function onMessage({ sock, msg, sender }) {
  const svc = getService();
  if (!svc.hasSessions()) return;                  // الحالة العادية: مفيش أي جلسة -> خروج فوري
  if (isBotEcho(msg)) return;
  const ref = extractAudioRef(msg.message);
  if (!ref) return;
  const session = svc.findSession(msg.key.remoteJid, senderIds(sender || msg.sender, msg));
  if (!session) return;                            // الصوت ده مش بتاع حد عنده جلسة هنا
  const added = await addAndReport({ sock, msg, session, ref, sourceId: msg.key.id });
  await added?.finish();
}

export const AstaPlugin = {
  command: ["دمج_صوت", "دمجصوت", "حالة_الدمج", "إلغاء_الدمج", "الغاء_الدمج", "إنهاء_الدمج", "انهاء_الدمج"],
  description: "دمج عدة رسائل صوتية أو ملفات صوتية في ملف MP3 واحد",
  usage: "رد على فويس بـ دمج_صوت ← ابعت باقي المقاطع ← إنهاء_الدمج (حالة_الدمج / إلغاء_الدمج)",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  cooldown: 1000,
  onMessage,
};

export default {
  AstaPlugin,

  async execute({ sock, msg, args, BIDS, sender }) {
    const action = ACTIONS.get(normAr(msg.command));
    if (!action) return reply(sock, msg, T.needReply(usedPrefix(msg)));
    try {
      return await HANDLERS[action]({ sock, msg, args, BIDS, sender });
    } catch (e) {
      console.error("[audio-merge]", e?.stack || e);
      return reply(sock, msg, T.generic).catch(() => {});
    }
  },
};
