import permissions from "../../handlers/permissions.js";
import { normAr } from "../../utils/astaText.js";
import { getFajr, handleBarePrivatePrayer } from "../../core/fajr/index.js";
import { digitsOf, kindOf } from "../../core/fajr/registry.js";
import { helpText, settingsText, methodsText, LINE } from "../../core/fajr/texts.js";
import { METHOD_NAMES_AR, AI_PROVIDERS, normalizeMotivationTimes } from "../../core/fajr/store.js";
import { isDateKey } from "../../core/fajr/time.js";

export const AstaPlugin = {
  command: ["حملة", "فجر", "حملة_الفجر", "صليت"],
  description: "حملة صلاة الفجر: تسجيل ذاتي وتقارير وإحصائيات ومساعد ذكاء اصطناعي",
  usage: "حملة الفجر مساعدة",
  category: "جروب",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  hidden: true,
  fajr: true,
  cooldown: 1500,
  claimsText,
  onText,
};

function claimsText({ isGroup, text, msg }) {
  if (isGroup || msg?.key?.fromMe) return false;
  return normAr(String(text || "").trim()) === "صليت";
}

async function onText({ sock, msg, sender }) {
  const identity = senderIdentity({ sender, key: msg.key });
  await handleBarePrivatePrayer({ sock, msg, identity: { ...identity, name: msg.pushName } });
}

const DEV_SUBS = new Set(["تشغيل", "ايقاف", "تعيين", "ضبط", "الموقع", "طريقة", "اعدادات", "اعداد"]);
const MEMBER_SUBS = new Set(["ذكاء", "الحالة", "حالة", "تقرير", "احصائيات", "المتصدرين", "اسبوعي", "شهري", "تحليل", "سجل", "مساعدة", "سؤال"]);
const ON = new Set(["تشغيل", "on", "1", "فتح"]);
const OFF = new Set(["ايقاف", "off", "0", "قفل"]);

function senderIdentity(msg) {
  const s = msg.sender || {};
  const pn = kindOf(s.pn) === "pn" ? digitsOf(s.pn) : "";
  const lidSource = [s.lid, msg.key?.participant].find((j) => kindOf(j) === "lid");
  const lid = lidSource ? digitsOf(lidSource) : "";
  return { pn, lid };
}

function targetIdentity(msg) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo || {};
  const jid = (ctx.mentionedJid && ctx.mentionedJid[0]) || ctx.participant;
  const kind = kindOf(jid);
  if (!kind) return null;
  return kind === "lid" ? { pn: "", lid: digitsOf(jid) } : { pn: digitsOf(jid), lid: "" };
}

function isDeveloperMsg(msg) {
  return msg.isHardcodedOwner === true || (Number.isInteger(msg.senderLevel) && msg.senderLevel >= permissions.LEVELS.DEVELOPER);
}

async function send(sock, chatId, msg, text, mentions) {
  const content = { text };
  if (mentions && mentions.length) content.mentions = mentions;
  return sock.sendMessage(chatId, content, { quoted: msg });
}

async function sendParts(sock, chatId, msg, parts, svc) {
  for (let i = 0; i < parts.length; i++) {
    await send(sock, chatId, i === 0 ? msg : null, parts[i].text, parts[i].mentions);
    if (i < parts.length - 1 && svc.sendDelayMs) await svc.sleep(svc.sendDelayMs);
  }
}

function parseDate(token) {
  if (!token) return { ok: true, date: null };
  return isDateKey(token) ? { ok: true, date: token } : { ok: false };
}

