import {
  formatClockAr,
  formatDateAr,
  formatShortDateAr,
  formatMonthAr,
  dayOfYear,
  weekdayNameAr,
} from "./time.js";
import { digitsOf, mentionJidOf } from "./registry.js";
import { METHOD_NAMES_AR } from "./store.js";

export const REGISTER_LABEL = "🌙 أتممت صلاة الفجر";
export const LINE = "━━━━━━━━━━━━━━━";
export const HONOR_NOTE = "ℹ️ التسجيل إقرار ذاتي قائم على الأمانة، وعدم التسجيل لا يعني بالضرورة عدم الصلاة.";

const REMINDERS = [
  { text: "«إِنَّ قُرْآنَ الْفَجْرِ كَانَ مَشْهُودًا»", source: "الإسراء: 78" },
  { text: "«مَنْ صَلَّى الصُّبْحَ فَهُوَ فِي ذِمَّةِ اللَّهِ»", source: "رواه مسلم" },
  { text: "«رَكْعَتَا الْفَجْرِ خَيْرٌ مِنَ الدُّنْيَا وَمَا فِيهَا»", source: "رواه مسلم" },
  { text: "«مَنْ صَلَّى الْبَرْدَيْنِ دَخَلَ الْجَنَّةَ»", source: "متفق عليه" },
  { text: "«مَنْ صَلَّى الصُّبْحَ فِي جَمَاعَةٍ فَكَأَنَّمَا صَلَّى اللَّيْلَ كُلَّهُ»", source: "رواه مسلم" },
  { text: "«اللَّهُمَّ بَارِكْ لِأُمَّتِي فِي بُكُورِهَا»", source: "رواه أبو داود والترمذي" },
  { text: "«وَأْمُرْ أَهْلَكَ بِالصَّلَاةِ وَاصْطَبِرْ عَلَيْهَا»", source: "طه: 132" },
  { text: "«حَافِظُوا عَلَى الصَّلَوَاتِ وَالصَّلَاةِ الْوُسْطَىٰ وَقُومُوا لِلَّهِ قَانِتِينَ»", source: "البقرة: 238" },
  { text: "«وَاسْتَعِينُوا بِالصَّبْرِ وَالصَّلَاةِ»", source: "البقرة: 45" },
  { text: "«إِنَّ الصَّلَاةَ كَانَتْ عَلَى الْمُؤْمِنِينَ كِتَابًا مَوْقُوتًا»", source: "النساء: 103" },
  { text: "«فَاذْكُرُونِي أَذْكُرْكُمْ»", source: "البقرة: 152" },
  { text: "«إِنَّ الصَّلَاةَ تَنْهَىٰ عَنِ الْفَحْشَاءِ وَالْمُنكَرِ»", source: "العنكبوت: 45" },
  {
    text: "«مَنْ صَلَّى الْفَجْرَ فِي جَمَاعَةٍ ثُمَّ قَعَدَ يَذْكُرُ اللَّهَ حَتَّى تَطْلُعَ الشَّمْسُ ثُمَّ صَلَّى رَكْعَتَيْنِ كَانَتْ لَهُ كَأَجْرِ حَجَّةٍ وَعُمْرَةٍ تَامَّةٍ تَامَّةٍ تَامَّةٍ»",
    source: "رواه الترمذي",
  },
  { text: "أول النهار بركة، فاجعل أوله لله يبارك لك في آخره.", source: "" },
  { text: "خطوة صغيرة إلى المسجد أو سجادة الصلاة في الفجر، تصنع يومًا مختلفًا.", source: "" },
];

