/**
 * core/jsonStore.js
 * -----------------------------------------------------------------------
 * A small, dependency-free JSON file store for ONE account-scoped file.
 *
 * Guarantees:
 *  - Reads are cached by (mtime, size) so per-message callers do not
 *    re-parse the file, yet an external edit is picked up on the next read.
 *  - Every write goes through core/atomicIO.js (temp file -> rename), so a
 *    crash can never leave a half-written file.
 *  - updateSync() is a read-modify-write that is atomic inside the process
 *    (no await between read and write) AND across processes (an exclusive
 *    lock file with stale-lock recovery), so two simultaneous edits cannot
 *    overwrite each other.
 *  - A corrupt file is quarantined (renamed *.corrupt.<time>, never deleted)
 *    by core/account/safeJson.js and defaults are used instead.
 *  - `sanitize` runs on every read and write: a hand-edited or old file can
 *    never feed invalid values to the rest of the code.
 *
 * The store never decides WHICH account it belongs to: callers pass the
 * file path (always derived from the account data dir of the running
 * process - see core/account/paths.js), never anything a chat user typed.
 */

import fs from 'fs';
import path from 'path';
import { atomicWriteJsonSync } from './atomicIO.js';
import { readJsonSafe } from './account/safeJson.js';

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 3_000;

function sleepSync(ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* short spin, only under lock contention */ }
}

function acquireLock(lockPath) {
    const started = Date.now();
    for (;;) {
        try {
            const fd = fs.openSync(lockPath, 'wx');
            fs.writeSync(fd, String(process.pid));
            fs.closeSync(fd);
            return;
        } catch (e) {
            if (e.code !== 'EEXIST') throw e;
            try {
                const age = Date.now() - fs.statSync(lockPath).mtimeMs;
                if (age > LOCK_STALE_MS) { fs.rmSync(lockPath, { force: true }); continue; }
            } catch { /* lock vanished between exists-check and stat: retry */ }
            if (Date.now() - started > LOCK_WAIT_MS) {
                // Never hang the bot on a stuck lock: take it over.
                try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
                continue;
            }
            sleepSync(8);
        }
    }
}

function releaseLock(lockPath) {
    try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
}

const clone = (v) => JSON.parse(JSON.stringify(v));

export function createJsonStore(filePath, { defaults, sanitize = (x) => x, label } = {}) {
    if (!filePath) throw new Error('createJsonStore: filePath is required');
    const lockPath = `${filePath}.lock`;
    let cache = null; // { mtimeMs, size, data }

    function statKey() {
        try { const s = fs.statSync(filePath); return { mtimeMs: s.mtimeMs, size: s.size }; } catch { return null; }
    }

    function readFresh() {
        const raw = readJsonSafe(filePath, defaults, { label: label || path.basename(filePath) });
        return sanitize(raw);
    }

    /** Cached read. The returned object is shared: treat it as read-only. */
    function read() {
        const k = statKey();
        if (!k) { cache = null; return sanitize(clone(defaults)); }
        if (cache && cache.mtimeMs === k.mtimeMs && cache.size === k.size) return cache.data;
        const data = readFresh();
        cache = { ...k, data };
        return data;
    }

    /** Atomic read-modify-write. `mutator(draft)` may mutate the draft and/or return a replacement. Returns the saved data. */
    function updateSync(mutator) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        acquireLock(lockPath);
        try {
            const draft = clone(readFresh());
            const returned = mutator(draft);
            const next = sanitize(returned === undefined ? draft : returned);
            atomicWriteJsonSync(filePath, next);
            const k = statKey();
            cache = k ? { ...k, data: next } : null;
            return next;
        } finally {
            releaseLock(lockPath);
        }
    }

    return { read, updateSync, filePath, invalidate() { cache = null; } };
}

export default createJsonStore;
