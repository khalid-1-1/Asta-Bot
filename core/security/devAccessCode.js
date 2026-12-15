import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import { withFileLockSync } from "../fileLock.js";
import { atomicWriteJsonSync, readJsonSafeSync } from "../atomicIO.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 12;
const DAY_MS = 24 * 60 * 60 * 1000;

export const FAIL = Object.freeze({ MAX_ATTEMPTS: 5, WINDOW_MS: 15 * 60_000, BASE_LOCK_MS: 60_000, MAX_LOCK_MS: 30 * 60_000 });

export const dayKeyOf = (ms) => new Date(ms).toISOString().slice(0, 10);
export const endOfUtcDay = (ms) => Math.floor(ms / DAY_MS) * DAY_MS + DAY_MS;

function emptyState() {
    return { version: 1, seed: null, generation: 0, rotatedAt: null, attempts: {}, oneTime: false, used: [] };
}

function normalizeState(raw) {
    const s = emptyState();
    if (!raw || typeof raw !== "object") return s;
    if (typeof raw.seed === "string" && /^[0-9a-f]{64}$/.test(raw.seed)) s.seed = raw.seed;
    if (Number.isInteger(raw.generation) && raw.generation >= 0) s.generation = raw.generation;
    if (typeof raw.rotatedAt === "string") s.rotatedAt = raw.rotatedAt;
    if (raw.oneTime === true) s.oneTime = true;
    if (Array.isArray(raw.used)) s.used = raw.used.filter((x) => typeof x === "string").slice(-5);
    if (raw.attempts && typeof raw.attempts === "object" && !Array.isArray(raw.attempts)) {
        for (const [k, v] of Object.entries(raw.attempts)) {
            if (v && Number.isFinite(v.count) && Number.isFinite(v.firstAt)) {
                s.attempts[k] = { count: v.count, firstAt: v.firstAt, lockUntil: Number.isFinite(v.lockUntil) ? v.lockUntil : 0, strikes: Number.isInteger(v.strikes) ? v.strikes : 0 };
            }
        }
    }
    return s;
}

function deriveCode(seedHex, dayKey, generation) {
    const mac = crypto.createHmac("sha256", Buffer.from(seedHex, "hex")).update(`dev-access|${dayKey}|${generation}`).digest();
    let out = "";
    for (let i = 0; i < CODE_LENGTH; i++) out += ALPHABET[mac[i] % ALPHABET.length];
    return out;
}

export const formatCode = (code) => String(code).replace(/(.{4})(?=.)/g, "$1-");
export const cleanCode = (input) => String(input ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

const safeEqual = (a, b) => {
    const x = crypto.createHash("sha256").update(String(a)).digest();
    const y = crypto.createHash("sha256").update(String(b)).digest();
    return crypto.timingSafeEqual(x, y);
};

export function createDevAccessCodeService({ filePath = process.env.DEV_ACCESS_CODE_FILE || path.join(PROJECT_ROOT, "database", "dev-access.json"), now = () => Date.now(), randomBytes = crypto.randomBytes } = {}) {
    function mutate(fn) {
        return withFileLockSync(filePath, () => {
            const state = normalizeState(readJsonSafeSync(filePath, null));
            if (!state.seed) {
                state.seed = randomBytes(32).toString("hex");
                state.rotatedAt = new Date(now()).toISOString();
            }
            const result = fn(state);
            atomicWriteJsonSync(filePath, state);
            return result;
        });
    }

    function current() {
        return mutate((state) => {
            const t = now();
            return { code: deriveCode(state.seed, dayKeyOf(t), state.generation), expiresAt: endOfUtcDay(t), generation: state.generation };
        });
    }

    function view() {
        const c = current();
        const t = now();
        const mode = mutate((state) => ({ oneTime: state.oneTime, used: state.used.includes(`${dayKeyOf(t)}:${state.generation}`) }));
        return { code: formatCode(c.code), expiresAt: new Date(c.expiresAt).toISOString(), remainingMs: Math.max(0, c.expiresAt - t), status: c.expiresAt > t ? "active" : "expired", oneTime: mode.oneTime, used: mode.used };
    }

    function rotate() {
        return mutate((state) => {
            state.generation += 1;
            state.rotatedAt = new Date(now()).toISOString();
            state.attempts = {};
            return { generation: state.generation };
        });
    }

    function setOneTime(enabled) {
        return mutate((state) => {
            state.oneTime = enabled === true;
            return { oneTime: state.oneTime };
        });
    }

    function lockState(actorKey) {
        const state = normalizeState(readJsonSafeSync(filePath, null));
        const entry = state.attempts[actorKey];
        const t = now();
        if (entry && entry.lockUntil > t) return { locked: true, retryAfterMs: entry.lockUntil - t };
        return { locked: false, retryAfterMs: 0 };
    }

    function verify({ actorKey, submitted }) {
        const key = String(actorKey || "unknown");
        return mutate((state) => {
            const t = now();
            let entry = state.attempts[key];
            if (entry && entry.lockUntil > t) return { ok: false, reason: "locked", retryAfterMs: entry.lockUntil - t };
            if (entry && t - entry.firstAt > FAIL.WINDOW_MS && entry.lockUntil <= t) entry = state.attempts[key] = { count: 0, firstAt: t, lockUntil: 0, strikes: entry.strikes };
            const expected = deriveCode(state.seed, dayKeyOf(t), state.generation);
            const given = cleanCode(submitted);
            if (given.length === CODE_LENGTH && safeEqual(given, expected)) {
                const usedKey = `${dayKeyOf(t)}:${state.generation}`;
                if (state.oneTime && state.used.includes(usedKey)) return { ok: false, reason: "used", retryAfterMs: 0 };
                if (state.oneTime) state.used = [...state.used, usedKey].slice(-5);
                delete state.attempts[key];
                return { ok: true };
            }
            entry = entry || { count: 0, firstAt: t, lockUntil: 0, strikes: 0 };
            if (!entry.count) entry.firstAt = t;
            entry.count += 1;
            if (entry.count >= FAIL.MAX_ATTEMPTS) {
                entry.strikes += 1;
                entry.lockUntil = t + Math.min(FAIL.MAX_LOCK_MS, FAIL.BASE_LOCK_MS * 2 ** (entry.strikes - 1));
                entry.count = 0;
            }
            state.attempts[key] = entry;
            const keys = Object.keys(state.attempts);
            if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete state.attempts[k];
            return { ok: false, reason: entry.lockUntil > t ? "locked" : "invalid", retryAfterMs: entry.lockUntil > t ? entry.lockUntil - t : 0 };
        });
    }

    return { current, view, rotate, verify, lockState, setOneTime, filePath };
}

let shared = null;
export function getDevAccessCodeService() {
    if (!shared) shared = createDevAccessCodeService();
    return shared;
}

export default { createDevAccessCodeService, getDevAccessCodeService, formatCode, cleanCode, dayKeyOf, endOfUtcDay, FAIL };
