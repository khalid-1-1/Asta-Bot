/**
 * core/account/ipc.js
 * -----------------------------------------------------------------------
 * Stage 3 (Real Multi-Account Runtime), item #25.
 *
 * A small, named vocabulary for the process.send()/process.on('message')
 * traffic between the Supervisor (index.js, via AccountManager) and each
 * per-account Worker (main.js). Nothing here changes *what* happens on
 * either side - it just gives the existing ad-hoc bare-string messages
 * ('reset', 'ready', 'uptime' - all pre-Stage-3, still sent as-is for
 * compatibility) a structured, typed sibling for the new lifecycle events
 * Stage 3 needs (connect/disconnect/crash/stop reporting per account).
 *
 * Message shape: { type, accountId, at, ...payload }
 * `type` is always one of the constants below. `accountId` and `at` are
 * added automatically by the send helpers so callers never forget them.
 */

/** Supervisor → Worker */
export const ToWorker = Object.freeze({
    STOP: 'STOP',       // asks the worker to run its existing gracefulShutdown() and exit(0)
    STATUS: 'STATUS',   // asks the worker to report its current state
    PING: 'PING',       // liveness check
    PAIR: 'PAIR',       // Stage 4: supplies { phoneNumber, code? } so the worker can call requestPairingCode() without terminal input
    // Stage 7-8 FINAL §1a/§2/§3: a generic, name-based RPC so the ONE
    // central Dashboard (started once, from index.js) can ask a specific
    // account's Worker to run one of its own local dashboard-context
    // functions (getBotStatus/getStats/getPlugins/reloadAllPlugins/etc -
    // see main.js's buildDashboardContext()) and return the result, since
    // that data is computed live in the Worker's own memory and was never
    // persisted anywhere the Supervisor could just read. `method` must be
    // an own, own-enumerable function on that context object - anything
    // else is rejected Worker-side (see main.js's handler) rather than
    // silently no-op'd, so a typo'd method name surfaces as a clear error
    // instead of a hang.
    DASH_QUERY: 'DASH_QUERY', // { requestId, method, args }
    UPDATE_REPORT: 'UPDATE_REPORT',
});

/** Worker → Supervisor */
export const ToSupervisor = Object.freeze({
    READY: 'READY',             // worker finished bootstrapSystem() and is about to connect
    CONNECTED: 'CONNECTED',     // Baileys connection.update fired 'open'
    DISCONNECTED: 'DISCONNECTED', // Baileys connection.update fired 'close' and is retrying
    LOGGED_OUT: 'LOGGED_OUT',   // Baileys reported DisconnectReason.loggedOut
    ERROR: 'ERROR',             // a recordable error the Supervisor should know about
    STATUS: 'STATUS',           // reply to a STATUS request
    PONG: 'PONG',                // reply to PING
    // Stage 4 - pairing lifecycle (item #15/#16), no QR image in this
    // codebase's Baileys usage (printQRInTerminal is always false; this
    // project pairs via requestPairingCode(), not a scanned QR) - so what
    // gets surfaced to the Dashboard is a short pairing CODE, not an image.
    PAIRING_WAITING: 'PAIRING_WAITING', // worker has no phone number yet and is waiting for one (Dashboard or, if it owns the terminal, an operator)
    PAIRING_CODE: 'PAIRING_CODE',       // { phoneNumberMasked, code } - the code to type into WhatsApp
    PAIRING_FAILED: 'PAIRING_FAILED',   // requestPairingCode() itself threw
    // Reply half of ToWorker.DASH_QUERY above.
    DASH_REPLY: 'DASH_REPLY', // { requestId, ok, result?, error? }
    // Stage 7-8.1: a Worker's own dashboard notifications (reconnect,
    // error, self-healing, ...) used to land in that Worker's private
    // in-memory queue. With ONE central Dashboard they are pushed to the
    // Supervisor instead, which forwards them to the central queue.
    // { kind, text } - kind must be one of NOTIFY_KINDS (dashboardMethods.js).
    DASH_NOTIFY: 'DASH_NOTIFY',
    UPDATE_REQUEST: 'UPDATE_REQUEST',
});

/** Sent by a Worker (main.js) - wraps process.send() so a missing IPC channel never throws. */
export function sendToSupervisor(type, payload = {}) {
    try {
        process.send?.({ type, accountId: process.env.ASTA_ACCOUNT_ID || null, at: new Date().toISOString(), ...payload });
    } catch (e) { /* no IPC channel (e.g. run standalone) - nothing to do */ }
}

/** Sent by the Supervisor (AccountManager) to one worker's child handle. */
export function sendToWorker(child, type, payload = {}) {
    try {
        child?.send?.({ type, at: new Date().toISOString(), ...payload });
    } catch (e) { /* worker already exited / channel closed */ }
}

/** True if `msg` is a structured IPC message of the given type. Bare legacy strings ('reset', 'ready', 'uptime') are never structured, so this safely returns false for them. */
export function isType(msg, type) {
    return Boolean(msg) && typeof msg === 'object' && msg.type === type;
}

/** Stage 4, item #17/§38 (Security) - never send/expose a full phone number to the Dashboard or any API response. Keeps the first 3 and last 2 digits, masks the rest: "9647701234567" -> "964•••••••67". */
export function maskPhoneNumber(phoneNumber) {
    const digits = String(phoneNumber || '').replace(/[^0-9]/g, '');
    if (digits.length <= 5) return '•'.repeat(digits.length);
    return `${digits.slice(0, 3)}${'•'.repeat(digits.length - 5)}${digits.slice(-2)}`;
}
