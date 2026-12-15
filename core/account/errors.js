/**
 * core/account/errors.js
 * -----------------------------------------------------------------------
 * Stage 7-8.1 (Central Dashboard Migration).
 *
 * Typed errors for the Dashboard -> Supervisor -> Worker path. The central
 * Dashboard maps `code` to an HTTP status and a fixed, safe message, so an
 * error raised deep inside a Worker (which may contain a filesystem path or
 * other internal detail) never reaches the browser verbatim.
 */

export const ErrorCodes = Object.freeze({
    ACCOUNT_NOT_FOUND: 'ACCOUNT_NOT_FOUND',   // id is not in the registry
    ACCOUNT_OFFLINE: 'ACCOUNT_OFFLINE',       // account exists but has no live worker
    WORKER_TIMEOUT: 'WORKER_TIMEOUT',         // worker did not reply in time
    WORKER_EXITED: 'WORKER_EXITED',           // worker died while a request was in flight
    WORKER_ERROR: 'WORKER_ERROR',             // worker replied with an error
    WORKER_BUSY: 'WORKER_BUSY',               // too many in-flight requests for this worker
    BAD_REQUEST: 'BAD_REQUEST',               // unknown method / malformed request
    ACCOUNT_ALREADY_RUNNING: 'ACCOUNT_ALREADY_RUNNING', // start was asked for an account that is already running/starting
    SUPERVISOR_TIMEOUT: 'SUPERVISOR_TIMEOUT', // a Supervisor operation exceeded its deadline
    // Stage 9 (multi-user SaaS)
    ACCOUNT_LIMIT: 'ACCOUNT_LIMIT',           // MAX_ACCOUNTS reached - no room for another account
    OWNER_HAS_ACCOUNT: 'OWNER_HAS_ACCOUNT',   // 1 user = 1 bot account; this owner already has one
    PAIRING_BLOCKED: 'PAIRING_BLOCKED',       // the number guard refused this number (reason in `reason`)
});

export class AccountError extends Error {
    /**
     * @param {string} code One of ErrorCodes.
     * @param {string} message Safe, human-readable text (no paths/stacks).
     * @param {{accountId?: string}} [extra]
     */
    constructor(code, message, extra = {}) {
        super(message);
        this.name = 'AccountError';
        this.code = code;
        this.accountId = extra.accountId || null;
        this.reason = extra.reason || null;
        this.retryAfterMs = extra.retryAfterMs || 0;
    }
}

/**
 * Strips things that must never be shown to a browser out of an error
 * message: absolute POSIX/Windows paths, and anything that looks like a
 * stack frame. Also caps the length.
 */
export function sanitizeErrorMessage(message, maxLen = 200) {
    let text = String(message ?? '').split('\n')[0];
    text = text.replace(/\bat\s+\S+\s+\(.*\)/g, '');
    text = text.replace(/(?:[A-Za-z]:\\|\\\\)[^\s'"`)]+/g, '<path>');
    text = text.replace(/\/(?:[\w.@~+-]+\/)+[\w.@~+-]*/g, '<path>');
    text = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (text.length > maxLen) text = `${text.slice(0, maxLen)}…`;
    return text || 'Unknown error';
}

export default { AccountError, ErrorCodes, sanitizeErrorMessage };
