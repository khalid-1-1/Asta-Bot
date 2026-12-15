/**
 * core/fileLock.js
 * -----------------------------------------------------------------------
 * A small cross-process advisory lock built on an exclusive-create lock file
 * (fs.openSync(path, "wx") is atomic on every supported platform).
 *
 * Why this exists: Asta runs the Supervisor + Dashboard in one process and each
 * bot account in its own Worker process, and several of those processes
 * read-modify-write the same JSON files (dashboard/data/admin.json,
 * install-state.json). An in-memory variable cannot protect against that -
 * a lock file can.
 *
 *   withFileLockSync(file, fn)   for synchronous read-modify-write code
 *                                (dashboard/lib/auth-store.js is fully sync)
 *   withFileLock(file, fn)       async variant; fn may await
 *
 * Properties
 *   - Re-entrant inside one process: nested calls for the same file just run.
 *   - Stale locks (owner process dead, or older than `staleMs`) are broken, so a
 *     crash while holding the lock can never wedge the system.
 *   - A release only removes the lock file if it still carries OUR token, so a
 *     lock that was (rightly) broken as stale is never deleted from under its
 *     new owner.
 *   - Bounded wait: throws LockTimeoutError instead of blocking forever.
 *
 * Zero dependencies beyond Node's own fs/path.
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";

export class LockTimeoutError extends Error {
    constructor(file) {
        super(`Timed out waiting for lock on ${path.basename(file)}`);
        this.name = "LockTimeoutError";
        this.code = "LOCK_TIMEOUT";
    }
}

const DEFAULTS = Object.freeze({ timeoutMs: 8000, staleMs: 30_000, retryMs: 15 });

// lock file path -> { token, depth } for locks held by THIS process.
const held = new Map();

const lockPathOf = (file) => `${file}.lock`;

function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e?.code === "EPERM"; // exists but not ours
    }
}

function readHolder(lockFile) {
    try {
        return JSON.parse(fs.readFileSync(lockFile, "utf8"));
    } catch {
        return null;
    }
}

function isStale(lockFile, staleMs, nowMs) {
    const info = readHolder(lockFile);
    if (!info) {
        // Unreadable / half-written: only break it once it is clearly old.
        try { return nowMs - fs.statSync(lockFile).mtimeMs > Math.min(staleMs, 5000); } catch { return false; }
    }
    if (info.pid === process.pid && !held.has(lockFile)) return true; // left behind by an earlier life of this very pid
    if (!pidAlive(info.pid)) return true;
    return nowMs - Number(info.at || 0) > staleMs;
}

function tryAcquire(file, { staleMs }) {
    const lockFile = lockPathOf(file);
    const token = crypto.randomBytes(8).toString("hex");
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    try {
        const fd = fs.openSync(lockFile, "wx", 0o600);
        try {
            fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }));
        } finally {
            fs.closeSync(fd);
        }
        return token;
    } catch (e) {
        if (e?.code !== "EEXIST") throw e;
        if (isStale(lockFile, staleMs, Date.now())) {
            // Break the stale lock by renaming it away first (atomic: only one breaker wins),
            // then retry the exclusive create on the next loop iteration.
            const graveyard = `${lockFile}.stale-${process.pid}-${token}`;
            try {
                fs.renameSync(lockFile, graveyard);
                fs.rmSync(graveyard, { force: true });
            } catch { /* someone else broke it first */ }
        }
        return null;
    }
}

function release(file, token) {
    const lockFile = lockPathOf(file);
    const info = readHolder(lockFile);
    if (info && info.token === token) {
        try { fs.rmSync(lockFile, { force: true }); } catch { /* best effort */ }
    }
}

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withFileLockSync(file, fn, opts = {}) {
    const { timeoutMs, staleMs, retryMs } = { ...DEFAULTS, ...opts };
    const lockFile = lockPathOf(file);
    const mine = held.get(lockFile);
    if (mine) {
        mine.depth++;
        try { return fn(); } finally { mine.depth--; }
    }
    const deadline = Date.now() + timeoutMs;
    let token = null;
    while (!(token = tryAcquire(file, { staleMs }))) {
        if (Date.now() >= deadline) throw new LockTimeoutError(file);
        sleepSync(retryMs);
    }
    held.set(lockFile, { token, depth: 0 });
    try {
        return fn();
    } finally {
        held.delete(lockFile);
        release(file, token);
    }
}

// Async callers of the same file inside ONE process are serialised through this chain so that two
// concurrent awaits never interleave inside the critical section (the re-entrancy shortcut above is
// only valid for synchronous nesting).
const chains = new Map();

export async function withFileLock(file, fn, opts = {}) {
    const { timeoutMs, staleMs, retryMs } = { ...DEFAULTS, ...opts };
    const lockFile = lockPathOf(file);
    const prev = chains.get(lockFile) || Promise.resolve();
    let unlockChain;
    const gate = new Promise((r) => { unlockChain = r; });
    const tail = prev.then(() => gate);
    chains.set(lockFile, tail);
    try {
        let timer;
        try {
            await Promise.race([
                prev,
                new Promise((_, rej) => { timer = setTimeout(() => rej(new LockTimeoutError(file)), timeoutMs); }),
            ]);
        } finally {
            clearTimeout(timer);
        }
        const deadline = Date.now() + timeoutMs;
        let token = null;
        while (!(token = tryAcquire(file, { staleMs }))) {
            if (Date.now() >= deadline) throw new LockTimeoutError(file);
            await new Promise((r) => setTimeout(r, retryMs));
        }
        try {
            return await fn();
        } finally {
            release(file, token);
        }
    } finally {
        unlockChain();
        if (chains.get(lockFile) === tail) chains.delete(lockFile);
    }
}

export default { withFileLock, withFileLockSync, LockTimeoutError };
