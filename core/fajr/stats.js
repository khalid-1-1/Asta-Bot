import { addDays, monthKeyOf, monthStartOf, monthEndOf, weekStartOf, weekEndOf } from "./time.js";

export function buildDataset(stores) {
  const st = stores.state.read();
  const regs = stores.registrations.read().days;
  const members = stores.participants.read().members;
  const days = Object.keys(st.days)
    .filter((d) => st.days[d] && st.days[d].openedAt)
    .sort();
  return { days, dayInfo: st.days, regs, members };
}

const round1 = (n) => Math.round(n * 10) / 10;
const pct = (num, den) => (den > 0 ? round1((num / den) * 100) : 0);

function setOf(ds, date) {
  return new Set(Object.keys(ds.regs[date] || {}));
}

function daysUpTo(ds, asOf) {
  return ds.days.filter((d) => d <= asOf);
}

function isOpenDay(ds, date) {
  return ds.dayInfo[date]?.status === "open";
}

export function memberStreaks(ds, memberId, asOf) {
  const days = daysUpTo(ds, asOf);
  let best = 0;
  let run = 0;
  for (const d of days) {
    if (ds.regs[d]?.[memberId]) {
      run += 1;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  let current = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    const d = days[i];
    if (ds.regs[d]?.[memberId]) {
      current += 1;
      continue;
    }
    if (i === days.length - 1 && isOpenDay(ds, d)) continue;
    break;
  }
  return { current, best };
}

export function memberProfile(ds, memberId, { asOf, windowDays = 30 } = {}) {
  const last = asOf || ds.days[ds.days.length - 1];
  const days = last ? daysUpTo(ds, last) : [];
  const mine = days.filter((d) => ds.regs[d]?.[memberId]);
  const windowSet = days.slice(-windowDays);
  const inWindow = windowSet.filter((d) => ds.regs[d]?.[memberId]).length;
  const monthKey = last ? monthKeyOf(last) : "";
  const wStart = last ? weekStartOf(last) : "";
  const wEnd = last ? weekEndOf(last) : "";
  const streaks = last ? memberStreaks(ds, memberId, last) : { current: 0, best: 0 };
  const firstDate = mine[0] || null;
  const lastDate = mine[mine.length - 1] || null;
  return {
    total: mine.length,
    monthCount: mine.filter((d) => monthKeyOf(d) === monthKey).length,
    weekCount: mine.filter((d) => d >= wStart && d <= wEnd).length,
    currentStreak: streaks.current,
    bestStreak: streaks.best,
    firstDate,
    lastDate,
    firstAt: firstDate ? ds.regs[firstDate][memberId].at : null,
    lastAt: lastDate ? ds.regs[lastDate][memberId].at : null,
    windowDays: windowSet.length,
    windowCount: inWindow,
    rate: pct(inWindow, windowSet.length),
    campaignDays: days.length,
  };
}

export function allMemberIds(ds, asOf) {
  const ids = new Set();
  for (const d of daysUpTo(ds, asOf || "9999-12-31")) for (const id of Object.keys(ds.regs[d] || {})) ids.add(id);
  return [...ids];
}

export function dayStats(ds, date, { totalMembers = null } = {}) {
  const rows = Object.entries(ds.regs[date] || {})
    .map(([memberId, r]) => ({ memberId, at: r.at, order: r.order }))
    .sort((a, b) => a.at - b.at || a.order - b.order);
  const count = rows.length;
  const notRegistered = Number.isFinite(totalMembers) ? Math.max(0, totalMembers - count) : null;
  return {
    date,
    count,
    rows,
    first: rows[0] || null,
    totalMembers: Number.isFinite(totalMembers) ? totalMembers : null,
    notRegistered,
    rate: Number.isFinite(totalMembers) && totalMembers > 0 ? pct(count, totalMembers) : null,
  };
}

function topBy(list, key, n, minValue = 1) {
  return list
    .filter((x) => x[key] >= minValue)
    .sort((a, b) => b[key] - a[key] || b.total - a.total || a.memberId.localeCompare(b.memberId))
    .slice(0, n);
}

export function leaders(ds, date, { windowDays = 30, minDays = 3, top = 5 } = {}) {
  const asOf = date;
  const ids = allMemberIds(ds, asOf);
  const profiles = ids.map((memberId) => ({ memberId, ...memberProfile(ds, memberId, { asOf, windowDays }) }));
  const today = dayStats(ds, date);
  const regular = profiles.filter((p) => p.windowDays >= minDays && p.windowCount > 0);
  return {
    firstToday: today.first,
    mostRegular: topBy(regular, "rate", top, 1),
    longestStreak: topBy(profiles, "bestStreak", top, 2),
    currentStreak: topBy(profiles, "currentStreak", top, 2),
    counts: topBy(profiles, "total", Math.max(top, 10), 1),
    profiles,
  };
}

export function lowEngagementCount(ds, { asOf, windowDays = 30, minDays = 7, below = 50 } = {}) {
  const last = asOf || ds.days[ds.days.length - 1];
  if (!last) return 0;
  return allMemberIds(ds, last)
    .map((id) => memberProfile(ds, id, { asOf: last, windowDays }))
    .filter((p) => p.windowDays >= minDays && p.rate < below).length;
}

export function periodSummary(ds, from, to) {
  const days = ds.days.filter((d) => d >= from && d <= to);
  const counts = days.map((d) => ({ date: d, count: Object.keys(ds.regs[d] || {}).length }));
  const total = counts.reduce((a, c) => a + c.count, 0);
  const unique = new Set();
  for (const d of days) for (const id of Object.keys(ds.regs[d] || {})) unique.add(id);
  const before = new Set();
  for (const d of ds.days) {
    if (d >= from) break;
    for (const id of Object.keys(ds.regs[d] || {})) before.add(id);
  }
  let best = null;
  let worst = null;
  for (const c of counts) {
    if (!best || c.count > best.count) best = c;
    if (!worst || c.count < worst.count) worst = c;
  }
  const newcomers = [...unique].filter((id) => !before.has(id)).length;
  return {
    from,
    to,
    days: days.length,
    counts,
    total,
    avgPerDay: days.length ? round1(total / days.length) : 0,
    unique: unique.size,
    newcomers,
    returning: unique.size - newcomers,
    best,
    worst,
  };
}

export function weeklyTrend(ds, { asOf, weeks = 4 } = {}) {
  const last = asOf || ds.days[ds.days.length - 1];
  if (!last) return [];
  const out = [];
  let start = weekStartOf(last);
  for (let i = 0; i < weeks; i++) {
    const s = addDays(start, -7 * i);
    const e = addDays(s, 6);
    const p = periodSummary(ds, s, e);
    if (p.days > 0) out.unshift({ weekStart: s, weekEnd: e, days: p.days, total: p.total, avg: p.avgPerDay });
  }
  return out;
}

export function monthlyTrend(ds, { asOf, months = 3 } = {}) {
  const last = asOf || ds.days[ds.days.length - 1];
  if (!last) return [];
  const out = [];
  let cursor = monthStartOf(last);
  for (let i = 0; i < months; i++) {
    const p = periodSummary(ds, cursor, monthEndOf(cursor));
    if (p.days > 0) out.unshift({ monthKey: monthKeyOf(cursor), days: p.days, total: p.total, avg: p.avgPerDay });
    cursor = monthStartOf(addDays(cursor, -1));
  }
  return out;
}

export function overview(ds, { asOf } = {}) {
  const last = asOf || ds.days[ds.days.length - 1] || null;
  const days = last ? daysUpTo(ds, last) : [];
  let totalRegs = 0;
  let best = null;
  const unique = new Set();
  for (const d of days) {
    const ids = Object.keys(ds.regs[d] || {});
    totalRegs += ids.length;
    ids.forEach((id) => unique.add(id));
    if (!best || ids.length > best.count) best = { date: d, count: ids.length };
  }
  const weekly = weeklyTrend(ds, { asOf: last, weeks: 8 });
  const monthly = monthlyTrend(ds, { asOf: last, months: 6 });
  const mean = (arr) => (arr.length ? round1(arr.reduce((a, b) => a + b, 0) / arr.length) : 0);
  const series = days.slice(-14).map((d) => ({ date: d, count: Object.keys(ds.regs[d] || {}).length }));
  return {
    asOf: last,
    campaignDays: days.length,
    totalRegistrations: totalRegs,
    uniqueMembers: unique.size,
    bestDay: best,
    weeklyAvg: mean(weekly.map((w) => w.avg)),
    monthlyAvg: mean(monthly.map((m) => m.avg)),
    weekly,
    monthly,
    series,
    lowEngagement: lowEngagementCount(ds, { asOf: last }),
  };
}

export function compareWeeks(weekly) {
  if (weekly.length < 2) return null;
  const cur = weekly[weekly.length - 1];
  const prev = weekly[weekly.length - 2];
  const delta = round1(cur.avg - prev.avg);
  return { current: cur, previous: prev, delta, direction: delta > 0 ? "up" : delta < 0 ? "down" : "flat" };
}

export function trendDirection(series) {
  if (series.length < 4) return "insufficient";
  const half = Math.floor(series.length / 2);
  const a = series.slice(0, half);
  const b = series.slice(series.length - half);
  const avg = (xs) => xs.reduce((s, x) => s + x.count, 0) / xs.length;
  const diff = avg(b) - avg(a);
  if (Math.abs(diff) < 0.5) return "flat";
  return diff > 0 ? "up" : "down";
}

export function historyRows(ds, limit = 14) {
  return ds.days.slice(-limit).reverse().map((d) => ({
    date: d,
    count: Object.keys(ds.regs[d] || {}).length,
    status: ds.dayInfo[d]?.status || "closed",
  }));
}

export default {
  buildDataset,
  memberStreaks,
  memberProfile,
  allMemberIds,
  dayStats,
  leaders,
  lowEngagementCount,
  periodSummary,
  weeklyTrend,
  monthlyTrend,
  overview,
  compareWeeks,
  trendDirection,
  historyRows,
};
