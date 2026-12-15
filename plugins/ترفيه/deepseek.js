import axios from "axios";
import crypto from "node:crypto";
import { box, splitText, rawArgs, quotedText, normAr } from "../../utils/astaText.js";
import permissions from "../../handlers/permissions.js";
import { request, describeError } from "../../utils/http.js";

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

const limits = () => ({
  idleMs: num("AI_SESSION_IDLE_MIN", 5) * 60_000,
  windowMs: num("AI_SESSION_WINDOW_MIN", 60) * 60_000,
  maxSessions: num("AI_SESSION_MAX_PER_WINDOW", 3),
  maxTurns: num("AI_SESSION_MAX_TURNS", 25),
  historyMessages: num("AI_HISTORY_MESSAGES", 50),
  maxActive: num("AI_MAX_ACTIVE_SESSIONS", 50),
});

const sessions = new Map();
const starts = new Map();

const normalizeId = (jid) => String(jid || "").split("@")[0].split(":")[0];

function senderIds(sender, msg) {
  const fields = msg?.key?.fromMe ? [sender?.pn] : [sender?.pn, sender?.lid];
  return [...new Set(fields.map(normalizeId).filter((id) => id && id !== "undefined"))];
}

const isBotEcho = (msg) => msg?.key?.fromMe === true && /^3EB0[0-9A-F]{16,}$/i.test(String(msg?.key?.id || ""));

function findSession(chatId, ids) {
  for (const session of sessions.values()) {
    if (session.chatId !== chatId) continue;
    if (ids.some((id) => session.ids.has(id))) return session;
  }
  return null;
}

