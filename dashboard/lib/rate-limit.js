

export function createLoginLimiter({ maxAttempts, lockoutMs }) {
    const byKey = new Map();
    const byIp = new Map();

    function isLocked(entry) {
        return entry && entry.lockedUntil && entry.lockedUntil > Date.now();
    }

    function check(ip, username) {
        const key = `${ip}::${username}`;
        const entryKey = byKey.get(key);
        const entryIp = byIp.get(ip);
        if (isLocked(entryKey) || isLocked(entryIp)) {
            const until = Math.max(entryKey?.lockedUntil || 0, entryIp?.lockedUntil || 0);
            return { allowed: false, retryAfterMs: until - Date.now() };
        }
        return { allowed: true };
    }

    function recordFailure(ip, username) {
        const key = `${ip}::${username}`;
        const entryKey = byKey.get(key) || { failures: 0, lockedUntil: 0 };
        entryKey.failures += 1;
        if (entryKey.failures >= maxAttempts) {
            entryKey.lockedUntil = Date.now() + lockoutMs;
            entryKey.failures = 0;
        }
        byKey.set(key, entryKey);

        const entryIp = byIp.get(ip) || { failures: 0, lockedUntil: 0 };
        entryIp.failures += 1;
        if (entryIp.failures >= maxAttempts * 3) {
            entryIp.lockedUntil = Date.now() + lockoutMs;
            entryIp.failures = 0;
        }
        byIp.set(ip, entryIp);
    }

    function recordSuccess(ip, username) {
        byKey.delete(`${ip}::${username}`);

    }

    return { check, recordFailure, recordSuccess };
}

export function createActionRateLimiter({ windowMs, maxActions }) {
    const byKey = new Map();

    function check(key) {
        const now = Date.now();
        const entry = byKey.get(key);
        if (!entry || now - entry.windowStart >= windowMs) {
            byKey.set(key, { count: 1, windowStart: now });
            return { allowed: true };
        }
        if (entry.count >= maxActions) {
            return { allowed: false, retryAfterMs: windowMs - (now - entry.windowStart) };
        }
        entry.count += 1;
        return { allowed: true };
    }

    return { check };
}
