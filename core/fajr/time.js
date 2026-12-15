export const TZ = "Africa/Cairo";

const dtf = new Intl.DateTimeFormat("en-GB", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function cairoParts(ts) {
  const out = {};
  for (const p of dtf.formatToParts(new Date(ts))) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  return out;
}

const pad = (n) => String(n).padStart(2, "0");

export function dateKeyOf(ts) {
  const p = cairoParts(ts);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function isDateKey(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export function addDays(dateKey, n) {
  const [y, m, d] = dateKey.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export function diffDays(a, b) {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}

export function weekdayOf(dateKey) {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function weekStartOf(dateKey) {
  const back = (weekdayOf(dateKey) + 1) % 7;
  return addDays(dateKey, -back);
}

export function weekEndOf(dateKey) {
  return addDays(weekStartOf(dateKey), 6);
}

export function monthKeyOf(dateKey) {
  return dateKey.slice(0, 7);
}

export function monthStartOf(dateKey) {
  return `${dateKey.slice(0, 7)}-01`;
}

export function monthEndOf(dateKey) {
  const [y, m] = dateKey.split("-").map(Number);
  const t = new Date(Date.UTC(y, m, 0));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export function prevMonthKey(monthKey) {
  const [y, m] = monthKey.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 2, 1));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}`;
}

export function isValidClock(value) {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function clockToMinutes(value) {
  const [h, m] = value.split(":").map(Number);
  return h * 60 + m;
}

export function cairoToUtc(dateKey, clock) {
  const [y, mo, d] = dateKey.split("-").map(Number);
  const [h, mi] = clock.split(":").map(Number);
  const naive = Date.UTC(y, mo - 1, d, h, mi, 0);
  let guess = naive;
  for (let i = 0; i < 3; i++) {
    const p = cairoParts(guess);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const delta = shown - naive;
    if (delta === 0) return guess;
    guess -= delta;
  }
  return guess;
}

export function clockOf(ts) {
  const p = cairoParts(ts);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

export function formatClockAr(ts) {
  const p = cairoParts(ts);
  const suffix = p.hour >= 12 ? "م" : "ص";
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${pad(h12)}:${pad(p.minute)} ${suffix}`;
}

const WEEKDAYS_AR = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const MONTHS_AR = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];

export function weekdayNameAr(dateKey) {
  return WEEKDAYS_AR[weekdayOf(dateKey)];
}

export function monthNameAr(monthIndex) {
  return MONTHS_AR[monthIndex] || "";
}

export function formatDateAr(dateKey) {
  const [y, m, d] = dateKey.split("-").map(Number);
  return `${weekdayNameAr(dateKey)} ${d} ${MONTHS_AR[m - 1]} ${y}`;
}

export function formatShortDateAr(dateKey) {
  const [, m, d] = dateKey.split("-").map(Number);
  return `${d} ${MONTHS_AR[m - 1]}`;
}

export function formatMonthAr(monthKey) {
  const [y, m] = monthKey.split("-").map(Number);
  return `${MONTHS_AR[m - 1]} ${y}`;
}

export function dayOfYear(dateKey) {
  const [y] = dateKey.split("-").map(Number);
  return diffDays(`${y}-01-01`, dateKey) + 1;
}

export function listDates(from, to) {
  const out = [];
  if (!isDateKey(from) || !isDateKey(to) || from > to) return out;
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export default {
  TZ,
  cairoParts,
  dateKeyOf,
  isDateKey,
  addDays,
  diffDays,
  weekdayOf,
  weekStartOf,
  weekEndOf,
  monthKeyOf,
  monthStartOf,
  monthEndOf,
  prevMonthKey,
  isValidClock,
  clockToMinutes,
  cairoToUtc,
  clockOf,
  formatClockAr,
  weekdayNameAr,
  monthNameAr,
  formatDateAr,
  formatShortDateAr,
  formatMonthAr,
  dayOfYear,
  listDates,
};