function formatAnswer(text) {
  return String(text || "")
    .replace(/\*\*(.+?)\*\*/gs, "*$1*")
    .replace(/^#{1,6}\s*/gm, "")
    .trim();
}

const minutesText = (ms) => {
  const m = Math.max(1, Math.ceil(ms / 60_000));
  return m === 1 ? "دقيقة" : `${m} دقيقة`;
};

const T = {
  started: "🟢 بدأت جلسة محادثة جديدة. اتكلم معايا عادي من غير ما تكتب بوت.\n\nللإنهاء اكتب: انتهاء أو باي",
  footer: "\n\n_الجلسة شغالة - اكتب «انتهاء» أو «باي» للإنهاء._",
  already: "🟢 الجلسة شغالة بالفعل، اكتب رسالتك عادي.\nللإنهاء اكتب: انتهاء أو باي",
  ended: "🔴 تم إنهاء الجلسة. اكتب {prefix}بوت لو عايز تبدأ جلسة جديدة.",
  bye: "👋 مع السلامة! تم إنهاء الجلسة. اكتب {prefix}بوت لو عايز تبدأ جلسة جديدة.",
  noSession: "ℹ️ مفيش جلسة شغالة معاك دلوقتي. اكتب {prefix}بوت عشان تبدأ جلسة.",
  idle: "⏰ انتهت الجلسة لعدم النشاط. اكتب {prefix}بوت لو عايز تبدأ جلسة جديدة.",
  turnsLimit: "🚫 وصلت الجلسة للحد الأقصى من الرسائل فاتقفلت. اكتب {prefix}بوت لو عايز تبدأ جلسة جديدة.",
  tooLong: () => `❌ الرسالة طويلة (الحد ${MAX_PROMPT_CHARS} حرف).`,
  busy: "🚫 فيه جلسات كتير شغالة دلوقتي، جرّب كمان شوية.",
  limit: (ms) => `🚫 وصلت للحد الأقصى من الجلسات في الفترة دي. تقدر تبدأ جلسة جديدة بعد حوالي ${minutesText(ms)}.`,
  status: (s, l) => `🟢 الجلسة شغالة.\n💬 الرسائل: ${s.turns}/${l.maxTurns}\n⏳ بتقفل تلقائيًا بعد ${minutesText(l.idleMs)} من عدم النشاط.`,
  usage: "🤖 *جلسة محادثة بالذكاء الاصطناعي*\n\n• {prefix}بوت ← تبدأ جلسة (وتقدر تكتب سؤالك معاها)\n• اتكلم عادي وهرد عليك\n• لو رديت على رسالة واكتبت بوت هقراها كأنك بعتها في الجلسة\n• انتهاء أو خروج أو الغاء أو باي أو سلام ← تنهي الجلسة\n• {prefix}جلسة حالة ← حالة الجلسة",
};

// ---- إنهاء الجلسة: قواعد ثابتة (الـ AI مالوش دخل في قفل الجلسة) ----
// بنشيل التكرار (باااااي → باي) وبنطبّع الحروف عشان أي مط في الكلمة يشتغل.
const squash = (s) => String(s || "")
  .replace(/[\u064B-\u065F\u0640]/g, "")
  .replace(/[أإآ]/g, "ا")
  .replace(/ى/g, "ي")
  .replace(/ة/g, "ه")
  .replace(/ؤ/g, "و")
  .replace(/ئ/g, "ي")
  .toLowerCase()
  .replace(/[^\p{L}\p{N}\s]/gu, " ")
  .replace(/(\p{L})\1+/gu, "$1")
  .replace(/\s+/g, " ")
  .trim();

const toSet = (list) => new Set(list.map(squash));

// أوامر إلغاء/إنهاء الجلسة
const END_WORDS = toSet(["انتهاء", "انهاء", "انهي", "انهيها", "خروج", "اخرج", "قفل", "اقفل", "اقفلها", "اغلاق", "اغلق", "ايقاف", "وقف", "الغاء", "الغي", "الغيها", "الغا", "end", "exit", "stop", "quit", "cancel"]);
// كلمات الوداع (لازم تكون الرسالة كلها وداع، عشان «السلام عليكم» متقفلش الجلسة)
const BYE_WORDS = toSet(["سلام", "باي", "باى", "مع السلامه", "في امان الله", "في امان الله", "سلام عليكم ورحمه الله", "bye", "bye bye", "goodbye", "good bye", "bai", "see you", "tc"]);
// كلمات زيادة مسموحة حوالين الأمر (الغي الجلسة / طيب باي يا بوت ...)
const FILLER = toSet(["الجلسه", "جلسه", "الشات", "المحادثه", "محادثه", "الكلام", "من", "يا", "بوت", "ياض", "باشا", "غالي", "طيب", "خلاص", "يلا", "ok", "okay", "لو", "سمحت", "من فضلك", "فضلك", "please", "plz", "the", "session", "chat", "now", "الان", "دلوقتي", "دلوقت", "بقا", "بقى", "كده"].flatMap((w) => w.split(" ")));

// بترجع "end" لأمر الإلغاء، "bye" للوداع، وإلا null
function endIntent(text) {
  const clean = squash(text);
  if (!clean || clean.length > 60) return null;
  if (END_WORDS.has(clean)) return "end";
  if (BYE_WORDS.has(clean)) return "bye";
  const rest = clean.split(" ").filter((w) => !FILLER.has(w)).join(" ");
  if (!rest) return null;
  if (END_WORDS.has(rest)) return "end";
  if (BYE_WORDS.has(rest)) return "bye";
  // تكرار كلمة الوداع (باي باي / سلام سلام)
  const words = rest.split(" ");
  if (words.length > 1 && words.every((w) => w === words[0]) && BYE_WORDS.has(words[0])) return "bye";
  return null;
}
const NEW_WORDS = new Set(["جديدة", "جديد", "بدء", "بداية", "ابدا", "start", "new"]);
const STATUS_WORDS = new Set(["حالة", "حاله", "status"]);

async function sendText(sock, session, text, quoted) {
  const parts = splitText(text, 4000);
  for (let i = 0; i < parts.length; i++) {
    const header = parts.length > 1 ? `📄 *جزء ${i + 1}/${parts.length}*\n\n` : "";
    try {
      await sock.sendMessage(session.chatId, { text: header + parts[i] }, quoted && i === 0 ? { quoted } : {});
    } catch (e) {
      console.error("[AI-SESSION] send:", e?.message || e);
    }
  }
}

function dropSession(session) {
  if (session.timer) clearTimeout(session.timer);
  session.timer = null;
  session.closed = true;
  if (sessions.get(session.key) === session) sessions.delete(session.key);
}

function armTimer(session) {
  if (session.timer) clearTimeout(session.timer);
  const ms = limits().idleMs;
  session.timer = setTimeout(async () => {
    if (session.closed) return;
    if (session.busy > 0) return armTimer(session);
    dropSession(session);
    await sendText(session.sock, session, T.idle);
  }, ms);
  if (typeof session.timer.unref === "function") session.timer.unref();
}

function startSession({ sock, chatId, ids, isGroup, exempt }) {
  const l = limits();
  const now = Date.now();
  const userKey = ids[0] || "unknown";
  const recent = (starts.get(`${chatId}|${userKey}`) || []).filter((t) => now - t < l.windowMs);
  if (!exempt && recent.length >= l.maxSessions) {
    return { ok: false, reply: T.limit(recent[0] + l.windowMs - now) };
  }
  if (sessions.size >= l.maxActive) return { ok: false, reply: T.busy };
  recent.push(now);
  starts.set(`${chatId}|${userKey}`, recent);
  const session = {
    key: `${chatId}|${userKey}|${now}`,
    chatId,
    isGroup,
    ids: new Set(ids),
    history: [],
    turns: 0,
    busy: 0,
    closed: false,
    timer: null,
    sock,
    queue: Promise.resolve(),
    fresh: true,
  };
  sessions.set(session.key, session);
  armTimer(session);
  return { ok: true, session };
}

async function runTurn(session, content, quotedMsg) {
  const l = limits();
  await sendPresence(session, "composing");
  const messages = [{ role: "system", content: SYSTEM_PROMPT }, ...session.history, { role: "user", content }];
  let result;
  try {
    result = await deepSeekThinking({ messages });
  } catch (e) {
    result = { ok: false, error: describeError(e) };
  }
  await sendPresence(session, "paused");
  if (session.closed) return;
  if (!result.ok || !String(result.answer || "").trim()) {
    await sendText(session.sock, session, `❌ مقدرتش أرد دلوقتي، جرّب تاني.\n${String(result.error || "").slice(0, 300)}`.trim(), quotedMsg);
    return;
  }

  // الـ AI مبيقفلش الجلسة أبدًا - الإنهاء بأوامر المستخدم بس (endIntent).
  // لو الموديل كتب الكود القديم بالغلط بنشيله من الرد.
  const rawAnswer = String(result.answer || "").replace(/\[END_SESSION\]/gi, "").trim();

  const answer = formatAnswer(rawAnswer);
  session.history.push({ role: "user", content }, { role: "assistant", content: answer });
  while (session.history.length > l.historyMessages) session.history.splice(0, 2);
  session.turns += 1;

  // إضافة كلمة "الرد:" في كل رسالة
  let out = `الرد:\n${answer}`;
  if (session.fresh) {
    out += T.footer;
    session.fresh = false;
  }
  await sendText(session.sock, session, out, session.isGroup ? quotedMsg : null);

  if (session.turns >= l.maxTurns) {
    dropSession(session);
    await sendText(session.sock, session, T.turnsLimit);
    return;
  }
  armTimer(session);
}

async function sendPresence(session, state) {
  try {
    await session.sock.sendPresenceUpdate?.(state, session.chatId);
  } catch {
  }
}

function enqueue(session, content, msg) {
  session.busy += 1;
  armTimer(session);
  session.queue = session.queue
    .then(() => (session.closed ? null : runTurn(session, content, msg)))
    .catch((e) => console.error("[AI-SESSION]", e?.message || e))
    .finally(() => {
      session.busy -= 1;
    });
  return session.queue;
}

function composeContent(typed, quoted) {
  if (typed && quoted) return `[رسالة مقتبسة]\n${quoted}\n\n[رسالتي]\n${typed}`;
  return typed || quoted || "";
}

function quotedFor(session, msg) {
  const quoted = quotedText(msg);
  if (!quoted) return "";
  const probe = quoted.slice(0, 80);
  return session.history.some((m) => m.content.includes(probe)) ? "" : quoted;
}

function claimsText({ msg, sender, chatId }) {
  if (!sessions.size) return false;
  if (isBotEcho(msg)) return false;
  return Boolean(findSession(chatId, senderIds(sender || msg.sender, msg)));
}

async function onText({ sock, msg, sender, chatId, text }) {
  const session = findSession(chatId, senderIds(sender || msg.sender, msg));
  if (!session) return;
  session.sock = sock;

  // إنهاء الجلسة عند أمر إلغاء أو وداع (باي / سلام / باااي / سلاااام ...)
  const intent = endIntent(text);
  if (intent) {
    dropSession(session);
    return sendText(sock, session, intent === "bye" ? T.bye : T.ended, msg);
  }

  if (text.length > MAX_PROMPT_CHARS) return sendText(sock, session, T.tooLong(), msg);
  const quoted = quotedFor(session, msg);
  return enqueue(session, composeContent(text, quoted), msg);
}

export const AstaPlugin = {
  command: ["ai", "بوت", "جلسة"],
  description: "ذكاء اصطناعي بجلسة محادثة مستمرة ({prefix}بوت لبدء الجلسة، انتهاء أو باي للإنهاء)",
  usage: "بوت ← ثم اتكلم عادي | انتهاء / باي",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  cooldown: 1500,
  claimsText,
  onText,
};

const BASE = "https://notegpt.io";
const UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36";
const MAX_PROMPT_CHARS = 2000;

const THINKING_ON = /^(1|on|true|yes)$/i.test(String(process.env.DEEPSEEK_THINKING || ""));

const SYSTEM_PROMPT = `أنت مساعد ذكاء اصطناعي داخل واتساب وبتتكلم مع المستخدم في محادثة مستمرة. رد بنفس لغة ولهجة المستخدم، بأسلوب طبيعي ومختصر زي أي شات، وخد بالك من سياق الكلام اللي فات. متستخدمش عناوين ولا تنسيق ماركداون ثقيل.
متحاولش تنهي المحادثة بنفسك ومتكتبش أي أكواد خاصة؛ المستخدم هو اللي بيقفل الجلسة.`;

function toMessages(input) {
  if (typeof input === "string") return [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: input }];
  return Array.isArray(input?.messages) ? input.messages : [{ role: "user", content: String(input || "") }];
}

