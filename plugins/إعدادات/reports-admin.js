import { listReports, getReport, updateReport, listReportIds } from "../../dashboard/lib/reports-store.js";
import { SOURCE_LABELS, TYPE_LABELS, STATUS_LABELS, formatTime, reporterOf, isValidGroupJid } from "../../core/reports/forwarder.js";
import { getDevGroupJid } from "../../core/devGroup.js";
import { deleteReport } from "../../dashboard/lib/reports-store.js";
import { openView, view, paged, pager } from "../../core/buttons/view.js";

export const AstaPlugin = {
  command: ["بلاغات"],
  description: "عرض كل البلاغات الموجودة في الداشبورد (للمطور فقط)",
  usage: "بلاغات [ مفتوحة | جاري | تم | مغلقة | كلمة_سر ] | بلاغات <رقم البلاغ> | بلاغات حالة <رقم> <حالة> | بلاغات جروب",
  category: "إعدادات",
  group: false,
  prv: false,
  elite: "off",
  lock: "off",
  dev: "on",
  asta: "on",
};

const PAGE_CHARS = 3000;

const STATUS_WORDS = {
  "مفتوحة": "open", "مفتوح": "open", "جديدة": "open", "open": "open",
  "جاري": "in_progress", "جارية": "in_progress", "in_progress": "in_progress",
  "تم": "resolved", "محلولة": "resolved", "resolved": "resolved",
  "مغلقة": "closed", "مغلق": "closed", "closed": "closed",
};

const shortId = (id) => String(id).slice(-8);

export function oneLine(report, index) {
  const text = String(report.message || (report.type === "password" ? `طلب استعادة كلمة سر: ${report.username}` : "")).replace(/\s+/g, " ").slice(0, 70);
  return `*${index}.* ${STATUS_LABELS[report.status] || report.status} | ${shortId(report.id)}\n   ${TYPE_LABELS[report.type] || report.type} • ${SOURCE_LABELS[report.source] || report.source} • ${formatTime(report.createdAt)}\n   👤 ${reporterOf(report)}\n   ${text}`;
}

export function buildListPages(reports, counts, { filterLabel = "الكل" } = {}) {
  const head = `📋 *البلاغات* (${filterLabel})\nالإجمالي: ${counts.total} | 🟡 ${counts.open} | 🔵 ${counts.in_progress} | 🟢 ${counts.resolved} | ⚫ ${counts.closed}\nالمعروض: ${reports.length}`;
  const foot = "\n\nللتفاصيل: بلاغات <آخر 8 حروف من رقم البلاغ>";
  if (!reports.length) return [`${head}\n\nلا توجد بلاغات.`];
  const pages = [];
  let current = head;
  reports.forEach((r, i) => {
    const block = `\n\n${oneLine(r, i + 1)}`;
    if ((current + block).length > PAGE_CHARS) {
      pages.push(current);
      current = `📋 *البلاغات* (تابع)${block}`;
    } else {
      current += block;
    }
  });
  pages.push(current + foot);
  return pages;
}

export function buildDetail(r) {
  return [
    "📩 *تفاصيل البلاغ*",
    "",
    `🆔 ${r.id}`,
    `الحالة: ${STATUS_LABELS[r.status] || r.status}`,
    `النوع: ${TYPE_LABELS[r.type] || r.type}`,
    `المصدر: ${SOURCE_LABELS[r.source] || r.source}`,
    `من: ${reporterOf(r)}`,
    `الوقت: ${formatTime(r.createdAt)}`,
    r.note ? `ملاحظة: ${r.note}` : null,
    "",
    r.message || (r.type === "password" ? `طلب استعادة كلمة سر للمستخدم ${r.username} - تواصل: ${r.contact}` : ""),
  ].filter((x) => x !== null).join("\n");
}

export function findReport(token) {
  const t = String(token || "").trim();
  if (!t) return null;
  const direct = getReport(t);
  if (direct) return direct;
  const hit = listReportIds().find((id) => id.endsWith(t) || id.slice(-8) === t);
  return hit ? getReport(hit) : null;
}

const FILTERS = [[undefined, "📋 الكل"], ["open", "🟡 المفتوحة"], ["in_progress", "🔵 الجاري"], ["resolved", "🟢 المحلولة"], ["closed", "⚫ المغلقة"]];

