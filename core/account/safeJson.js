/**
 * core/account/safeJson.js
 * -----------------------------------------------------------------------
 * Stage 4, item #10 (Corrupt JSON Handling).
 *
 * A tiny, dependency-light (only 'fs', no fs-extra needed) set of helpers
 * used by AccountDataInitializer and by the couple of plugin/handler files
 * that talk to account JSON files directly. The contract:
 *
 *   - A MISSING file is not an error - callers decide the default.
 *   - A file that exists but fails JSON.parse (or is unreadable) is never
 *     silently deleted and never left to throw into caller code - it's
 *     renamed to "<file>.corrupt.<ISO timestamp>" (kept on disk for
 *     inspection/recovery) and the caller gets back the fallback value,
 *     with a clear console.error naming exactly what happened.
 *   - Writes go through a temp-file-then-rename so a crash mid-write can
 *     never produce a half-written/corrupt file in the first place -
 *     matching the pattern handlers/stats.js already used before this
 *     file existed (see its own flush() for the original version of this
 *     idea, which predates Stage 4).
 */

import fs from 'fs';
import path from 'path';
import { renameSyncRetrying } from '../atomicIO.js';

/** Renames `filePath` to `filePath.corrupt.<timestamp>` (never deletes) and logs why. Safe to call even if filePath no longer exists (races are possible; this is best-effort recovery, not a lock). */
export function quarantineCorruptFile(filePath, err, label) {
    try {
        if (!fs.existsSync(filePath)) return null;
        const backupPath = `${filePath}.corrupt.${new Date().toISOString().replace(/[:.]/g, '-')}`;
        fs.renameSync(filePath, backupPath);
        console.error(`[safeJson] ${label || filePath} was corrupt (${err?.message || err}). Backed up to ${backupPath} and will use a fresh default - the old content was NOT deleted.`);
        return backupPath;
    } catch (e2) {
        console.error(`[safeJson] Failed to quarantine corrupt file ${filePath}: ${e2.message}`);
        return null;
    }
}

/**
 * Reads and JSON.parses `filePath`. Returns `fallbackValue` (a fresh copy,
 * via JSON round-trip so callers can't accidentally share/mutate a shared
 * default object across accounts) if the file doesn't exist. If it exists
 * but is corrupt/unreadable, quarantines it and returns `fallbackValue`.
 */
export function readJsonSafe(filePath, fallbackValue, { label } = {}) {
    const freshFallback = () => JSON.parse(JSON.stringify(fallbackValue));
    if (!fs.existsSync(filePath)) return freshFallback();
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        if (raw.trim() === '') throw new Error('file is empty');
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object') throw new Error('parsed value is not an object/array');
        return parsed;
    } catch (e) {
        quarantineCorruptFile(filePath, e, label);
        return freshFallback();
    }
}

/** Atomic write: temp file in the same directory, then rename over the real path. */
export function writeJsonAtomic(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpFile = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2));
    // Stage 14: retries transient Windows rename failures (EPERM/EBUSY/EACCES
    // from a file briefly held open by another process) - see atomicIO.js's
    // renameSyncRetrying() for why this never changes behavior on POSIX.
    renameSyncRetrying(tmpFile, filePath);
}
