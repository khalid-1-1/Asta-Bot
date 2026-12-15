import { formatDateAr, formatShortDateAr, formatMonthAr, addDays, weekStartOf, monthStartOf, monthEndOf, prevMonthKey } from "./time.js";
import { dayStats, lowEngagementCount, overview, periodSummary, trendDirection, weeklyTrend, compareWeeks } from "./stats.js";

const TREND_AR = { up: "تحسن", down: "تراجع", flat: "ثبات", insufficient: "بيانات غير كافية" };
const round1 = (n) => Math.round(n * 10) / 10;

export function dailyFacts(ds, date, { totalMembers = null } = {}) {
  const today = dayStats(ds, date, { totalMembers });
  const before = ds.days.filter((d) => d < date);
  const previous = before.slice(-6).map((d) => ({ date: formatShortDateAr(d), count: Object.keys(ds.regs[d] || {}).length }));
  const prevDay = previous[previous.length - 1];
  const avgPrev = previous.length ? round1(previous.reduce((a, p) => a + p.count, 0) / previous.length) : null;
  const series = ds.days.filter((d) => d <= date).slice(-10).map((d) => ({ count: Object.keys(ds.regs[d] || {}).length }));
  const ov = overview(ds, { asOf: date });
  const cmp = compareWeeks(ov.weekly);
  const priorIds = new Set();
  for (const d of before) for (const id of Object.keys(ds.regs[d] || {})) priorIds.add(id);
  const newcomers = today.rows.filter((r) => !priorIds.has(r.memberId)).length;
  return {
    kind: "daily",
    date: formatDateAr(date),
    registered: today.count,
    totalMembers: today.totalMembers,
    participationRate: today.rate,
    notRegisteredCount: today.notRegistered,
    previousDays: previous,
    changeVsPreviousDay: prevDay ? today.count - prevDay.count : null,
    averagePreviousDays: avgPrev,
    trend: TREND_AR[trendDirection(series)],
    campaignDays: ov.campaignDays,
    bestDay: ov.bestDay ? { date: formatShortDateAr(ov.bestDay.date), count: ov.bestDay.count } : null,
    uniqueMembers: ov.uniqueMembers,
    newcomersToday: newcomers,
    lowEngagementCount: ov.lowEngagement,
    currentWeekAverage: cmp ? cmp.current.avg : null,
    previousWeekAverage: cmp ? cmp.previous.avg : null,
    weekAverageChange: cmp ? cmp.delta : null,
  };
}

export function periodRange(kind, endDate) {
  const from = kind === "weekly" ? weekStartOf(endDate) : monthStartOf(endDate);
  return { from, to: endDate };
}

export function previousRange(kind, endDate) {
  if (kind === "weekly") {
    const from = addDays(weekStartOf(endDate), -7);
    return { from, to: addDays(from, 6) };
  }
  const pm = prevMonthKey(endDate.slice(0, 7));
  const from = `${pm}-01`;
  return { from, to: monthEndOf(from) };
}

export function periodFacts(ds, kind, endDate) {
  const range = periodRange(kind, endDate);
  const cur = periodSummary(ds, range.from, range.to);
  const prevRange = previousRange(kind, endDate);
  const prev = periodSummary(ds, prevRange.from, prevRange.to);
  const weeks = weeklyTrend(ds, { asOf: endDate, weeks: 4 }).map((w) => ({ weekStart: formatShortDateAr(w.weekStart), total: w.total, average: w.avg, days: w.days }));
  return {
    kind,
    period: kind === "weekly" ? `${formatShortDateAr(range.from)} - ${formatShortDateAr(range.to)}` : formatMonthAr(range.from.slice(0, 7)),
    campaignDays: cur.days,
    total: cur.total,
    avgPerDay: cur.avgPerDay,
    uniqueMembers: cur.unique,
    newcomers: cur.newcomers,
    bestDay: cur.best ? { date: formatShortDateAr(cur.best.date), count: cur.best.count } : null,
    worstDay: cur.worst ? { date: formatShortDateAr(cur.worst.date), count: cur.worst.count } : null,
    previousPeriodTotal: prev.days ? prev.total : null,
    previousPeriodAvgPerDay: prev.days ? prev.avgPerDay : null,
    deltaVsPrevious: prev.days ? round1(cur.avgPerDay - prev.avgPerDay) : null,
    weeks,
    lowEngagementCount: lowEngagementCount(ds, { asOf: endDate }),
  };
}

export function generalFacts(ds, { asOf, totalMembers = null } = {}) {
  const ov = overview(ds, { asOf });
  const last = ov.asOf;
  const latest = last ? dayStats(ds, last, { totalMembers }) : null;
  return {
    kind: "general",
    campaignDays: ov.campaignDays,
    totalRegistrations: ov.totalRegistrations,
    uniqueMembers: ov.uniqueMembers,
    bestDay: ov.bestDay ? { date: formatShortDateAr(ov.bestDay.date), count: ov.bestDay.count } : null,
    weeklyAverage: ov.weeklyAvg,
    monthlyAverage: ov.monthlyAvg,
    lowEngagementCount: ov.lowEngagement,
    latestDay: latest ? { date: formatShortDateAr(last), registered: latest.count, totalMembers: latest.totalMembers, participationRate: latest.rate } : null,
    weeks: ov.weekly.map((w) => ({ weekStart: formatShortDateAr(w.weekStart), total: w.total, average: w.avg, days: w.days })),
    months: ov.monthly.map((m) => ({ month: formatMonthAr(m.monthKey), total: m.total, average: m.avg, days: m.days })),
    lastDays: ov.series.map((s) => ({ date: formatShortDateAr(s.date), count: s.count })),
    trend: TREND_AR[trendDirection(ov.series)],
  };
}

export default { dailyFacts, periodFacts, generalFacts, periodRange, previousRange };
