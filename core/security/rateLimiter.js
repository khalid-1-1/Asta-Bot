/**
 * core/security/rateLimiter.js
 * -----------------------------------------------------------------------
 * In-memory tracking primitives for the protection system. Everything here
 * is BOUNDED: each structure has a hard key cap and a sweep() that drops
 * stale entries, so a long-running bot (or a flood from thousands of
 * different senders) can never grow memory without limit.
 *
 * `now` is injectable so tests drive time deterministically.
 */

const DEFAULT_MAX_KEYS = 5000;

function evictOldest(map, maxKeys) {
  if (map.size <= maxKeys) return;
  const drop = Math.ceil(maxKeys * 0.1);
  let n = 0;
  for (const key of map.keys()) { // Map iterates in insertion order = oldest first
    map.delete(key);
    if (++n >= drop) break;
  }
}

/** Sliding-window counter: "at most `limit` hits per `windowMs` per key". */
export class SlidingWindowLimiter {
  constructor({ maxKeys = DEFAULT_MAX_KEYS, now = Date.now } = {}) {
    this.maxKeys = maxKeys;
    this.now = now;
    this.map = new Map(); // key -> { times: number[], windowMs }
  }

  /** Records one hit. `limited` is true when this hit exceeds the limit. */
  hit(key, { limit, windowMs }) {
    const t = this.now();
    let e = this.map.get(key);
    if (!e) { e = { times: [], windowMs }; } else { this.map.delete(key); } // re-insert = most recent
    e.windowMs = Math.max(e.windowMs, windowMs);
    const cutoff = t - windowMs;
    e.times = e.times.filter((x) => x > cutoff);
    e.times.push(t);
    this.map.set(key, e);
    evictOldest(this.map, this.maxKeys);
    const count = e.times.length;
    return {
      count,
      limited: count > limit,
      retryAfterMs: count > limit ? Math.max(0, e.times[count - 1 - limit] + windowMs - t) : 0,
    };
  }

  sweep() {
    const t = this.now();
    for (const [key, e] of this.map) {
      const last = e.times[e.times.length - 1] ?? 0;
      if (t - last > e.windowMs) this.map.delete(key);
    }
  }

  get size() { return this.map.size; }
}

/** Counts how many times the SAME normalized text was sent by one key inside a window. */
export class RepeatTracker {
  constructor({ maxKeys = DEFAULT_MAX_KEYS, ringSize = 12, now = Date.now } = {}) {
    this.maxKeys = maxKeys;
    this.ringSize = ringSize;
    this.now = now;
    this.map = new Map(); // key -> [{h, t}]
  }

  record(key, hash, windowMs) {
    const t = this.now();
    let ring = this.map.get(key);
    if (ring) this.map.delete(key); else ring = [];
    ring = ring.filter((x) => t - x.t <= windowMs);
    ring.push({ h: hash, t });
    if (ring.length > this.ringSize) ring.shift();
    this.map.set(key, ring);
    evictOldest(this.map, this.maxKeys);
    return ring.filter((x) => x.h === hash).length;
  }

  sweep(maxAgeMs = 10 * 60_000) {
    const t = this.now();
    for (const [key, ring] of this.map) {
      if (!ring.length || t - ring[ring.length - 1].t > maxAgeMs) this.map.delete(key);
    }
  }

  get size() { return this.map.size; }
}

/**
 * Strikes that fade, plus two "do it only once" helpers:
 *  - seen(id): true if this message id was already handled (a message that
 *    is delivered twice must not be punished twice);
 *  - claim(key, ttl): true only for the FIRST caller in a ttl window (used so
 *    a kick or a notice is not repeated for the same offence).
 */
export class PunishmentLedger {
  constructor({ maxKeys = DEFAULT_MAX_KEYS, now = Date.now } = {}) {
    this.maxKeys = maxKeys;
    this.now = now;
    this.strikes = new Map(); // key -> number[]
    this.handled = new Map(); // id -> expiresAt
    this.claims = new Map();  // key -> expiresAt
  }

  addStrike(key, windowMs) {
    const t = this.now();
    let arr = this.strikes.get(key);
    if (arr) this.strikes.delete(key); else arr = [];
    arr = arr.filter((x) => t - x < windowMs);
    arr.push(t);
    this.strikes.set(key, arr);
    evictOldest(this.strikes, this.maxKeys);
    return arr.length;
  }

  getStrikes(key, windowMs) {
    const t = this.now();
    return (this.strikes.get(key) || []).filter((x) => t - x < windowMs).length;
  }

  clearStrikes(key) { this.strikes.delete(key); }

  /** Returns true if `id` was already marked; otherwise marks it and returns false. */
  seen(id, ttlMs = 5 * 60_000) {
    if (!id) return false;
    const t = this.now();
    const exp = this.handled.get(id);
    if (exp && exp > t) return true;
    this.handled.set(id, t + ttlMs);
    evictOldest(this.handled, this.maxKeys);
    return false;
  }

  claim(key, ttlMs) {
    const t = this.now();
    const exp = this.claims.get(key);
    if (exp && exp > t) return false;
    this.claims.set(key, t + ttlMs);
    evictOldest(this.claims, this.maxKeys);
    return true;
  }

  sweep(strikeWindowMs = 60 * 60_000) {
    const t = this.now();
    for (const [k, v] of this.handled) if (v <= t) this.handled.delete(k);
    for (const [k, v] of this.claims) if (v <= t) this.claims.delete(k);
    for (const [k, arr] of this.strikes) {
      if (!arr.length || t - arr[arr.length - 1] >= strikeWindowMs) this.strikes.delete(k);
    }
  }

  get size() { return this.strikes.size + this.handled.size + this.claims.size; }
}

export default { SlidingWindowLimiter, RepeatTracker, PunishmentLedger };
