import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import { withFileLockSync } from "../fileLock.js";
import { atomicWriteJsonSync, readJsonSafeSync } from "../atomicIO.js";
import { getDevAccessCodeService } from "../security/devAccessCode.js";
import developer from "../../handlers/developer.js";
import { createAuthStore } from "../../dashboard/lib/auth-store.js";
import { resolveDataDir } from "../../dashboard/lib/data-dir.js";
import { isDeveloperRole } from "../../dashboard/lib/roles.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const GUARD = Object.freeze({
    INVALID: "invalid_number",
    PROTECTED: "protected_number",
    IN_USE: "number_in_use",
    NEEDS_CODE: "security_code_required",
    CODE_REJECTED: "security_code_rejected",
    LOCKED: "too_many_attempts",
    NOT_DEVELOPER: "not_authorized",
    NOT_RESERVED: "not_reserved",
    REVOKED: "authorization_revoked",
});

export class NumberGuardError extends Error {
    constructor(code, { retryAfterMs = 0 } = {}) {
        super(code);
        this.name = "NumberGuardError";
        this.code = code;
        this.retryAfterMs = retryAfterMs;
    }
}

export function canonicalizeNumber(input) {
    let s = String(input ?? "").trim();
    if (!s || /@lid\b/i.test(s)) return null;
    s = s.split("@")[0].split(":")[0];
    s = s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
    if (!/^[+\d\s\-().]+$/.test(s)) return null;
    let digits = s.replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.replace(/^0+/, "");
    if (digits.startsWith("0")) return null;
    if (digits.startsWith("200") && digits.length === 13) digits = `20${digits.slice(3)}`;
    return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

const hashOf = (value) => crypto.createHash("sha256").update(`asta-number|${value}`).digest("hex");

function emptyRegistry() {
    return { version: 1, entries: {} };
}

function normalizeRegistry(raw) {
    const out = emptyRegistry();
    if (!raw || typeof raw !== "object" || !raw.entries || typeof raw.entries !== "object") return out;
    for (const [key, e] of Object.entries(raw.entries)) {
        if (!/^[0-9a-f]{64}$/.test(key) || !e || typeof e.accountId !== "string") continue;
        out.entries[key] = {
            accountId: e.accountId,
            state: e.state === "linked" ? "linked" : "reserved",
            reservedAt: Number(e.reservedAt) || 0,
            expiresAt: Number(e.expiresAt) || 0,
            actor: typeof e.actor === "object" && e.actor ? { kind: String(e.actor.kind || ""), id: String(e.actor.id || "") } : null,
            devAuthorized: e.devAuthorized === true,
        };
    }
    return out;
}

function defaultIsDeveloperNumber(digits) {
    return developer.getDeveloperNumbers().some((n) => canonicalizeNumber(n) === digits);
}

function defaultIsActorStillDeveloper(actor) {
    if (!actor || !actor.id) return false;
    if (actor.kind === "dashboard") {
        try {
            const user = createAuthStore(resolveDataDir()).getUserById(actor.id);
            return Boolean(user && !user.disabled && isDeveloperRole(user.role));
        } catch {
            return false;
        }
    }
    if (actor.kind === "chat") {
        const [type, value] = String(actor.id).split(":");
        return developer.isDeveloper(type === "lid" ? { lid: value } : { pn: value });
    }
    return false;
}

export function createNumberGuard({
    filePath = path.join(PROJECT_ROOT, "database", "number-registry.json"),
    now = () => Date.now(),
    ttlMs = Number(process.env.INSTALL_NUMBER_RESERVE_TTL_MIN || 15) * 60_000,
    isDeveloperNumber = defaultIsDeveloperNumber,
    devCodes = getDevAccessCodeService(),
    isActorStillDeveloper = defaultIsActorStillDeveloper,
    audit = () => {},
} = {}) {
    function mutate(fn) {
        return withFileLockSync(filePath, () => {
            const reg = normalizeRegistry(readJsonSafeSync(filePath, null));
            const t = now();
            for (const [k, e] of Object.entries(reg.entries)) {
                if (e.state === "reserved" && e.expiresAt && e.expiresAt <= t) delete reg.entries[k];
            }
            const result = fn(reg, t);
            atomicWriteJsonSync(filePath, reg);
            return result;
        });
    }

    function lookup(input) {
        const digits = canonicalizeNumber(input);
        if (!digits) return null;
        const reg = normalizeRegistry(readJsonSafeSync(filePath, null));
        const e = reg.entries[hashOf(digits)];
        if (!e) return null;
        if (e.state === "reserved" && e.expiresAt && e.expiresAt <= now()) return null;
        return { accountId: e.accountId, state: e.state };
    }

    function reserve({ phoneNumber, accountId, authz = {} } = {}) {
        const digits = canonicalizeNumber(phoneNumber);
        if (!digits) throw new NumberGuardError(GUARD.INVALID);
        if (!accountId) throw new NumberGuardError(GUARD.INVALID);

        const protectedNumber = isDeveloperNumber(digits) || authz.protectedIdentity === true;
        let devAuthorized = false;
        if (protectedNumber) {
            if (authz.isDeveloper !== true) {
                audit({ event: "protected_install_blocked", accountId, actor: authz.actorId, reason: "not_developer", number: digits });
                throw new NumberGuardError(GUARD.PROTECTED);
            }
            devAuthorized = true;
            audit({ event: "protected_install_allowed", accountId, actor: authz.actorId, number: digits });
        }

        const key = hashOf(digits);
        return mutate((reg, t) => {
            const taken = reg.entries[key];
            if (taken && taken.accountId !== accountId) throw new NumberGuardError(GUARD.IN_USE);
            for (const [k, e] of Object.entries(reg.entries)) {
                if (e.accountId === accountId && k !== key && e.state === "reserved") delete reg.entries[k];
            }
            const linkedElsewhere = Object.entries(reg.entries).find(([k, e]) => e.accountId === accountId && k !== key && e.state === "linked");
            if (linkedElsewhere) throw new NumberGuardError(GUARD.IN_USE);
            reg.entries[key] = {
                accountId,
                state: taken?.state === "linked" ? "linked" : "reserved",
                reservedAt: taken?.reservedAt || t,
                expiresAt: taken?.state === "linked" ? 0 : t + ttlMs,
                actor: authz.actorId ? { kind: String(authz.actorKind || ""), id: String(authz.actorId) } : taken?.actor || null,
                devAuthorized: devAuthorized || taken?.devAuthorized === true,
            };
            return { digits, key };
        });
    }

    function confirm({ accountId, connectedNumber, operator = false } = {}) {
        const connected = canonicalizeNumber(connectedNumber);
        return mutate((reg, t) => {
            const mine = Object.entries(reg.entries).find(([, e]) => e.accountId === accountId);
            if (!connected) return { ok: true, verified: false };
            const key = hashOf(connected);
            const existing = reg.entries[key];
            if (existing && existing.accountId !== accountId) throw new NumberGuardError(GUARD.IN_USE);
            let grant = false;
            if (isDeveloperNumber(connected)) {
                const entry = mine?.[1];
                if (operator && !entry) {
                    grant = true;
                } else {
                    if (!entry || !entry.devAuthorized || mine[0] !== key) throw new NumberGuardError(GUARD.PROTECTED);
                    if (entry.actor && entry.actor.id && !isActorStillDeveloper(entry.actor)) throw new NumberGuardError(GUARD.REVOKED);
                }
            }
            for (const [k, e] of Object.entries(reg.entries)) {
                if (e.accountId === accountId && k !== key) delete reg.entries[k];
            }
            reg.entries[key] = {
                accountId,
                state: "linked",
                reservedAt: existing?.reservedAt || mine?.[1]?.reservedAt || t,
                expiresAt: 0,
                actor: existing?.actor || mine?.[1]?.actor || null,
                devAuthorized: grant || existing?.devAuthorized === true || mine?.[1]?.devAuthorized === true,
            };
            return { ok: true, verified: true };
        });
    }

    function release({ accountId, onlyReserved = false } = {}) {
        return mutate((reg) => {
            let removed = 0;
            for (const [k, e] of Object.entries(reg.entries)) {
                if (e.accountId !== accountId) continue;
                if (onlyReserved && e.state !== "reserved") continue;
                delete reg.entries[k];
                removed += 1;
            }
            return removed;
        });
    }

    function reconcile(linkedNumbers = []) {
        return mutate((reg, t) => {
            let added = 0;
            const conflicts = [];
            for (const { accountId, phoneNumber } of linkedNumbers) {
                const digits = canonicalizeNumber(phoneNumber);
                if (!digits || !accountId) continue;
                const key = hashOf(digits);
                const e = reg.entries[key];
                if (e && e.accountId !== accountId) {
                    conflicts.push({ accountId, other: e.accountId });
                    continue;
                }
                if (!e || e.state !== "linked") {
                    reg.entries[key] = { accountId, state: "linked", reservedAt: e?.reservedAt || t, expiresAt: 0, actor: e?.actor || null, devAuthorized: e?.devAuthorized === true || isDeveloperNumber(digits) };
                    added += 1;
                }
            }
            return { added, conflicts };
        });
    }

    return { reserve, confirm, release, reconcile, lookup, canonicalizeNumber, filePath };
}

export default { createNumberGuard, canonicalizeNumber, NumberGuardError, GUARD };