function flattenInput(input) {
  if (typeof input === "string") return input;
  const list = toMessages(input);
  const lines = [];
  for (const m of list) {
    if (m.role === "system") lines.unshift(m.content);
    else lines.push(`${m.role === "user" ? "المستخدم" : "المساعد"}: ${m.content}`);
  }
  lines.push("المساعد:");
  return lines.join("\n");
}

const uuid = () => crypto.randomUUID();
const randomNumber = (len = 10) => Array.from({ length: len }, () => Math.floor(Math.random() * 10)).join("");
const makeSboxGuid = () => Buffer.from(`${Math.floor(Date.now() / 1000)}|762|${randomNumber(9)}`).toString("base64");

function makeCookieHeader() {
  const now = Math.floor(Date.now() / 1000);
  return [
    `_ga_PFX3BRW5RQ=GS2.1.s${now}$o1$g0$t${now}$j60$l0$h${randomNumber(9)}`,
    `_ga=GA1.2.${randomNumber(9)}.${now}`,
    `_gid=GA1.2.${randomNumber(9)}.${now}`,
    `_gat_gtag_UA_252982427_14=1`,
    `sbox-guid=${encodeURIComponent(makeSboxGuid())}`,
    `anonymous_user_id=${uuid()}`,
  ].join("; ");
}