const CLOSINGS = [
  "بارك الله في جهودكم وثبّتكم على الطاعة، وأعاننا جميعًا على صلاة الفجر في وقتها.",
  "كل يوم جديد فرصة جديدة؛ نسأل الله أن يعين الجميع على المداومة.",
  "جزاكم الله خيرًا على حرصكم، والمداومة على القليل خير من الانقطاع عن الكثير.",
  "اللهم اجعلنا من المحافظين على الصلاة في أوقاتها، ومن الذين إذا ذُكِّروا تذكروا.",
  "التشجيع بالكلمة الطيبة يصنع فرقًا؛ فلنتواصَ بالخير ونُذكّر بعضنا بلطف.",
  "رحلة الألف ميل تبدأ بخطوة، والفجر بداية كل خطوة صالحة.",
  "نسأل الله أن يكتب لنا ولكم أجر الفجر، وأن يجعل الأيام القادمة أكثر نورًا.",
  "من ثبت على الطاعة وجد أثرها في يومه كله؛ ثبّتنا الله وإياكم.",
  "ليس المهم أن نبدأ بقوة، بل أن نستمر بصدق؛ فبارك الله في استمراركم.",
  "الأخوّة في الله تعين على الطاعة؛ شكرًا لكل من ذكّر غيره وشجّعه.",
];

export function reminderFor(dateKey, offset = 0) {
  return REMINDERS[(dayOfYear(dateKey) + offset) % REMINDERS.length];
}

export function closingFor(dateKey) {
  return CLOSINGS[(dayOfYear(dateKey) * 7 + 3) % CLOSINGS.length];
}

export function reminderLine(r) {
  return r.source ? `${r.text}\n_${r.source}_` : r.text;
}

export function campaignMessage({ dateKey, times, aiLine, stale }) {
  const reminder = reminderFor(dateKey);
  const lines = [
    "🌙 *حملة صلاة الفجر*",
    LINE,
    reminderLine(reminder),
    "",
  ];
  if (aiLine) lines.push(`💬 ${aiLine}`, "");
  lines.push(
    `📅 ${formatDateAr(dateKey)}`,
    `🕌 *الفجر:* ${formatClockAr(times.fajrAt)}`,
    `🌅 *الشروق:* ${formatClockAr(times.sunriseAt)}`,
    LINE,
    "📝 *طريقة التسجيل*",
    `بعد أن تُتمّ صلاتك اضغط على زر «${REGISTER_LABEL}» فتفتح محادثة البوت الخاصة، ثم اضغط إرسال على كلمة «صليت».`
  );
  lines.push(
    "",
    "يُغلق التسجيل تلقائيًا عند الشروق، ويُسمح بتسجيل واحد فقط لكل يوم.",
    "التسجيل صامت ولا تظهر أسماء المسجّلين أثناء التسجيل.",
    ""
  );
  if (stale) lines.push("⚠️ المواقيت من آخر تحديث متاح وقد تختلف بدقائق قليلة.", "");
  lines.push(HONOR_NOTE);
  return {
    text: lines.join("\n"),
    fallbackText: `${lines.join("\n")}\n\nإن لم يظهر الزر: افتح محادثة البوت الخاصة وأرسل كلمة «صليت» وسيُسجَّل حضورك هناك.`,
  };
}

export const REPLY = {
  registered: (dateKey, order) => `✅ تم تسجيلك في حملة صلاة الفجر ليوم ${formatDateAr(dateKey)}.\nبارك الله فيك وتقبّل منك.\n\n${HONOR_NOTE}`,
  duplicate: (dateKey) => `ℹ️ أنت مسجّل بالفعل في حملة اليوم (${formatShortDateAr(dateKey)}). بارك الله فيك.`,
  closed: "⏰ انتهى وقت التسجيل لهذا اليوم، ونسأل الله أن يعينك في الغد.",
  notOpen: "⏳ التسجيل لم يبدأ بعد، يبدأ عند دخول وقت الفجر.",
  stale: "⚠️ هذه الرسالة لحملة سابقة، استخدم رسالة حملة اليوم.",
  unavailable: "⚠️ تعذر التسجيل الآن، حاول مرة أخرى بعد قليل.",
  notMember: "❌ التسجيل متاح لأعضاء جروب الحملة فقط.",
  disabled: "ℹ️ حملة الفجر غير مفعّلة حاليًا.",
};