export async function execute({ sock, msg, args }) {
  const svc = getFajr();
  const chatId = msg.key.remoteJid;
  const isGroup = chatId.endsWith("@g.us");
  const rest = [...args];
  const cmd = String(msg.command || "").toLowerCase();
  const quick = cmd === "صليت";
  if (cmd === "حملة") {
    const first = normAr(rest.shift());
    if (first !== "الفجر" && first !== "فجر") return;
  }
  const sub = quick ? "تسجيل" : normAr(rest.shift());
  const isDev = isDeveloperMsg(msg);
  const actor = msg.sender?.pn || msg.sender?.lid || "unknown";
  const settings = svc.settings();

  if (sub === "تسجيل") {
    if (!isGroup) {
      await svc.handlePrivateRegistration({ sock, msg, identity: { ...senderIdentity(msg), name: msg.pushName } });
      return;
    }
    if (chatId !== settings.campaignGroup) return;
    await svc.handleCommandRegistration({ sock, msg, chatId });
    return;
  }

  const known = DEV_SUBS.has(sub) || MEMBER_SUBS.has(sub);
  if (!sub || !known) {
    if (isDev || (isGroup && chatId === settings.adminGroup)) {
      await send(sock, chatId, msg, helpText({ isDeveloper: isDev }));
    }
    return;
  }

  if (DEV_SUBS.has(sub) || (sub === "تحليل" && normAr(rest[0]) === "اقتراحات")) {
    if (!isDev) {
      svc.logAdmin({ actor, op: `denied:${sub}`, ok: false });
      return;
    }
  } else {
    let allowed = isDev;
    if (!allowed && isGroup && chatId === settings.adminGroup) allowed = true;
    if (!allowed && !isGroup) allowed = await svc.isAdminMember(senderIdentity(msg));
    if (!allowed) {
      svc.logAdmin({ actor, op: `denied:${sub}`, ok: false });
      return;
    }
  }

  switch (sub) {
    case "مساعدة":
      return send(sock, chatId, msg, helpText({ isDeveloper: isDev }));
    case "تشغيل":
      return handleEnable(svc, sock, chatId, msg, actor);
    case "ايقاف": {
      const r = await svc.disable({ actor });
      return send(sock, chatId, msg, r.closed.length ? "⛔ تم إيقاف حملة الفجر وإغلاق التسجيل الجاري، وسيُرسل تقرير اليوم." : "⛔ تم إيقاف حملة الفجر.");
    }
    case "تعيين":
      return handleAssign(svc, sock, chatId, msg, isGroup, normAr(rest[0]), actor);
    case "الموقع":
      return handleLocation(svc, sock, chatId, msg, rest, actor);
    case "طريقة":
      return handleMethod(svc, sock, chatId, msg, rest, actor);
    case "اعدادات":
    case "اعداد":
      return handleAi(svc, sock, chatId, msg, rest, actor);
    case "ضبط":
      return handleTune(svc, sock, chatId, msg, rest, actor);
    case "الحالة":
    case "حالة":
      return send(sock, chatId, msg, svc.renderStatus());
    case "تقرير":
      return handleReport(svc, sock, chatId, msg, rest);
    case "احصائيات":
      return handleStats(svc, sock, chatId, msg);
    case "المتصدرين":
      return sendParts(sock, chatId, msg, svc.renderLeadersParts(), svc);
    case "اسبوعي":
    case "شهري": {
      const latest = svc.latestCampaignDate();
      if (!latest) return send(sock, chatId, msg, "ℹ️ لا توجد أيام حملة مسجّلة بعد.");
      return sendParts(sock, chatId, msg, svc.renderPeriodParts(sub === "اسبوعي" ? "weekly" : "monthly", latest), svc);
    }
    case "سجل":
      return send(sock, chatId, msg, svc.renderHistoryText());
    case "ذكاء":
      return handleMotivation(svc, sock, chatId, msg, rest, actor);
    case "تحليل":
      return handleAnalysis(svc, sock, chatId, msg, rest, actor, isDev);
    case "سؤال":
      return handleAsk(svc, sock, chatId, msg, rest, actor);
    default:
      return undefined;
  }
}