export function parseSSE(rawBody) {
  let answer = "";
  let reasoning = "";
  for (const line of String(rawBody).split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean.startsWith("data:")) continue;
    const raw = clean.replace(/^data:\s*/, "").trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      const json = JSON.parse(raw);
      if (json.reasoning) reasoning += json.reasoning;
      if (json.text) answer += json.text;
      if (json.done) break;
    } catch { /* سطر غير JSON - تجاهله */ }
  }
  return { answer, reasoning };
}

async function noteGptThinking(input) {
  const prompt = flattenInput(input);
  const conversationId = uuid();
  const payload = {
    message: prompt,
    language: "auto",
    model: process.env.DEEPSEEK_MODEL || "deepseek-flash",
    tone: "default",
    length: "moderate",
    conversation_id: conversationId,
    image_urls: [],
    history_messages: [],
    chat_mode: "deep_think",
  };

  const res = await axios.post(`${BASE}/api/v2/chat/stream`, JSON.stringify(payload), {
    timeout: 120_000,
    responseType: "stream",
    validateStatus: () => true,
    headers: {
      "sec-ch-ua-platform": `"Android"`,
      "User-Agent": UA,
      "sec-ch-ua": `"Google Chrome";v="147", "Not.A/Brand";v="8", "Chromium";v="147"`,
      "Content-Type": "application/json",
      "sec-ch-ua-mobile": "?1",
      Accept: "*/*",
      Origin: BASE,
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
      Referer: `${BASE}/chat-deepseek`,
      "Accept-Language": "ar,en;q=0.9",
      Cookie: makeCookieHeader(),
    },
  });

  let rawBody = "";
  res.data.setEncoding("utf8");
  res.data.on("data", (chunk) => { rawBody += chunk; });

  return await new Promise((resolve) => {
    res.data.on("end", () => {
      const parsed = parseSSE(rawBody);
      resolve({ ok: Boolean(parsed.answer || parsed.reasoning), ...parsed });
    });
    res.data.on("error", (error) => resolve({ ok: false, answer: "", reasoning: "", error: error.message }));
  });
}