export function mentionText(member) {
  const jid = mentionJidOf(member);
  return jid ? { jid, tag: `@${digitsOf(jid)}` } : null;
}

function percent(v) {
  return v === null || v === undefined ? "غير متاح" : `${v}%`;
}

export function dailyMainText({ dateKey, times, stats, totalMembers, stale }) {
  const lines = [
    "🌙 *تقرير حملة صلاة الفجر*",
    LINE,
    `📅 *التاريخ:* ${formatDateAr(dateKey)}`,
    `🕌 *الفجر:* ${formatClockAr(times.fajrAt)}`,
    `🌅 *الشروق:* ${formatClockAr(times.sunriseAt)}`,
    LINE,
    `👥 *أعضاء جروب الحملة:* ${Number.isFinite(totalMembers) ? totalMembers : "غير متاح"}`,
    `✅ *سجّلوا:* ${stats.count}`,
    `⏳ *لم يسجّلوا:* ${stats.notRegistered === null ? "غير متاح" : stats.notRegistered}`,
    `📊 *نسبة المشاركة:* ${percent(stats.rate)}`,
    LINE,
  ];
  if (stale) lines.push("⚠️ مواقيت اليوم مأخوذة من آخر تحديث متاح وقد تختلف بدقائق.");
  lines.push(HONOR_NOTE);
  return lines.join("\n");
}

export function chunkMentionLines(header, entries, { perMessage = 35, maxChars = 3200 } = {}) {
  const parts = [];
  let current = [];
  let mentions = [];
  let size = 0;
  const flush = () => {
    if (!current.length) return;
    parts.push({ lines: current, mentions });
    current = [];
    mentions = [];
    size = 0;
  };
  for (const entry of entries) {
    const len = entry.line.length + 1;
    if (current.length >= perMessage || (size + len > maxChars && current.length)) flush();
    current.push(entry.line);
    if (entry.jid) mentions.push(entry.jid);
    size += len;
  }
  flush();
  const total = parts.length;
  return parts.map((p, i) => ({
    text: `${header}${total > 1 ? ` (${i + 1}/${total})` : ""}\n${LINE}\n${p.lines.join("\n")}`,
    mentions: [...new Set(p.mentions)],
  }));
}

export function participantsParts({ rows, members, totals }) {
  const entries = rows.map((r, i) => {
    const m = members[r.memberId];
    const mt = m ? mentionText(m) : null;
    const total = totals.get(r.memberId) || 1;
    const who = mt ? mt.tag : "عضو";
    return { line: `${i + 1}. ${who} — ${formatClockAr(r.at)} • ${total} يوم`, jid: mt?.jid || null };
  });
  if (!entries.length) return [{ text: "✅ *المشاركون*\n" + LINE + "\nلا توجد تسجيلات اليوم.", mentions: [] }];
  return chunkMentionLines(`✅ *المشاركون (${entries.length})*`, entries);
}

function rankLines(list, members, render) {
  const entries = [];
  list.forEach((p, i) => {
    const m = members[p.memberId];
    const mt = m ? mentionText(m) : null;
    entries.push({ line: `${i + 1}. ${mt ? mt.tag : "عضو"} — ${render(p)}`, jid: mt?.jid || null });
  });
  return entries;
}

export function leadersText({ leaders, members, firstAt }) {
  const lines = ["🏆 *المتصدرون*", LINE];
  const mentions = [];
  if (leaders.firstToday) {
    const m = members[leaders.firstToday.memberId];
    const mt = m ? mentionText(m) : null;
    lines.push(`🥇 *أول من سجّل اليوم:* ${mt ? mt.tag : "عضو"} (${formatClockAr(firstAt ?? leaders.firstToday.at)})`);
    if (mt) mentions.push(mt.jid);
  }
  const sections = [
    ["🔥 *أعلى سلسلة أيام متتالية*", leaders.longestStreak, (p) => `${p.bestStreak} يوم`],
    ["🎯 *الأكثر انتظامًا (آخر 30 يوم)*", leaders.mostRegular, (p) => `${p.rate}% (${p.windowCount}/${p.windowDays})`],
    ["📌 *عدد التسجيلات*", leaders.counts.slice(0, 10), (p) => `${p.total} يوم`],
  ];
  for (const [title, list, render] of sections) {
    if (!list.length) continue;
    lines.push("", title);
    for (const e of rankLines(list, members, render)) {
      lines.push(e.line);
      if (e.jid) mentions.push(e.jid);
    }
  }
  if (lines.length === 2) lines.push("لا توجد بيانات كافية بعد.");
  return { text: lines.join("\n"), mentions: [...new Set(mentions)] };
}

