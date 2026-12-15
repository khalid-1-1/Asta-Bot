/**
 * core/account/ControlServer.js
 * -----------------------------------------------------------------------
 * Stage 4, item #13/#14 (Live Control Channel).
 *
 * Problem this solves: `AccountManager` lives inside the Supervisor
 * process (index.js). The Dashboard runs inside a worker process (one
 * specific account's main.js) - see dashboard/server.js's own header for
 * why it was built that way in Stage 1-3. Those are two different OS
 * processes, so the Dashboard cannot just call `accountManager.startAccount()`
 * directly. Before Stage 4, the only way to change the registry was
 * `scripts/manage-account.js` editing database/accounts.json on disk,
 * which the running Supervisor never noticed until it was restarted.
 *
 * This is a small, dependency-free (Node's built-in `net` only) JSON-line
 * request/response server over a Unix domain socket. It is a thin
 * transport - every request it receives turns into exactly one call to
 * the SAME AccountManager instance the Supervisor is already using, so
 * there is no second source of truth and no new business logic here.
 *
 * Protocol: newline-delimited JSON.
 *   Request:  { "id": "...", "op": "start", "params": { "accountId": "acc_x" } }
 *   Response: { "id": "...", "ok": true,  "result": {...} }
 *          or { "id": "...", "ok": false, "error": "message" }
 *
 * Security: the socket is filesystem-permission-scoped (mode 0600, same
 * user only) rather than network-exposed - there is no TCP port to firewall
 * or accidentally expose. It never accepts or returns WhatsApp auth state,
 * keys, or credentials - only whatever AccountManager.getAccount()/
 * listAccounts() already expose (see that file's own comments on why
 * those never contain secrets).
 */

import net from 'net';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { resolveConfiguredSocketPath, socketCandidates, isNamedPipePath, writeEndpointFile, removeEndpointFile } from './socketPath.js';
import { CONTROL_OPS, dispatchControlOp } from './controlOps.js';

// Stage 7-8.1: the op list and dispatcher now live in controlOps.js so the
// in-process client used by the central Dashboard shares them.
const OPS = CONTROL_OPS;

export class ControlServer {
    /**
     * @param {object} opts
     * @param {import('./AccountManager.js').AccountManager} opts.accountManager
     * @param {string} [opts.socketPath] Defaults to <projectRoot>/database/supervisor.sock,
     *   or $HOME/.asta/supervisor.sock automatically when the project lives
     *   under Android shared storage (see core/account/socketPath.js).
     * @param {object} [opts.logger]
     */
    constructor({ accountManager, socketPath, logger }) {
        if (!accountManager) throw new Error('ControlServer requires an accountManager');
        this.accountManager = accountManager;
        // The path the operator asked for (explicit argument -> SUPERVISOR_SOCKET_PATH -> platform default).
        // start() may have to listen somewhere else; socketPath then holds where it REALLY listens.
        this.configuredSocketPath = resolveConfiguredSocketPath({ projectRoot: accountManager.projectRoot, explicit: socketPath });
        this.socketPath = this.configuredSocketPath;
        this.explicitSocketPath = Boolean(socketPath);
        this.bindAttempts = [];
        this.logger = logger || { info: (id, msg) => console.log(msg), warn: (id, msg) => console.warn(msg), error: (id, msg) => console.error(msg) };
        this.server = null;
    }

    /** True when something is already ACCEPTING connections on that path (a live Supervisor, not a stale file). */
    static _isLive(socketPath, timeoutMs = 800) {
        return new Promise((resolve) => {
            const probe = net.connect(socketPath);
            const done = (value) => { clearTimeout(timer); try { probe.destroy(); } catch (e) {} resolve(value); };
            const timer = setTimeout(() => done(false), timeoutMs);
            probe.once('connect', () => done(true));
            probe.once('error', () => done(false));
        });
    }