async function officialDeepSeek(input) {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error("DEEPSEEK_API_KEY غير مضبوط");
  const base = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/+$/, "");
  const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";
  const call = (extra) => request(`${base}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: toMessages(input), stream: false, ...extra }),
    timeoutMs: 120_000,
  });

  let data;
  if (THINKING_ON) {
    try {
      ({ data } = await call({ thinking: { type: "enabled" }, reasoning_effort: "high" }));
    } catch (e) {
      if (e?.status !== 400 && e?.status !== 422) throw e;
      ({ data } = await call({}));
    }
  } else {
    ({ data } = await call({}));
  }
  const msg = data?.choices?.[0]?.message || {};
  const answer = String(msg.content || "").trim();
  const reasoning = String(msg.reasoning_content || "").trim();
  if (!answer && !reasoning) throw new Error("رد فارغ من الـAPI");
  return { ok: true, answer, reasoning };
}

async function pollinationsText(input) {
  const key = process.env.POLLINATIONS_API_KEY;
  const base = "https://gen.pollinations.ai";
  const headers = { "Content-Type": "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  const endpoint = key ? `${base}/v1/chat/completions` : "https://text.pollinations.ai/openai";
  const { data } = await request(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "openai", messages: toMessages(input) }),
    timeoutMs: 60_000,
  });
  const msg = data?.choices?.[0]?.message || {};
  const answer = String(msg.content || "").trim();
  if (!answer) throw new Error("رد فارغ من Pollinations");
  return { ok: true, answer, reasoning: String(msg.reasoning_content || "").trim() };
}

async function deepSeekThinking(input) {
  const attempts = [];
  if (process.env.DEEPSEEK_API_KEY) attempts.push(["DeepSeek API", officialDeepSeek]);
  attempts.push(["Pollinations", pollinationsText], ["NoteGPT", async (p) => {
    const r = await noteGptThinking(p);
    if (!r.ok) throw new Error(r.error || `HTTP ${r.status || "?"} (الخدمة رفضت الطلب)`);
    return r;
  }]);

  const errors = [];
  for (const [name, fn] of attempts) {
    try {
      return await fn(input);
    } catch (e) {
      console.error(`[DeepSeek] ${name}:`, e?.message || e);
      errors.push(`• ${name}: ${describeError(e)}`);
    }
  }
  return { ok: false, answer: "", reasoning: "", error: errors.join("\n"), noKey: !process.env.DEEPSEEK_API_KEY };
}

export default {
  AstaPlugin,

  async execute({ sock, msg, args, sender }) {
    const chatId = msg.key.remoteJid;
    const isGroup = chatId.endsWith("@g.us");
    const command = normAr(msg.command);
    const ids = senderIds(sender || msg.sender, msg);
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {});
    let session = findSession(chatId, ids);
    if (session) session.sock = sock;

    if (command === "جلسة") {
      const sub = normAr(args[0] || "");
      const subIntent = endIntent(args.join(" "));
      if (subIntent) {
        if (!session) return reply(T.noSession);
        dropSession(session);
        return reply(subIntent === "bye" ? T.bye : T.ended);
      }
      if (STATUS_WORDS.has(sub)) {
        return reply(session ? T.status(session, limits()) : T.noSession);
      }
      if (NEW_WORDS.has(sub)) {
        if (session) dropSession(session);
        session = null;
      } else if (!sub) {
        return reply(session ? T.status(session, limits()) : T.usage);
      } else {
        return reply(T.usage);
      }
      const exempt = msg.key.fromMe === true || permissions.isOwner({ pn: sender?.pn, lid: sender?.lid });
      const started = startSession({ sock, chatId, ids, isGroup, exempt });
      if (!started.ok) return reply(started.reply);
      started.session.fresh = false;
      return reply(T.started);
    }

    const typed = rawArgs(msg);
    const quoted = quotedText(msg);
    const content = composeContent(typed, quoted);

    if (content.length > MAX_PROMPT_CHARS) return reply(T.tooLong());

    if (session) {
      if (!content) return reply(T.already);
      // لو كتب "بوت انتهاء" أو "بوت باي" أثناء الجلسة برضو ينهيها
      const intent = endIntent(content);
      if (intent) {
        dropSession(session);
        return reply(intent === "bye" ? T.bye : T.ended);
      }
      await react("⏳");
      return enqueue(session, content, msg);
    }

    const exempt = msg.key.fromMe === true || permissions.isOwner({ pn: sender?.pn, lid: sender?.lid });
    const started = startSession({ sock, chatId, ids, isGroup, exempt });
    if (!started.ok) return reply(started.reply);
    session = started.session;

    if (!content) {
      session.fresh = false;
      return reply(T.started);
    }
    await react("⏳");
    return enqueue(session, content, msg);
  },
};