export function progressText({ body }) {
  return ["⏳ *تذكير حملة الفجر*", LINE, body].join("\n");
}

export function progressFallbackText({ registered, minutesLeft, totalMembers }) {
  const lines = ["⏳ *تذكير حملة الفجر*", LINE, `سجّل حتى الآن ${registered} من المشاركين${totalMembers ? ` من ${totalMembers} عضوًا` : ""}.`, `باقي نحو ${minutesLeft} دقيقة على إغلاق التسجيل عند الشروق.`, `إن أتممت صلاتك ولم تسجّل بعد فاضغط «${REGISTER_LABEL}» أو أرسل للبوت في الخاص: صليت`];
  return lines.join("\n");
}

export function campaignSummaryText({ body }) {
  return ["🤍 *رسالة ختام الحملة*", LINE, body].join("\n");
}

export function endNoticeText(dateKey) {
  return [
    "⏰ *انتهى وقت التسجيل*",
    LINE,
    `طلعت الشمس وأُغلق التسجيل في حملة صلاة الفجر ليوم ${formatDateAr(dateKey)}.`,
    "نسأل الله أن يتقبّل من الجميع وأن يعيننا على الفجر في الغد.",
  ].join("\n");
}

export function campaignEndStatsText({ dateKey, stats, leaders, members }) {
  const lines = ["📊 *إحصائيات حملة اليوم*", LINE];
  const mentions = [];
  lines.push(`✅ *عدد المشاركين:* ${stats.count}`);
  if (stats.totalMembers !== null) lines.push(`👥 *أعضاء الجروب:* ${stats.totalMembers}`);
  if (stats.rate !== null) lines.push(`📈 *نسبة المشاركة:* ${stats.rate}%`);
  if (leaders.firstToday) {
    const m = members[leaders.firstToday.memberId];
    const mt = m ? mentionText(m) : null;
    lines.push(`🥇 *أول من سجّل:* ${mt ? mt.tag : "عضو"} (${formatClockAr(stats.first?.at ?? leaders.firstToday.at)})`);
    if (mt) mentions.push(mt.jid);
  }
  const sections = [
    ["🔥 *أعلى سلسلة أيام متتالية*", leaders.longestStreak.slice(0, 3), (p) => `${p.bestStreak} يوم`],
    ["🎯 *الأكثر انتظامًا (آخر 30 يوم)*", leaders.mostRegular.slice(0, 3), (p) => `${p.rate}% (${p.windowCount}/${p.windowDays})`],
  ];
  for (const [title, list, render] of sections) {
    if (!list.length) continue;
    lines.push("", title);
    for (const e of rankLines(list, members, render)) {
      lines.push(e.line);
      if (e.jid) mentions.push(e.jid);
    }
  }
  if (stats.count === 0) lines.push("", "لم يسجّل أحد اليوم، وغدًا فرصة جديدة بإذن الله.");
  lines.push("", `🤍 ${closingFor(dateKey)}`);
  return { text: lines.join("\n"), mentions: [...new Set(mentions)] };
}

export function closingText(dateKey) {
  return `🤍 *ختام اليوم*\n${LINE}\n${closingFor(dateKey)}`;
}

function arrow(delta) {
  if (delta > 0) return "🔼";
  if (delta < 0) return "🔽";
  return "➖";
}

function signed(n) {
  return n > 0 ? `+${n}` : String(n);
}

