/**
 * core/account/AccountRuntime.js
 * -----------------------------------------------------------------------
 * Stage 2 (Account Context & Storage Refactor), item #8.
 *
 * Stage 1's audit flagged `main.js`'s file-scope `let sock`,
 * `reconnectCount`, `lastReconnectIso`, `reconnectTimestamps`, and
 * `lastImportantError` as the main reason only one account could ever run
 * per process: they're singletons, not per-account state.
 *
 * This class is the "abstraction" the Stage 2 brief asks for
 * (`runtime.accountId`, `runtime.sock`, `runtime.connectionState`,
 * `runtime.reconnectAttempts`) - it does NOT change any connection
 * behavior, timing, or the Baileys event wiring itself. It only gives
 * those few counters a home that isn't a bare module variable, so that a
 * future Account Manager (Stage 3+) can hold one AccountRuntime per
 * running account instead of main.js holding exactly one of everything.
 *
 * main.js still creates exactly one AccountRuntime today (Stage 2 is
 * single-account only) - see the `runtime` constant near the top of
 * main.js and its use inside recordReconnect()/recordImportantError()
 * and the dashboard status closures.
 */

export class AccountRuntime {
    constructor({ accountId }) {
        this.accountId = accountId;

        /** Set once startBot() creates the Baileys socket (see main.js). Null until then, and again after a clean shutdown/logout. */
        this.sock = null;

        /** Mirrors the connection.update lifecycle Baileys reports ('close' | 'connecting' | 'open'), same values main.js already tracked implicitly. */
        this.connectionState = 'close';

        this.lastSuccessfulConnectionIso = null;
        this.lastReconnectIso = null;
        this.reconnectAttempts = 0;

        // Bounded, short-lived timestamps window - identical pruning rule
        // (last hour, capped at 50) as the pre-Stage-2 module-level array.
        this.reconnectTimestamps = [];

        /** { message, at, source } | null - same shape main.js already used. */
        this.lastImportantError = null;

        /** Stage 3, item #25: set once main.js has sent its one READY IPC event, so a reconnect's re-run of startBot() doesn't send it again. */
        this.readySent = false;
    }

    setSock(sock) {
        this.sock = sock;
    }

    setConnectionState(state) {
        this.connectionState = state;
    }

    recordSuccessfulConnection() {
        this.lastSuccessfulConnectionIso = new Date().toISOString();
        this.connectionState = 'open';
    }

    recordReconnect() {
        this.reconnectAttempts += 1;
        this.lastReconnectIso = new Date().toISOString();
        const now = Date.now();
        this.reconnectTimestamps.push(now);
        const cutoff = now - 60 * 60 * 1000;
        while (
            this.reconnectTimestamps.length &&
            (this.reconnectTimestamps[0] < cutoff || this.reconnectTimestamps.length > 50)
        ) {
            this.reconnectTimestamps.shift();
        }
        return this.reconnectAttempts;
    }

    pruneReconnectWindow() {
        const cutoff = Date.now() - 60 * 60 * 1000;
        while (this.reconnectTimestamps.length && this.reconnectTimestamps[0] < cutoff) {
            this.reconnectTimestamps.shift();
        }
    }

    recordImportantError(source, err) {
        this.lastImportantError = {
            message: err?.message || String(err),
            at: new Date().toISOString(),
            source,
        };
        return this.lastImportantError;
    }
}
