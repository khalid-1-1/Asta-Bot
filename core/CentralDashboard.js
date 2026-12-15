/**
 * core/CentralDashboard.js
 * -----------------------------------------------------------------------
 * Stage 7-8.1 (Central Dashboard Migration).
 *
 * Owns the lifecycle of the ONE Dashboard that serves every account. It runs
 * inside the Supervisor process (index.js), NOT inside any Worker:
 *
 *      Caddy / Nginx  ->  Central Dashboard  ->  Supervisor  ->  Workers
 *
 * What this class adds on top of dashboard/server.js#startDashboard():
 *  - hands it an in-process Supervisor client, which selects "central mode"
 *    (see server.js) - one port, every account reachable via ?account=<id>;
 *  - loads dashboard/server.js lazily inside a try/catch, so a Dashboard that
 *    cannot import or bind can never stop the Supervisor or any Worker
 *    (§18: "Worker crash must not lead to Dashboard crash" and vice versa);
 *  - forwards Worker notifications (DASH_NOTIFY) into the central queue;
 *  - restarts the HTTP server if it dies unexpectedly (bounded, backed off);
 *  - stop()/restart() are safe to call repeatedly (graceful shutdown, tests).
 */
import { createInProcessSupervisorClient } from './account/InProcessSupervisorClient.js';

const NOTIFIER_BY_KIND = Object.freeze({
    error: 'notifyError',
    alert: 'notifyAlert',
    reconnect: 'notifyReconnect',
    plugin_failure: 'notifyPluginFailure',
    admin_action: 'notifyAdminAction',
    backup: 'notifyBackupResult',
});

export class CentralDashboard {
    /**
     * @param {object} opts
     * @param {import('./account/AccountManager.js').AccountManager} opts.accountManager
     * @param {object} [opts.logger] { info, warn, error } (single-string messages)
     * @param {() => Promise<any>} [opts.loadServer] Injectable for tests.
     * @param {() => Promise<any>} [opts.loadNotifications] Injectable for tests.
     * @param {number} [opts.maxAutoRestarts]
     * @param {number} [opts.restartDelayMs]
     * @param {object} [opts.clientOptions] Passed to createInProcessSupervisorClient.
     */
    constructor({ accountManager, logger, loadServer, loadNotifications, maxAutoRestarts = 3, restartDelayMs = 2000, clientOptions = {} }) {
        if (!accountManager) throw new Error('CentralDashboard requires an accountManager');
        this.accountManager = accountManager;
        this.logger = logger || { info: console.log, warn: console.warn, error: console.error };
        this._loadServer = loadServer || (() => import('../dashboard/server.js'));
        this._loadNotifications = loadNotifications || (() => import('../dashboard/lib/notifications.js'));
        this.maxAutoRestarts = maxAutoRestarts;
        this.restartDelayMs = restartDelayMs;
        this.client = createInProcessSupervisorClient(accountManager, clientOptions);

        this._server = null;        // http.Server, once started
        this._mod = null;           // dashboard/server.js module
        this._notifications = null;
        this._stopping = false;
        this._autoRestarts = 0;
        this._restartTimer = null;
        this._lastGoodAt = 0;
    }

    /**
     * Starts the Dashboard. Resolves with `{ started, port }`; never throws -
     * a Dashboard failure is reported, not propagated.
     */
    async start() {
        if (this._server) return { started: true, port: this.getPort() };
        this._stopping = false;
        try {
            this._mod = this._mod || await this._loadServer();
            try { this._notifications = this._notifications || await this._loadNotifications(); } catch (e) { this._notifications = null; }
            // Worker notifications -> the ONE central queue.
            this.accountManager.onDashboardNotification = (accountId, kind, text) => this._forwardNotification(accountId, kind, text);

            const result = await new Promise((resolve) => {
                let settled = false;
                const done = (value) => { if (!settled) { settled = true; resolve(value); } };
                let server = null;
                try {
                    server = this._mod.startDashboard(null, {
                        supervisor: this.client,
                        onListening: (port) => done({ started: true, port }),
                        onListenError: (err) => done({ started: false, error: err }),
                        onServerError: (err) => this.logger.error(`Central Dashboard server error: ${err?.message || err}`),
                    });
                } catch (err) {
                    return done({ started: false, error: err });
                }
                if (!server) return done({ started: false, disabled: true }); // DASHBOARD_ENABLED=false
                this._server = server;
                server.once('close', () => this._onServerClosed(server));
            });

            if (!result.started) {
                this._server = null;
                if (!result.disabled) this.logger.error(`Central Dashboard failed to start: ${result.error?.message || result.error}. Accounts keep running without it.`);
                return result;
            }
            this._lastGoodAt = Date.now();
            this.logger.success ? this.logger.success(`Central Dashboard ready on port ${result.port}`) : this.logger.info(`Central Dashboard ready on port ${result.port}`);
            return result;
        } catch (err) {
            this._server = null;
            this.logger.error(`Central Dashboard failed to start: ${err?.message || err}. Accounts keep running without it.`);
            return { started: false, error: err };
        }
    }

    async stop() {
        this._stopping = true;
        if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
        this.accountManager.onDashboardNotification = null;
        const mod = this._mod;
        this._server = null;
        if (mod?.stopDashboard) {
            try { await mod.stopDashboard(); } catch (e) { /* best-effort */ }
        }
    }

    /** Stop + start again inside the same process (sessions are dropped; accounts/Workers are untouched). */
    async restart() {
        await this.stop();
        return this.start();
    }

    isRunning() {
        return Boolean(this._server) && Boolean(this._mod?.isDashboardRunning?.());
    }

    getPort() {
        return this._mod?.getDashboardPort?.() ?? null;
    }

    _forwardNotification(accountId, kind, text) {
        const n = this._notifications;
        const fnName = NOTIFIER_BY_KIND[kind];
        if (!n || !fnName || typeof n[fnName] !== 'function') return;
        const tagged = `[${accountId}] ${text}`;
        if (kind === 'backup') n[fnName](tagged, true);
        else n[fnName](tagged);
    }

    _onServerClosed(server) {
        if (this._stopping || server !== this._server) return;
        this._server = null;
        // Reset the budget after a healthy stretch so a rare crash a day
        // apart never exhausts it.
        if (Date.now() - this._lastGoodAt > 5 * 60 * 1000) this._autoRestarts = 0;
        if (this._autoRestarts >= this.maxAutoRestarts) {
            this.logger.error(`Central Dashboard stopped unexpectedly and the auto-restart limit (${this.maxAutoRestarts}) was reached. Accounts keep running; restart the Supervisor to bring the Dashboard back.`);
            return;
        }
        this._autoRestarts += 1;
        const delay = this.restartDelayMs * this._autoRestarts;
        this.logger.warn(`Central Dashboard stopped unexpectedly - restarting in ${delay}ms (attempt ${this._autoRestarts}/${this.maxAutoRestarts}).`);
        this._restartTimer = setTimeout(async () => {
            this._restartTimer = null;
            if (this._stopping) return;
            try { await this._mod?.stopDashboard?.(); } catch (e) { /* reset module state */ }
            await this.start();
        }, delay);
        this._restartTimer.unref?.();
    }
}

export default { CentralDashboard };
