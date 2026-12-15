/**
 * core/security/auditLog.js
 * -----------------------------------------------------------------------
 * Per-account security audit trail: <account data dir>/security-audit.jsonl
 * (one JSON object per line).
 *
 * Each entry says WHAT happened, WHEN, in which chat, who did it / who it hit,
 * which action was taken and how it ended:
 *   { ts, type, group, actor, target, action, result, details }
 *
 * What is deliberately NOT logged: message text, passwords, tokens, API
 * keys, full links (only the host), phone numbers beyond the JID itself that
 * is needed to identify the member. Anything in `details` that looks like a
 * secret key is dropped and long strings are cut, so a careless caller
 * cannot leak sensitive data into the log.
 *
 * The file is size-capped: past MAX_BYTES it is rotated once
 * (security-audit.1.jsonl, the previous rotation is overwritten), so it can
 * never fill the disk. Logging never throws into the caller.
 */

import fs from 'fs';
import path from 'path';

export const AUDIT_FILE = 'security-audit.jsonl';
export const MAX_BYTES = 512 * 1024;
const SECRET_KEY = /pass|pwd|secret|token|apikey|api_key|authorization|cookie|session|creds/i;
const MAX_STRING = 200;

/** 201012345678@s.whatsapp.net -> 2010****5678 (for display in chat; the log itself keeps the id). */
export function maskId(id) {
  const digits = String(id ?? '').split('@')[0].split(':')[0];
  if (digits.length <= 6) return digits ? `${digits.slice(0, 2)}***` : '';
  return `${digits.slice(0, 4)}****${digits.slice(-4)}`;
}

function cleanId(id) {
  if (!id) return null;
  return String(id).replace(/:\d+(?=@)/, '').slice(0, 80);
}

function cleanDetails(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 3) return undefined;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => cleanDetails(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) {
      if (SECRET_KEY.test(k)) continue;
      const c = cleanDetails(v, depth + 1);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return undefined;
}

export function createAuditLog(dataDir, { now = Date.now, maxBytes = MAX_BYTES } = {}) {
  if (!dataDir) throw new Error('createAuditLog: dataDir is required');
  const file = path.join(dataDir, AUDIT_FILE);
  const rotated = path.join(dataDir, 'security-audit.1.jsonl');

  function rotateIfNeeded() {
    try {
      if (fs.statSync(file).size >= maxBytes) fs.renameSync(file, rotated);
    } catch { /* file missing: nothing to rotate */ }
  }

  /** @returns {object|null} the stored entry, or null if logging failed (never throws) */
  function log({ type, group, actor, target, action, result, details }) {
    try {
      const entry = {
        ts: new Date(now()).toISOString(),
        type: String(type || 'event').slice(0, 60),
        group: group ? String(group).slice(0, 80) : null,
        actor: cleanId(actor),
        target: Array.isArray(target) ? target.slice(0, 20).map(cleanId) : cleanId(target),
        action: action ? String(action).slice(0, 60) : null,
        result: result ? String(result).slice(0, 60) : null,
        details: cleanDetails(details) ?? null,
      };
      fs.mkdirSync(dataDir, { recursive: true });
      rotateIfNeeded();
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
      return entry;
    } catch {
      return null;
    }
  }

  /** Newest-last list of the most recent `n` entries (skips unparsable lines). */
  function readRecent(n = 10, { type } = {}) {
    try {
      const size = fs.statSync(file).size;
      const len = Math.min(size, 128 * 1024);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split('\n').filter(Boolean);
      if (size > len) lines.shift(); // first line may be cut in half
      const out = [];
      for (const line of lines) {
        try {
          const e = JSON.parse(line);
          if (!type || e.type === type) out.push(e);
        } catch { /* skip */ }
      }
      return out.slice(-n);
    } catch {
      return [];
    }
  }

  return { log, readRecent, file };
}

export default { createAuditLog, maskId };
