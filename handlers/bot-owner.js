import fs from "fs";
import path from "path";
import crypto from "crypto";
import { getAccountDataDir, getAccountId } from "../core/account/paths.js";
import { readJsonSafe, writeJsonAtomic } from "../core/account/safeJson.js";
import { digitsOf } from "./identity.js";

const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const MAX_CHALLENGES = 50;

export function createBotOwnerStore({ dir, accountId = "default", now = Date.now } = {}) {
    const file = path.join(dir, "bot-owner.json");
    const auditFile = path.join(dir, "bot-owner-audit.log");
    const challenges = new Map();

    function read() {
        const data = readJsonSafe(file, {}, { label: "bot-owner.json" });
        if (!data || !data.accountId || (!data.pn && !data.lid)) return null;
        return data;
    }

    function audit(entry) {
        try {
            fs.mkdirSync(dir, { recursive: true });
            fs.appendFileSync(auditFile, JSON.stringify({ at: new Date(now()).toISOString(), accountId, ...entry }) + "\n");
        } catch {}
    }

    function get() {
        const r = read();
        return r && r.accountId === accountId ? r : null;
    }

    function digitsSet(record) {
        return new Set([digitsOf(record?.pn), digitsOf(record?.lid)].filter((d) => d.length >= 5));
    }

    function matches(digitsIterable) {
        const record = get();
        if (!record) return false;
        const own = digitsSet(record);
        for (const d of digitsIterable || []) if (own.has(String(d))) return true;
        return false;
    }

    function set({ pn, lid, by, via = "command" }) {
        const pnD = digitsOf(pn);
        const lidD = digitsOf(lid);
        if (pnD.length < 5 && lidD.length < 5) return { ok: false, reason: "invalid_target" };
        if (get()) return { ok: false, reason: "owner_exists" };
        const record = {
            accountId,
            pn: pnD.length >= 5 ? `${pnD}@s.whatsapp.net` : null,
            lid: lidD.length >= 5 ? `${lidD}@lid` : null,
            setBy: by || null,
            setAt: new Date(now()).toISOString(),
        };
        writeJsonAtomic(file, record);
        audit({ action: "owner_set", target: record.pn || record.lid, by: by || null, via });
        return { ok: true, record };
    }

    function clear({ by, via = "command" }) {
        const record = get();
        if (!record) return { ok: false, reason: "no_owner" };
        try { fs.rmSync(file, { force: true }); } catch { return { ok: false, reason: "io_error" }; }
        audit({ action: "owner_removed", target: record.pn || record.lid, by: by || null, via });
        return { ok: true, record };
    }

    function sweep() {
        const t = now();
        for (const [k, c] of challenges) if (c.expiresAt <= t) challenges.delete(k);
        while (challenges.size > MAX_CHALLENGES) challenges.delete(challenges.keys().next().value);
    }

    function createChallenge({ actorDigits, action, target }) {
        sweep();
        const actor = [...(actorDigits || [])].sort().join(",");
        if (!actor) return null;
        for (const [k, c] of challenges) if (c.actor === actor) challenges.delete(k);
        const code = String(crypto.randomInt(100000, 1000000));
        challenges.set(code, { actor, actorSet: new Set(actorDigits), action, target, expiresAt: now() + CHALLENGE_TTL_MS });
        return { code, ttlMs: CHALLENGE_TTL_MS };
    }

    function consumeChallenge({ actorDigits, code }) {
        sweep();
        const c = challenges.get(String(code || ""));
        if (!c) return { ok: false, reason: "invalid_code" };
        let same = false;
        for (const d of actorDigits || []) if (c.actorSet.has(d)) same = true;
        if (!same) return { ok: false, reason: "wrong_actor" };
        challenges.delete(String(code));
        return { ok: true, action: c.action, target: c.target };
    }

    return { get, matches, set, clear, createChallenge, consumeChallenge, audit, file, auditFile };
}

let defaultStore = null;

export function getBotOwnerStore() {
    const dir = getAccountDataDir(path.join(process.cwd(), "asta", "data"));
    if (!defaultStore || defaultStore.__dir !== dir) {
        defaultStore = createBotOwnerStore({ dir, accountId: getAccountId() });
        defaultStore.__dir = dir;
    }
    return defaultStore;
}

export default { createBotOwnerStore, getBotOwnerStore };
