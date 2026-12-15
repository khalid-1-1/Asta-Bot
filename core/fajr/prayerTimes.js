import { request as httpRequest } from "../../utils/http.js";
import { TZ, addDays, clockToMinutes, cairoToUtc, diffDays, isDateKey, isValidClock } from "./time.js";

export const DEFAULT_API_BASE = "https://api.aladhan.com/v1";
export const MAX_STALE_DAYS = 3;

export function parseClock(raw) {
  const m = /(\d{1,2}):(\d{2})/.exec(String(raw || ""));
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export function validateTimings(fajr, sunrise) {
  if (!isValidClock(fajr) || !isValidClock(sunrise)) return { ok: false, reason: "bad_format" };
  const f = clockToMinutes(fajr);
  const s = clockToMinutes(sunrise);
  if (f < 120 || f > 390) return { ok: false, reason: "fajr_out_of_range" };
  if (s < 270 || s > 465) return { ok: false, reason: "sunrise_out_of_range" };
  const gap = s - f;
  if (gap < 50 || gap > 170) return { ok: false, reason: "gap_out_of_range" };
  return { ok: true };
}

export function cacheKey(settings) {
  const loc = settings.location;
  return `${settings.method}|${Number(loc.latitude).toFixed(4)}|${Number(loc.longitude).toFixed(4)}`;
}

export function buildUrl(base, dateKey, settings) {
  const [y, m, d] = dateKey.split("-");
  const q = new URLSearchParams({
    latitude: String(settings.location.latitude),
    longitude: String(settings.location.longitude),
    method: String(settings.method),
    timezonestring: TZ,
  });
  return `${base.replace(/\/+$/, "")}/timings/${d}-${m}-${y}?${q.toString()}`;
}

export function parseApiResponse(payload, dateKey) {
  if (!payload || typeof payload !== "object") return { ok: false, reason: "empty_response" };
  if (Number(payload.code) !== 200) return { ok: false, reason: "api_code" };
  const data = payload.data;
  const timings = data?.timings;
  if (!timings) return { ok: false, reason: "no_timings" };
  const tz = data?.meta?.timezone;
  if (tz && tz !== TZ) return { ok: false, reason: "timezone_mismatch" };
  const [y, m, d] = dateKey.split("-");
  const shown = data?.date?.gregorian?.date;
  if (shown && shown !== `${d}-${m}-${y}`) return { ok: false, reason: "date_mismatch" };
  const fajr = parseClock(timings.Fajr);
  const sunrise = parseClock(timings.Sunrise);
  const check = validateTimings(fajr, sunrise);
  if (!check.ok) return check;
  return { ok: true, fajr, sunrise };
}

export class PrayerTimes {
  constructor({ stores, request = httpRequest, now = Date.now, log = () => {}, apiBase } = {}) {
    this.stores = stores;
    this.request = request;
    this.now = now;
    this.log = log;
    this.apiBase = apiBase || process.env.FAJR_API_BASE || DEFAULT_API_BASE;
    this.backoff = new Map();
  }

  getVerified(dateKey, settings) {
    const key = cacheKey(settings);
    const days = this.stores.times.read().days;
    const exact = days[dateKey];
    if (exact && exact.key === key && validateTimings(exact.fajr, exact.sunrise).ok) {
      return this.#result(dateKey, exact, { fresh: true, ageDays: 0 });
    }
    let best = null;
    for (const [date, row] of Object.entries(days)) {
      if (row.key !== key || date >= dateKey || !validateTimings(row.fajr, row.sunrise).ok) continue;
      if (!best || date > best.date) best = { date, row };
    }
    if (best) {
      const age = diffDays(best.date, dateKey);
      if (age <= MAX_STALE_DAYS) return this.#result(dateKey, best.row, { fresh: false, ageDays: age });
    }
    return { ok: false, reason: "no_verified_times", dateKey };
  }

  #result(dateKey, row, { fresh, ageDays }) {
    return {
      ok: true,
      dateKey,
      fajr: row.fajr,
      sunrise: row.sunrise,
      fajrAt: cairoToUtc(dateKey, row.fajr),
      sunriseAt: cairoToUtc(dateKey, row.sunrise),
      fresh,
      ageDays,
      source: row.source || "aladhan",
      fetchedAt: row.fetchedAt || null,
    };
  }

  async fetchDay(dateKey, settings) {
    const url = buildUrl(this.apiBase, dateKey, settings);
    const { data } = await this.request(url, { timeoutMs: 15_000 });
    const parsed = parseApiResponse(data, dateKey);
    if (!parsed.ok) throw Object.assign(new Error(`prayer_api_${parsed.reason}`), { reason: parsed.reason });
    return parsed;
  }

  async ensure(dateKeys, settings, { force = false } = {}) {
    const key = cacheKey(settings);
    const out = {};
    for (const dateKey of dateKeys) {
      if (!isDateKey(dateKey)) continue;
      const cached = this.stores.times.read().days[dateKey];
      const have = cached && cached.key === key && validateTimings(cached.fajr, cached.sunrise).ok;
      if (have && !force) {
        out[dateKey] = "cached";
        continue;
      }
      const wait = this.backoff.get(dateKey);
      if (wait && wait.nextAt > this.now() && !force) {
        out[dateKey] = "backoff";
        continue;
      }
      try {
        const parsed = await this.fetchDay(dateKey, settings);
        this.stores.times.updateSync((draft) => {
          draft.days[dateKey] = {
            fajr: parsed.fajr,
            sunrise: parsed.sunrise,
            key,
            method: settings.method,
            fetchedAt: this.now(),
            source: "aladhan",
          };
          const dates = Object.keys(draft.days).sort();
          const cutoff = addDays(dateKey, -90);
          for (const d of dates) if (d < cutoff) delete draft.days[d];
        });
        this.backoff.delete(dateKey);
        out[dateKey] = "fetched";
      } catch (err) {
        const prev = this.backoff.get(dateKey);
        const attempts = (prev?.attempts || 0) + 1;
        const delay = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(attempts - 1, 5));
        this.backoff.set(dateKey, { attempts, nextAt: this.now() + delay });
        this.log("warn", `prayer times fetch failed for ${dateKey} (attempt ${attempts}): ${err?.reason || err?.message || "unknown"}`);
        out[dateKey] = "failed";
      }
    }
    return out;
  }

  clearFor(dateKeys) {
    this.stores.times.updateSync((draft) => {
      for (const d of dateKeys) delete draft.days[d];
    });
    for (const d of dateKeys) this.backoff.delete(d);
  }
}

export default { PrayerTimes, parseClock, validateTimings, parseApiResponse, buildUrl, cacheKey, DEFAULT_API_BASE, MAX_STALE_DAYS };