    async _listenOn(candidate) {
        // A Windows Named Pipe (see socketPath.js's header) isn't a real filesystem entry - there is no file
        // to pre-clean, no parent directory to create, and no POSIX permission bits to chmod.
        const isPipe = isNamedPipePath(candidate);
        if (!isPipe) {
            // A stale socket file from an unclean shutdown makes net.listen() fail with EADDRINUSE even though
            // nothing is listening. A LIVE one means a second Supervisor is starting: never steal its socket.
            if (fs.existsSync(candidate) && await ControlServer._isLive(candidate)) {
                const err = new Error(`another Supervisor is already listening on ${candidate}`);
                err.code = 'EADDRINUSE_LIVE';
                throw err;
            }
            try { fs.unlinkSync(candidate); } catch (e) { /* didn't exist - fine */ }
            fs.mkdirSync(path.dirname(candidate), { recursive: true });
        }
        const server = net.createServer((socket) => this._handleConnection(socket));
        try {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(candidate, () => {
                    server.removeListener('error', reject);
                    resolve();
                });
            });
        } catch (e) {
            // Never leave a half-created server registered - stop() would otherwise try to close it.
            try { server.close(); } catch (e2) {}
            throw e;
        }
        if (!isPipe) {
            try { fs.chmodSync(candidate, 0o600); } catch (e) { /* best-effort on platforms without POSIX perms */ }
        }
        return server;
    }

    async start() {
        // Try the configured path first; when the filesystem refuses it (EACCES/EPERM/ENOTSOCK/ENOENT/
        // ENAMETOOLONG - e.g. /var/run as a normal user, or Android shared storage) fall back to the next
        // location that can hold a socket and RECORD where we ended up (supervisor.endpoint.json) so clients
        // such as the install command find the real path instead of the one in .env.
        const candidates = this.explicitSocketPath
            ? [this.configuredSocketPath]
            : socketCandidates({ projectRoot: this.accountManager.projectRoot, configured: this.configuredSocketPath });
        this.bindAttempts = [];
        let lastError = null;
        for (const candidate of candidates) {
            try {
                this.server = await this._listenOn(candidate);
                this.socketPath = candidate;
                if (candidate !== this.configuredSocketPath) {
                    this.logger.warn(null, `Control channel could not use "${this.configuredSocketPath}" (${this.bindAttempts[0]?.code || 'error'}) - listening on "${candidate}" instead. Clients find it through database/supervisor.endpoint.json.`);
                }
                break;
            } catch (e) {
                lastError = e;
                this.bindAttempts.push({ path: candidate, code: e?.code || 'ERR', message: String(e?.message || e).slice(0, 160) });
                if (e?.code === 'EADDRINUSE_LIVE') break; // a second Supervisor must not silently pick another path
            }
        }
        if (!this.server) {
            const err = lastError || new Error('no usable control-channel path');
            err.attempts = this.bindAttempts;
            this.socketPath = this.configuredSocketPath;
            throw err;
        }
        this.endpointRecorded = writeEndpointFile(this.accountManager.projectRoot, this.socketPath);
        this.logger.info(null, `Control channel listening on ${this.socketPath}`);
        return this;
    }

    async stop() {
        if (!this.server) return;
        await new Promise((resolve) => this.server.close(resolve));
        if (!isNamedPipePath(this.socketPath)) {
            try { fs.unlinkSync(this.socketPath); } catch (e) {}
        }
        removeEndpointFile(this.accountManager.projectRoot);
        this.server = null;
    }

    _handleConnection(socket) {
        const rl = readline.createInterface({ input: socket });
        rl.on('line', async (line) => {
            let request;
            try {
                request = JSON.parse(line);
            } catch (e) {
                socket.write(JSON.stringify({ id: null, ok: false, error: 'Invalid JSON request' }) + '\n');
                return;
            }
            const { id = null, op, params = {} } = request || {};
            if (!OPS.has(op)) {
                socket.write(JSON.stringify({ id, ok: false, error: `Unknown op "${op}"` }) + '\n');
                return;
            }
            try {
                const result = await this._dispatch(op, params);
                socket.write(JSON.stringify({ id, ok: true, result }) + '\n');
            } catch (e) {
                socket.write(JSON.stringify({ id, ok: false, error: e.message || String(e), code: e.code && typeof e.code === 'string' ? e.code : undefined }) + '\n');
            }
        });
        socket.on('error', () => {}); // a client disconnecting mid-request is not a Supervisor-level error
    }

    async _dispatch(op, params) {
        return dispatchControlOp(this.accountManager, op, params);
    }
}
