/**
 * core/account/ConnectionManager.js
 * -----------------------------------------------------------------------
 * Stage 3 (Real Multi-Account Runtime), item #10.
 *
 * Deliberately thin. The Stage 3 brief is explicit (§39) that moving the
 * Baileys socket/event wiring into a class is NOT assumed safe, and to
 * make the least change necessary - main.js's ~200 lines of
 * connection.update handling (reconnect branches, logout/ban prompts,
 * dashboard/plugin bootstrapping on 'open', etc.) are untouched by
 * Stage 3. What moves here is only the *entry points* a Connection
 * Manager is supposed to expose (§10: connect/disconnect/restart/
 * getStatus) - each one delegates to the exact functions/state that
 * already existed in main.js (startBot(), runtime.sock.end(),
 * runtime.connectionState), it does not reimplement them.
 *
 * Split of responsibility (§10):
 *   AccountManager    -> account lifecycle (create/start/stop the worker process)
 *   ConnectionManager -> THIS account's WhatsApp connection lifecycle, from inside the worker
 *   AccountRuntime     -> live state (sock, connectionState, counters) that both read/write
 */

export class ConnectionManager {
    /**
     * @param {object} opts
     * @param {string} opts.accountId
     * @param {import('./AccountRuntime.js').AccountRuntime} opts.runtime
     * @param {() => Promise<void>} opts.connectFn     main.js's startBot - creates/re-creates the Baileys socket.
     * @param {() => Promise<void>} [opts.disconnectFn] Optional override; defaults to ending runtime.sock directly.
     */
    constructor({ accountId, runtime, connectFn, disconnectFn }) {
        if (!runtime) throw new Error('ConnectionManager requires a runtime (AccountRuntime instance)');
        if (typeof connectFn !== 'function') throw new Error('ConnectionManager requires connectFn');
        this.accountId = accountId;
        this.runtime = runtime;
        this._connectFn = connectFn;
        this._disconnectFn = disconnectFn;
    }

    /** One of: offline | starting | connecting | connected(open) | reconnecting | logged_out | failed | stopping - mirrors runtime.connectionState, which main.js already updates on every Baileys connection.update event (Stage 2, item #8). */
    getStatus() {
        return this.runtime.connectionState;
    }

    /** Delegates to main.js's startBot(). Safe to call again after disconnect() - that's exactly what main.js's own reconnect branches already do. */
    async connect() {
        return this._connectFn();
    }

    /** Ends the current Baileys socket (if any) without touching auth files - a disconnect is not a logout. */
    async disconnect() {
        if (this._disconnectFn) return this._disconnectFn();
        const sock = this.runtime.sock;
        if (sock) {
            try { sock.end(undefined); } catch (e) { /* already closed */ }
            this.runtime.setSock(null);
        }
        this.runtime.setConnectionState('close');
    }

    async restart() {
        await this.disconnect();
        return this.connect();
    }
}