const clockText = (ts) => new Date(ts).toLocaleString("en-GB", { timeZone: "Africa/Cairo", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

async function handleMotivation(svc, sock, chatId, msg, rest, actor) {
  const eng = svc.motivation;
  const word = normAr(rest[0]);
  if (!word || word === "حالة" || word === "الحالة") {
    const st = eng.status();
    const ai = svc.ai.status();
    return send(sock, chatId, msg, [
      "🤖 *رسائل Asta Fajr AI التحفيزية*",
      LINE,
      `الحالة: ${st.halted ? "⛔ متوقفة بسبب أخطاء متكررة" : st.effective ? "✅ مفعّلة" : "⏸️ متوقفة"}`,
      `المواعيد: ${st.times.join(" - ")} (توقيت القاهرة)`,
      `الرسالة القادمة: ${st.next ? `${st.next.date} ${st.next.clock}` : "لا يوجد"}`,
      `آخر إرسال ناجح: ${st.lastSuccessAt ? clockText(st.lastSuccessAt) : "لم يحدث بعد"}`,
      `ردود اليوم: ${st.repliesToday} من ${st.replyLimit}`,
      `اتصال المزود: ${ai.configured ? (ai.paused ? "متوقف مؤقتًا" : "جاهز") : "المفتاح غير موجود"}`,
      ...(st.halted ? [`سبب التوقف: ${st.halted.reason}`] : []),
      "",
      "{prefix}حملة الفجر ذكاء تشغيل|ايقاف",
      "{prefix}حملة الفجر ذكاء مواعيد [10:00 15:00 20:00]",
      "{prefix}حملة الفجر ذكاء معاينة",
      "{prefix}حملة الفجر ذكاء تجربة",
      "{prefix}حملة الفجر ذكاء سجل",
      "{prefix}حملة الفجر ذكاء اخطاء",
      "{prefix}حملة الفجر ذكاء تفعيل",
    ].join("\n"));
  }
  if (ON.has(word) || OFF.has(word)) {
    eng.setEnabled(ON.has(word));
    svc.logAdmin({ actor, op: `motivation:${ON.has(word) ? "on" : "off"}` });
    return send(sock, chatId, msg, ON.has(word) ? "✅ تم تشغيل الرسائل التحفيزية اليومية." : "⛔ تم إيقاف الرسائل التحفيزية اليومية.");
  }
  if (word === "مواعيد") {
    const st = eng.status();
    if (!rest[1]) return send(sock, chatId, msg, `🕒 *مواعيد الرسائل التحفيزية*\n${LINE}\n${st.times.map((t, i) => `${i + 1}) ${t}`).join("\n")}\n\nللتعديل: {prefix}حملة الفجر ذكاء مواعيد 10:00 15:00 20:00`);
    const times = normalizeMotivationTimes(rest.slice(1, 4).map((t) => String(t).replace(/^(\d):/, "0$1:")));
    if (!times || rest.length !== 4) return send(sock, chatId, msg, "❌ اكتب ثلاثة مواعيد مختلفة بصيغة HH:MM بتوقيت القاهرة. مثال: {prefix}حملة الفجر ذكاء مواعيد 10:00 15:00 20:00");
    eng.setTimes(times);
    svc.logAdmin({ actor, op: `motivation:times:${times.join(",")}` });
    return send(sock, chatId, msg, `✅ تم ضبط المواعيد: ${times.join(" - ")}`);
  }
  if (word === "معاينة") {
    const r = await eng.preview();
    return send(sock, chatId, msg, `👁️ *معاينة الرسالة القادمة (${r.slot.clock})*\n${LINE}\n${r.text}\n\n_لم تُرسل إلى الجروب${r.source === "fallback" ? "، والذكاء الاصطناعي غير متاح فهذا نص احتياطي" : ""}._`);
  }
  if (word === "تجربة" || word === "اختبار") {
    const r = await eng.test();
    if (!r.ok) return send(sock, chatId, msg, `⚠️ تعذر اختبار الذكاء الاصطناعي (${r.reason}${r.detail ? ` - ${r.detail}` : ""}).`);
    return send(sock, chatId, msg, `🧪 *رسالة تجريبية*\n${LINE}\n${r.text}\n\n_أُرسلت هنا فقط ولم تصل إلى جروب الحملة._`);
  }
  if (word === "سجل") {
    const rows = eng.historyRows(8);
    if (!rows.length) return send(sock, chatId, msg, "ℹ️ لم يُرسل الذكاء الاصطناعي أي رسالة بعد.");
    const lines = rows.map((r) => `• ${clockText(r.at)} (${r.slot === "reply" ? "رد" : r.slot}) ${r.status === "unknown" ? "❔ غير مؤكد" : (r.text || "").slice(0, 90)}`);
    return send(sock, chatId, msg, `🗒️ *آخر رسائل الذكاء الاصطناعي*\n${LINE}\n${lines.join("\n")}`);
  }
  if (word === "اخطاء") {
    const rows = eng.errorRows(8);
    if (!rows.length) return send(sock, chatId, msg, "✅ لا توجد أخطاء مسجلة.");
    return send(sock, chatId, msg, `⚠️ *آخر الأخطاء*\n${LINE}\n${rows.map((r) => `• ${clockText(r.at)} ${r.reason}`).join("\n")}`);
  }
  if (word === "تفعيل" || word === "استئناف") {
    eng.resume();
    svc.logAdmin({ actor, op: "motivation:resume" });
    return send(sock, chatId, msg, "✅ تمت إعادة تفعيل الذكاء الاصطناعي وتصفير عداد الأخطاء.");
  }
  return send(sock, chatId, msg, "❌ أمر غير معروف. اكتب: {prefix}حملة الفجر ذكاء");
}

async function handleEnable(svc, sock, chatId, msg, actor) {
  const r = svc.enable({ actor });
  if (r.ok) return send(sock, chatId, msg, "✅ تم تشغيل حملة الفجر. ستعمل يوميًا تلقائيًا: فتح التسجيل عند الفجر وإغلاقه عند الشروق ثم إرسال التقرير.");
  if (r.error === "same_group") return send(sock, chatId, msg, "❌ جروب الحملة وجروب الإدارة يجب أن يكونا مختلفين.");
  if (r.error === "missing") return send(sock, chatId, msg, `❌ لا يمكن التشغيل قبل تحديد: ${r.missing.join(" و")}.`);
  return send(sock, chatId, msg, "❌ إحداثيات الموقع غير صالحة.");
}

async function handleAssign(svc, sock, chatId, msg, isGroup, what, actor) {
  const kind = what === "الجروب" ? "campaign" : what === "الادمن" ? "admin" : null;
  if (!kind) return send(sock, chatId, msg, "❌ الاستخدام: {prefix}حملة الفجر تعيين الجروب  أو  {prefix}حملة الفجر تعيين الادمن (داخل الجروب المطلوب).");
  if (!isGroup) return send(sock, chatId, msg, "❌ نفّذ هذا الأمر داخل الجروب المطلوب تعيينه.");
  const r = svc.setGroup(kind, chatId, { actor });
  if (r.ok) return send(sock, chatId, msg, kind === "campaign" ? "✅ تم تعيين هذا الجروب كجروب حملة الفجر." : "✅ تم تعيين هذا الجروب كجروب إدارة حملة الفجر.");
  if (r.error === "same_group") return send(sock, chatId, msg, "❌ هذا الجروب معيّن بالفعل للدور الآخر، اختر جروبًا مختلفًا.");
  return send(sock, chatId, msg, "❌ تعذر تعيين الجروب.");
}

async function handleLocation(svc, sock, chatId, msg, rest, actor) {
  if (!rest.length) {
    const s = svc.settings();
    return send(sock, chatId, msg, `📍 *الموقع الحالي*\n${LINE}\n${s.location.name}\n🧭 ${s.location.latitude}, ${s.location.longitude}\n🕰️ ${s.location.timezone}\n\nللتغيير: حملة الفجر الموقع <خط_العرض> <خط_الطول> [الاسم]\nللرجوع للافتراضي: حملة الفجر الموقع افتراضي`);
  }
  if (normAr(rest[0]) === "افتراضي") {
    svc.resetLocation({ actor });
    return send(sock, chatId, msg, "✅ تمت إعادة الموقع إلى القيمة الافتراضية.");
  }
  const lat = Number(rest[0]);
  const lon = Number(rest[1]);
  const r = svc.setLocation({ latitude: lat, longitude: lon, name: rest.slice(2).join(" ") }, { actor });
  if (!r.ok) return send(sock, chatId, msg, "❌ إحداثيات غير صالحة. مثال: {prefix}حملة الفجر الموقع 30.7144 31.2392");
  return send(sock, chatId, msg, "✅ تم تحديث الموقع وسيتم جلب المواقيت من جديد.");
}

async function handleMethod(svc, sock, chatId, msg, rest, actor) {
  const args = normAr(rest[0]) === "الحساب" ? rest.slice(1) : rest;
  if (!args.length) return send(sock, chatId, msg, methodsText(svc.settings()));
  const n = Number(args[0]);
  const r = svc.setMethod(n, { actor });
  if (!r.ok) return send(sock, chatId, msg, "❌ رقم الطريقة غير صحيح.\n\n" + methodsText(svc.settings()));
  return send(sock, chatId, msg, `✅ تم ضبط طريقة الحساب: ${n} - ${METHOD_NAMES_AR[n]}`);
}

async function handleAi(svc, sock, chatId, msg, rest, actor) {
  const args = normAr(rest[0]) === "ai" ? rest.slice(1) : rest;
  const status = svc.ai.status();
  const word = normAr(args[0]);
  if (!word) {
    return send(
      sock,
      chatId,
      msg,
      [
        "🤖 *إعدادات Asta Fajr AI*",
        LINE,
        `الحالة: ${status.enabled ? "مفعّل" : "متوقف"}`,
        `رسائل جروب الحملة: ${status.groupMessages ? "مفعّلة" : "متوقفة"}`,
        `المزود: ${status.provider}`,
        `الموديل: ${status.model || "غير محدد"}`,
        `المفتاح: ${status.configured ? "موجود" : "غير موجود في ملف .env"}`,
        "",
        "{prefix}حملة الفجر إعدادات AI تشغيل|ايقاف",
        "{prefix}حملة الفجر إعدادات AI رسائل تشغيل|ايقاف",
        `{prefix}حملة الفجر إعدادات AI مزود <${AI_PROVIDERS.join("|")}>`,
        "{prefix}حملة الفجر إعدادات AI موديل <الاسم>",
        "{prefix}حملة الفجر إعدادات AI اختبار",
      ].join("\n")
    );
  }
  if (ON.has(word) || OFF.has(word)) {
    svc.setAi({ enabled: ON.has(word) }, { actor });
    return send(sock, chatId, msg, ON.has(word) ? "✅ تم تفعيل الذكاء الاصطناعي." : "⛔ تم إيقاف الذكاء الاصطناعي، وتبقى الحملة والتقارير تعمل بدونه.");
  }
  if (word === "رسائل") {
    const v = normAr(args[1]);
    if (!ON.has(v) && !OFF.has(v)) return send(sock, chatId, msg, "❌ اكتب: {prefix}حملة الفجر إعدادات AI رسائل تشغيل|ايقاف");
    svc.setAi({ groupMessages: ON.has(v) }, { actor });
    return send(sock, chatId, msg, ON.has(v) ? "✅ تم تفعيل رسائل الذكاء الاصطناعي في جروب الحملة (تذكير قبل الإغلاق ورسالة ختام)." : "⛔ تم إيقاف رسائل الذكاء الاصطناعي في جروب الحملة.");
  }
  if (word === "مزود") {
    const p = String(args[1] || "").toLowerCase();
    if (!AI_PROVIDERS.includes(p)) return send(sock, chatId, msg, `❌ المزودون المتاحون: ${AI_PROVIDERS.join(" - ")}`);
    svc.setAi({ provider: p, model: "" }, { actor });
    return send(sock, chatId, msg, `✅ تم اختيار المزود: ${p}. المفتاح يُقرأ من ملف .env فقط.`);
  }
  if (word === "موديل") {
    const model = args.slice(1).join(" ").trim();
    if (!model || model.length > 80) return send(sock, chatId, msg, "❌ اكتب اسم الموديل.");
    svc.setAi({ model }, { actor });
    return send(sock, chatId, msg, `✅ تم ضبط الموديل: ${model}`);
  }
  if (word === "اختبار") {
    svc.ai.resume();
    const r = await svc.analyze("daily", { actorKey: `test:${actor}` });
    if (r.ok && r.source === "ai") return send(sock, chatId, msg, "✅ الاتصال بمزود الذكاء الاصطناعي يعمل.");
    const detail = svc.ai.status().lastError;
    return send(sock, chatId, msg, `⚠️ تعذر الاتصال بالذكاء الاصطناعي (${r.reason || "no_data"}${detail ? ` - ${detail}` : ""}). الحملة تعمل بدونه بشكل طبيعي.`);
  }
  return send(sock, chatId, msg, "❌ أمر غير معروف. اكتب: {prefix}حملة الفجر إعدادات AI");
}

async function handleTune(svc, sock, chatId, msg, rest, actor) {
  const word = normAr(rest[0]);
  if (!word) return send(sock, chatId, msg, settingsText(svc.settings()));
  if (word === "اسبوعي" || word === "شهري") {
    const v = normAr(rest[1]);
    if (!ON.has(v) && !OFF.has(v)) return send(sock, chatId, msg, "❌ اكتب تشغيل أو ايقاف.");
    svc.setAuto(word === "اسبوعي" ? "weekly" : "monthly", ON.has(v), { actor });
    return send(sock, chatId, msg, "✅ تم الحفظ.");
  }
  if (word === "اعادة_ارسال") {
    const p = parseDate(rest[1]);
    if (!p.ok) return send(sock, chatId, msg, "❌ التاريخ بصيغة YYYY-MM-DD.");
    const date = p.date || svc.latestCampaignDate();
    if (!date) return send(sock, chatId, msg, "ℹ️ لا توجد بيانات.");
    const r = svc.resendDaily(date, { actor });
    return send(sock, chatId, msg, r.ok ? `✅ أُضيف تقرير ${date} إلى قائمة الإرسال.` : "❌ لا توجد بيانات لهذا التاريخ.");
  }
  if (word === "سجل_العمليات") {
    const rows = svc.adminLogTail(10);
    if (!rows.length) return send(sock, chatId, msg, "ℹ️ لا توجد عمليات مسجّلة.");
    const lines = rows.map((r) => `• ${new Date(r.at).toISOString().slice(0, 16).replace("T", " ")} ${r.op} ${r.ok ? "✅" : "🚫"} ${r.actor}`);
    return send(sock, chatId, msg, `🗒️ *آخر العمليات*\n${LINE}\n${lines.join("\n")}`);
  }
  if (word === "اعادة_ضبط") {
    svc.resetSystem({ actor });
    return send(sock, chatId, msg, "✅ تمت إعادة ضبط الإعدادات وحالة الجدولة. بيانات المشاركين محفوظة.");
  }
  if (word === "تصفير") {
    if (normAr(rest[1]) !== "تاكيد") return send(sock, chatId, msg, "⚠️ هذا يمسح كل بيانات الحملة (بعد أخذ نسخة احتياطية). للتأكيد: حملة الفجر ضبط تصفير تأكيد");
    svc.wipeAll({ actor });
    return send(sock, chatId, msg, "✅ تم تصفير بيانات الحملة بعد أخذ نسخة احتياطية.");
  }
  return send(sock, chatId, msg, settingsText(svc.settings()));
}

async function handleReport(svc, sock, chatId, msg, rest) {
  const p = parseDate(rest[0]);
  if (!p.ok) return send(sock, chatId, msg, "❌ التاريخ بصيغة YYYY-MM-DD.");
  const date = p.date || svc.latestCampaignDate();
  if (!date) return send(sock, chatId, msg, "ℹ️ لا توجد أيام حملة مسجّلة بعد.");
  return sendParts(sock, chatId, msg, svc.renderDailyParts(date, { live: false }), svc);
}

async function handleStats(svc, sock, chatId, msg) {
  const target = targetIdentity(msg);
  if (target) {
    const profile = svc.renderProfile([target.pn, target.lid]);
    if (!profile) return send(sock, chatId, msg, "ℹ️ لا توجد بيانات لهذا العضو في الحملة.");
    return send(sock, chatId, msg, profile.text, profile.mentions);
  }
  return sendParts(sock, chatId, msg, svc.renderOverviewParts(), svc);
}

async function handleAnalysis(svc, sock, chatId, msg, rest, actor, isDev) {
  const word = normAr(rest[0]);
  const map = { "": "daily", يوم: "daily", اسبوع: "weekly", شهر: "monthly", اقتراحات: "suggestions" };
  const kind = map[word];
  if (!kind) return send(sock, chatId, msg, "❌ الاستخدام: {prefix}حملة الفجر تحليل [يوم|اسبوع|شهر]");
  if (kind === "suggestions" && !isDev) return undefined;
  const r = await svc.analyze(kind, { actorKey: actor });
  if (!r.ok) {
    if (r.reason === "rate_limited") return send(sock, chatId, msg, "⏳ انتظر قليلًا قبل طلب تحليل جديد.");
    if (r.reason === "no_data") return send(sock, chatId, msg, "ℹ️ لا توجد بيانات كافية للتحليل.");
    return send(sock, chatId, msg, "⚠️ تعذر إنشاء التحليل الآن.");
  }
  const note = r.source === "fallback" ? "\n\n_الذكاء الاصطناعي غير متاح حاليًا، وهذا ملخص مبني على البيانات مباشرة._" : "";
  return send(sock, chatId, msg, `🤖 *Asta Fajr AI*\n${LINE}\n${r.text}${note}`);
}

async function handleAsk(svc, sock, chatId, msg, rest, actor) {
  const question = rest.join(" ").trim();
  if (!question) return send(sock, chatId, msg, "❌ اكتب سؤالك بعد الأمر. مثال: {prefix}حملة الفجر سؤال كيف كان أداء الأسبوع؟");
  const r = await svc.analyze("ask", { actorKey: actor, question });
  if (!r.ok) {
    if (r.reason === "rate_limited") return send(sock, chatId, msg, "⏳ انتظر قليلًا قبل سؤال جديد.");
    if (r.reason === "no_data") return send(sock, chatId, msg, "ℹ️ لا توجد بيانات كافية للإجابة.");
    if (svc.ai.status().paused) return send(sock, chatId, msg, "⚠️ الذكاء الاصطناعي متوقف مؤقتًا بعد تكرار الفشل (10 دقائق). للمطور: حملة الفجر إعدادات AI اختبار لمعرفة السبب.");
    return send(sock, chatId, msg, "⚠️ الذكاء الاصطناعي غير متاح الآن، جرّب لاحقًا.");
  }
  return send(sock, chatId, msg, `🤖 *Asta Fajr AI*\n${LINE}\n${r.text}`);
}

export default { AstaPlugin, execute };