export function periodText({ title, summary, compare, lowEngagement, trendLines = [] }) {
  const lines = [`📈 *${title}*`, LINE];
  if (!summary.days) {
    lines.push("لا توجد أيام حملة مسجّلة في هذه الفترة.");
    return lines.join("\n");
  }
  lines.push(
    `📅 الفترة: ${formatShortDateAr(summary.from)} → ${formatShortDateAr(summary.to)}`,
    `🗓️ أيام الحملة: ${summary.days}`,
    `✅ إجمالي التسجيلات: ${summary.total}`,
    `📊 متوسط المشاركة اليومي: ${summary.avgPerDay}`,
    `👤 مشاركون مختلفون: ${summary.unique}`,
    `🆕 مشاركون جدد: ${summary.newcomers}`
  );
  if (summary.best) lines.push(`🌟 أفضل يوم: ${formatShortDateAr(summary.best.date)} (${summary.best.count})`);
  if (summary.worst && summary.days > 1) lines.push(`🌱 أقل يوم: ${formatShortDateAr(summary.worst.date)} (${summary.worst.count})`);
  if (compare) lines.push(`${arrow(compare.delta)} مقارنة بالفترة السابقة: ${signed(compare.delta)} في المتوسط اليومي`);
  if (trendLines.length) lines.push("", ...trendLines);
  if (lowEngagement > 0) lines.push("", `🤝 عدد من يحتاجون إلى تشجيع إضافي (أقل من نصف الأيام): ${lowEngagement}`);
  lines.push("", HONOR_NOTE);
  return lines.join("\n");
}

export function weeklyTrendLines(weekly) {
  if (!weekly.length) return [];
  const lines = ["📉 *تطور الأسابيع*"];
  weekly.forEach((w, i) => {
    const prev = weekly[i - 1];
    const mark = prev ? arrow(w.avg - prev.avg) : "▫️";
    lines.push(`${mark} ${formatShortDateAr(w.weekStart)}: متوسط ${w.avg} (${w.total} تسجيل)`);
  });
  return lines;
}

export function monthlyTrendLines(monthly) {
  if (!monthly.length) return [];
  const lines = ["📉 *تطور الشهور*"];
  monthly.forEach((m, i) => {
    const prev = monthly[i - 1];
    const mark = prev ? arrow(m.avg - prev.avg) : "▫️";
    lines.push(`${mark} ${formatMonthAr(m.monthKey)}: متوسط ${m.avg} (${m.total} تسجيل)`);
  });
  return lines;
}

export function overviewText({ overview, compare }) {
  const lines = ["📊 *إحصائيات حملة الفجر*", LINE];
  if (!overview.campaignDays) {
    lines.push("لا توجد أيام حملة مسجّلة بعد.");
    return lines.join("\n");
  }
  lines.push(
    `🗓️ أيام الحملة: ${overview.campaignDays}`,
    `✅ إجمالي التسجيلات: ${overview.totalRegistrations}`,
    `👤 مشاركون مختلفون: ${overview.uniqueMembers}`,
    `🌟 أفضل يوم: ${formatShortDateAr(overview.bestDay.date)} (${overview.bestDay.count})`,
    `📅 متوسط المشاركة الأسبوعي: ${overview.weeklyAvg} يوميًا`,
    `🗓️ متوسط المشاركة الشهري: ${overview.monthlyAvg} يوميًا`
  );
  if (compare) lines.push(`${arrow(compare.delta)} الأسبوع الحالي مقابل السابق: ${signed(compare.delta)}`);
  if (overview.lowEngagement > 0) lines.push(`🤝 يحتاجون إلى تشجيع إضافي: ${overview.lowEngagement}`);
  const trend = weeklyTrendLines(overview.weekly);
  if (trend.length) lines.push("", ...trend);
  if (overview.series.length) {
    lines.push("", "🕰️ *آخر الأيام*");
    for (const s of overview.series.slice(-7)) lines.push(`• ${weekdayNameAr(s.date)} ${formatShortDateAr(s.date)}: ${s.count}`);
  }
  lines.push("", HONOR_NOTE);
  return lines.join("\n");
}