const listScreen = (status, page = 0) => async () => {
  const { reports } = listReports({ status, limit: 500 });
  const p = paged(reports, page);
  return {
    title: "📋 البلاغات",
    body: reports.length ? `العدد: ${reports.length} | الصفحة ${p.current + 1} من ${p.total}` : "لا توجد بلاغات.",
    items: p.rows.map((r) => ({
      label: `${STATUS_LABELS[r.status]?.slice(0, 2) || ""} ${String(r.message || r.username || r.id).replace(/\s+/g, " ")}`,
      description: `${reporterOf(r)} • ${formatTime(r.createdAt)}`,
      action: view(detailScreen(r.id)),
    })),
    pager: pager(p.current, p.total, (i) => listScreen(status, i)),
    nav: { back: true, close: true },
  };
};

const detailScreen = (id) => async () => {
  const report = getReport(id);
  if (!report) return { body: "البلاغ اتحذف.", nav: { back: true, close: true } };
  const run = (change, back = false) => ({
    t: "run",
    fn: async ({ sock, msg, session, engine }) => {
      change();
      if (back) session.current = session.stack.pop() || session.current;
      await engine.render(sock, session, { quoted: msg });
    },
  });
  return {
    body: `${buildDetail(report)}\n📞 التواصل: ${report.contact || "غير متوفر"}`,
    items: [
      ["in_progress", "🔵 جاري"], ["resolved", "🟢 تم الحل"], ["closed", "⚫ إغلاق البلاغ"], ["open", "🟡 إعادة فتح"],
    ].filter(([s]) => s !== report.status).map(([s, label]) => ({ label, action: run(() => updateReport(id, { status: s })) }))
      .concat({ label: "🗑 حذف", action: view(async () => ({ body: "تأكيد حذف البلاغ؟", buttons: [{ label: "🗑 تأكيد", action: { t: "run", fn: async ({ sock, msg, session, engine }) => { deleteReport(id); session.stack.pop(); session.current = session.stack.pop() || session.current; await engine.render(sock, session, { quoted: msg }); } } }], nav: { back: true } })) }),
    nav: { back: true, close: true },
  };
};

const menuScreen = async () => {
  const { counts } = listReports({ limit: 1 });
  return {
    title: "🗂 مركز البلاغات",
    body: `الإجمالي: ${counts.total}\n🟡 ${counts.open} | 🔵 ${counts.in_progress} | 🟢 ${counts.resolved} | ⚫ ${counts.closed}`,
    items: FILTERS.map(([status, label]) => ({ label, action: view(listScreen(status)) })),
    nav: { close: true },
  };
};

async function execute({ sock, msg, args }) {
  const chat = msg.key.remoteJid;
  const reply = (text) => sock.sendMessage(chat, { text }, { quoted: msg });
  const first = String(args?.[0] || "").trim();

  if (first === "جروب") {
    if (!chat.endsWith("@g.us")) return reply("اكتب الأمر ده جوه الجروب اللي عايز تستقبل فيه البلاغات.");
    return reply(`🆔 JID الجروب ده:\n${chat}\n\nحطه في ملف .env في DEV_GROUP_JID وأعد تشغيل البوت.\n\nجروب المطور الحالي: ${getDevGroupJid() || "غير محدد"}`);
  }

  if (first === "حالة") {
    const report = findReport(args[1]);
    if (!report) return reply("❌ مفيش بلاغ بالرقم ده.");
    const status = STATUS_WORDS[String(args[2] || "").trim()];
    if (!status) return reply("⚠️ الحالات: مفتوحة | جاري | تم | مغلقة");
    updateReport(report.id, { status });
    return reply(`✅ اتغيرت حالة البلاغ ${shortId(report.id)} إلى ${STATUS_LABELS[status]}`);
  }

  if (first && !STATUS_WORDS[first] && first !== "كلمة_سر") {
    const report = findReport(first);
    if (!report) return reply("❌ مفيش بلاغ بالرقم ده.");
    return reply(buildDetail(report));
  }

  if (!first && (await openView({ sock, msg, build: menuScreen }).catch(() => false))) return;

  const status = STATUS_WORDS[first];
  const type = first === "كلمة_سر" ? "password" : undefined;
  const { reports, counts } = listReports({ status, type, limit: 500 });
  const label = first || "الكل";
  for (const page of buildListPages(reports, counts, { filterLabel: label })) {
    await reply(page);
  }
  if (!isValidGroupJid(getDevGroupJid())) {
    await reply("ℹ️ جروب استقبال البلاغات مش محدد. اكتب \"{prefix}بلاغات جروب\" جوه الجروب وحط الـ JID في DEV_GROUP_JID في ملف .env.");
  }
}

export default { AstaPlugin, execute };