export function profileText({ member, profile }) {
  const mt = mentionText(member);
  const lines = [
    `👤 *ملف المشارك* ${mt ? mt.tag : ""}`.trim(),
    LINE,
    `✅ إجمالي أيام التسجيل: ${profile.total}`,
    `🗓️ تسجيلات الشهر: ${profile.monthCount}`,
    `📅 تسجيلات الأسبوع: ${profile.weekCount}`,
    `🔥 السلسلة الحالية: ${profile.currentStreak} يوم`,
    `🏅 أفضل سلسلة: ${profile.bestStreak} يوم`,
    `🎯 نسبة المشاركة (آخر ${profile.windowDays} يوم): ${profile.rate}%`,
  ];
  if (profile.firstDate) lines.push(`🌱 أول تسجيل: ${formatDateAr(profile.firstDate)}`);
  if (profile.lastDate) lines.push(`🕌 آخر تسجيل: ${formatDateAr(profile.lastDate)}`);
  return { text: lines.join("\n"), mentions: mt ? [mt.jid] : [] };
}

export function historyText(rows) {
  const lines = ["🗂️ *سجل الأيام السابقة*", LINE];
  if (!rows.length) lines.push("لا توجد أيام حملة مسجّلة بعد.");
  for (const r of rows) {
    const mark = r.status === "open" ? "🟢 جارٍ" : "";
    lines.push(`• ${weekdayNameAr(r.date)} ${formatShortDateAr(r.date)}: ${r.count} ${mark}`.trim());
  }
  return lines.join("\n");
}

const STATUS_AR = { scheduled: "بانتظار الفجر", open: "التسجيل مفتوح", closed: "مغلق", missed: "لم تعمل الحملة" };

export function statusText({ settings, today, nextEvent, count, timesInfo, lastReport, ai, groupsReady }) {
  const lines = ["🕌 *حالة حملة صلاة الفجر*", LINE];
  lines.push(`⚙️ الحملة: ${settings.enabled ? "🟢 مفعّلة" : "🔴 متوقفة"}`);
  lines.push(`👥 جروب الحملة: ${settings.campaignGroup ? "✅ محدد" : "❌ غير محدد"}`);
  lines.push(`🛡️ جروب الإدارة: ${settings.adminGroup ? "✅ محدد" : "❌ غير محدد"}`);
  lines.push(`📍 الموقع: ${settings.location.name}`);
  lines.push(`🧮 طريقة الحساب: ${METHOD_NAMES_AR[settings.method] || settings.method}`);
  if (timesInfo?.ok) {
    lines.push(
      `🕌 الفجر اليوم: ${formatClockAr(timesInfo.fajrAt)}`,
      `🌅 الشروق اليوم: ${formatClockAr(timesInfo.sunriseAt)}`,
      timesInfo.fresh ? "🛰️ المواقيت: محدّثة" : `⚠️ المواقيت: من آخر تحديث متاح (قبل ${timesInfo.ageDays} يوم)`
    );
  } else {
    lines.push("⚠️ المواقيت: غير متاحة حاليًا");
  }
  if (today) lines.push(`📌 حالة اليوم: ${STATUS_AR[today.status] || today.status}`, `✅ المسجّلون حتى الآن: ${count}`);
  if (nextEvent) lines.push(`⏭️ الحدث القادم: ${nextEvent.label} ${formatClockAr(nextEvent.at)}`);
  if (lastReport) lines.push(`📨 آخر تقرير مُرسل: ${formatShortDateAr(lastReport)}`);
  lines.push(`🤖 الذكاء الاصطناعي: ${ai.enabled ? (ai.configured ? "🟢 جاهز" : "🟡 مفعّل بدون مفتاح") : "🔴 متوقف"}`);
  if (!groupsReady) lines.push("", "⚠️ حدّد جروب الحملة وجروب الإدارة قبل التشغيل.");
  return lines.join("\n");
}

export function helpText({ isDeveloper, prefix = "" }) {
  const p = `${prefix}{prefix}حملة الفجر`;
  const lines = [
    "🌙 *أوامر حملة صلاة الفجر*",
    LINE,
    "*لأعضاء جروب الإدارة:*",
    `• ${p} الحالة`,
    `• ${p} تقرير [YYYY-MM-DD]`,
    `• ${p} احصائيات [منشن]`,
    `• ${p} المتصدرين`,
    `• ${p} اسبوعي`,
    `• ${p} شهري`,
    `• ${p} سجل`,
    `• ${p} تحليل [يوم|اسبوع|شهر]`,
    `• ${p} سؤال <سؤالك عن الحملة>`,
    `• ${p} ذكاء (حالة الرسائل التحفيزية وإدارتها)`,
    `• ${p} مساعدة`,
    "",
    "*للأعضاء (التسجيل من الخاص):*",
    "• أرسل للبوت في الخاص: صليت",
  ];
  if (isDeveloper) {
    lines.push(
      "",
      "*للمطور فقط:*",
      `• ${p} تشغيل`,
      `• ${p} ايقاف`,
      `• ${p} تعيين الجروب (داخل جروب الحملة)`,
      `• ${p} تعيين الادمن (داخل جروب الإدارة)`,
      `• ${p} الموقع [خط_العرض خط_الطول [الاسم]]`,
      `• ${p} طريقة الحساب [رقم]`,
      `• ${p} إعدادات AI`,
      `• ${p} ضبط`,
      `• ${p} تحليل اقتراحات`
    );
  }
  return lines.join("\n");
}

export function settingsText(settings) {
  return [
    "🛠️ *إعدادات حملة الفجر*",
    LINE,
    `⚙️ الحالة: ${settings.enabled ? "مفعّلة" : "متوقفة"}`,
    `📍 الموقع: ${settings.location.name}`,
    `🧭 الإحداثيات: ${settings.location.latitude}, ${settings.location.longitude}`,
    `🕰️ المنطقة الزمنية: ${settings.location.timezone}`,
    `🧮 طريقة الحساب: ${settings.method} - ${METHOD_NAMES_AR[settings.method] || ""}`,
    `📆 التقرير الأسبوعي التلقائي: ${settings.autoWeekly ? "تشغيل" : "إيقاف"}`,
    `🗓️ التقرير الشهري التلقائي: ${settings.autoMonthly ? "تشغيل" : "إيقاف"}`,
    "",
    "*أوامر الضبط:*",
    "{prefix}حملة الفجر ضبط اسبوعي تشغيل|ايقاف",
    "{prefix}حملة الفجر ضبط شهري تشغيل|ايقاف",
    "{prefix}حملة الفجر ضبط اعادة_ارسال [YYYY-MM-DD]",
    "{prefix}حملة الفجر ضبط سجل_العمليات",
    "{prefix}حملة الفجر ضبط اعادة_ضبط",
    "{prefix}حملة الفجر ضبط تصفير تأكيد",
  ].join("\n");
}

export function methodsText(settings) {
  const rows = Object.keys(METHOD_NAMES_AR).map((k) => `${Number(k) === settings.method ? "✅" : "▫️"} ${k} - ${METHOD_NAMES_AR[k]}`);
  return ["🧮 *طرق حساب المواقيت*", LINE, ...rows, "", "للتغيير: حملة الفجر طريقة الحساب <الرقم>"].join("\n");
}

export default {
  REGISTER_LABEL,
  REPLY,
  campaignMessage,
  dailyMainText,
  participantsParts,
  leadersText,
  closingText,
  endNoticeText,
  progressText,
  progressFallbackText,
  campaignSummaryText,
  campaignEndStatsText,
  periodText,
  overviewText,
  profileText,
  historyText,
  statusText,
  helpText,
  settingsText,
  methodsText,
  weeklyTrendLines,
  monthlyTrendLines,
  chunkMentionLines,
  reminderFor,
  closingFor,
};
