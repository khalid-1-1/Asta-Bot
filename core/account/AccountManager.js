/**
 * core/account/AccountManager.js
 * -----------------------------------------------------------------------
 * Stage 3 (Real Multi-Account Runtime).
 *
 * Owns ACCOUNT lifecycle, not WhatsApp connection lifecycle (that split is
 * deliberate - see ConnectionManager.js and this file's header there).
 * Runs inside the Supervisor process (index.js) - this is the "random
 * global singleton inside main.js" the Stage 3 brief explicitly says not
 * to build; main.js still only ever knows about the one account it was
 * forked for (see AccountContext/AccountRuntime, unchanged from Stage 2).
 *
 * Responsibilities:
 *  - Account Registry (database/accounts.json): which accounts exist,
 *    their metadata (id, status, createdAt, lastConnectedAt, lastSeenAt).
 *    Never WhatsApp credentials or any secret - see writeRegistry() below.
 *  - Account creation/deletion (filesystem + registry, per Stage 2's
 *    accounts/<id>/{auth,data,logs,cache}/config.json layout).
 *  - Process-per-account: fork()'s one main.js worker per running
 *    account, tracks its pid/status/restartCount/lastError, and applies
 *    an exponential-backoff restart policy that is scoped to that one
 *    account - a crash or reconnect storm on one account never touches
 *    any other account's worker.
 *  - Graceful stop: sends a structured STOP message (core/account/ipc.js)
 *    that main.js answers by running its own already-existing
 *    gracefulShutdown() and exiting cleanly; if the worker doesn't exit
 *    within stopTimeoutMs, it is force-killed.
 */

import { notifyDevGroup } from '../devGroup.js';
import fs from 'fs-extra';
import path from 'path';
import { fork } from 'child_process';
import crypto from 'crypto';
import readline from 'readline';
import { AccountContext, DEFAULT_ACCOUNT_ID } from './AccountContext.js';
import { ToWorker, ToSupervisor, sendToWorker, isType } from './ipc.js';
import { AccountError, ErrorCodes, sanitizeErrorMessage } from './errors.js';
import { isAllowedWorkerMethod, NOTIFY_KINDS } from './dashboardMethods.js';
import { getScopedLogger, setScopeThemeColor } from '../terminalLogger.js';
import { getSelectedThemeName, getThemeColorSync, migrateLegacyThemeSettings } from './themeConfig.js';
import * as accountSettings from './accountSettings.js';
import * as commandOverrides from '../commandOverrides.js';
import { createNumberGuard, NumberGuardError } from '../install/numberGuard.js';
import { createUpdateCoordinator } from './updateAll.js';

const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9_-]{3,64}$/;

/** Rejects anything that isn't a plain, filesystem-safe token - no path separators, no "..", no leading dot. Throws on any violation instead of silently sanitizing, so a bad id is never partially trusted. */
export function validateAccountId(id) {
    if (typeof id !== 'string' || !ACCOUNT_ID_PATTERN.test(id)) {
        throw new Error(`Invalid account id: ${JSON.stringify(id)} (must match ${ACCOUNT_ID_PATTERN})`);
    }
    if (id.includes('..') || id.includes('/') || id.includes('\\') || id === '.' || id === '..') {
        throw new Error(`Invalid account id: ${JSON.stringify(id)} (path traversal characters are not allowed)`);
    }
    return id;
}

const OWNER_ID_PATTERN = /^[A-Za-z0-9_-]{6,64}$/;

/** An owner (Dashboard user) id is an opaque, backend-generated token - same shape rules as an account id, no path characters. */
export function validateOwnerUserId(id) {
    if (typeof id !== 'string' || !OWNER_ID_PATTERN.test(id)) {
        throw new AccountError(ErrorCodes.BAD_REQUEST, 'Invalid owner id');
    }
    return id;
}

/** acc_ + 12 hex chars from crypto.randomBytes - unique, filesystem-safe, carries no WhatsApp number or personal data, and always passes validateAccountId(). */
export function generateAccountId() {
    return `acc_${crypto.randomBytes(6).toString('hex')}`;
}

const DEFAULT_BACKOFF_MS = [1000, 2000, 5000, 10000, 30000, 60000];

// Fix #6 - an account that connects, drops, connects, drops every few minutes
// read "healthy" in every gap because restartCount resets on each successful
// connect. These two counters look at reconnects over a rolling window
// instead, so a flapping account stays visibly unhealthy between drops.
const RECONNECT_WINDOW_MS = 10 * 60 * 1000;
const RECONNECT_DEGRADED_AT = 3;

// Fix #7 - lastSeenAt is written on activity, not only on status transitions.
// Throttled so a chatty worker can't turn this into a write per message.
const LAST_SEEN_WRITE_MS = 30 * 1000;

function parseBackoffEnv(raw, fallback) {
    if (!raw) return fallback;
    const parsed = raw.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n) && n >= 0);
    return parsed.length ? parsed : fallback;
}

export class AccountManager {
    /**
     * @param {object} opts
     * @param {string} opts.projectRoot
     * @param {string} opts.workerEntry       Absolute path to the script each account worker runs (main.js in production; a test fixture in tests).
     * @param {string} [opts.registryPath]    Defaults to <projectRoot>/database/accounts.json
     * @param {object} [opts.logger]          Defaults to console-based logging, tagged per account.
     * @param {number} [opts.maxRestartAttempts]
     * @param {number[]} [opts.restartBackoffMs]
     * @param {number} [opts.stopTimeoutMs]
     * @param {number} [opts.maxAccounts]
     * @param {(accountId: string, kind: string, text: string) => void} [opts.onDashboardNotification]
     *   Stage 7-8.1: called when a Worker pushes a DASH_NOTIFY message.
     * @param {number} [opts.maxPendingQueries] Max in-flight DASH_QUERYs per worker.
     */
    constructor({
        projectRoot,
        workerEntry,
        registryPath,
        logger,
        maxRestartAttempts = parseInt(process.env.MAX_RESTART_ATTEMPTS || '8', 10),
        restartBackoffMs = parseBackoffEnv(process.env.WORKER_RESTART_BACKOFF, DEFAULT_BACKOFF_MS),
        stopTimeoutMs = parseInt(process.env.WORKER_STOP_TIMEOUT_MS || '10000', 10),
        maxAccounts = parseInt(process.env.MAX_ACCOUNTS || '20', 10),
        onDashboardNotification = null,
        maxPendingQueries = parseInt(process.env.DASHBOARD_MAX_PENDING_QUERIES || '32', 10),
        numberGuard = null,
    } = {}) {
        if (!projectRoot) throw new Error('AccountManager requires projectRoot');
        if (!workerEntry) throw new Error('AccountManager requires workerEntry');

        this.projectRoot = projectRoot;
        this.workerEntry = workerEntry;
        this.registryPath = registryPath || path.join(projectRoot, 'database', 'accounts.json');
        this.maxRestartAttempts = maxRestartAttempts;
        this.restartBackoffMs = restartBackoffMs;
        this.stopTimeoutMs = stopTimeoutMs;
        this.maxAccounts = maxAccounts;
        this.logger = logger || this._defaultLogger();
        // Stage 6.1.2 fix: serializes every _saveRegistry() call so two
        // concurrent saves (very plausible right around deleteAccount() -
        // see _saveRegistry()'s own comment) can never race each other.
        this._registrySaveQueue = Promise.resolve();
        // Stage 9: createAccount()/ensureAccountForOwner() run one at a time.
        // Both are async (directory creation + registry save), so without
        // this two concurrent registrations could both pass the "does this
        // owner already have an account / is there room" check before either
        // one is written - the duplicate-provisioning race.
        this._createQueue = Promise.resolve();
        // Stage 9: per-account serialization of settings writes, so two
        // Dashboard requests for the same account can never interleave their
        // read-modify-write of accounts/<id>/config.json.
        this._settingsQueues = new Map();
        // Command Control: overrides writes are serialized (one file, many Dashboard requests).
        this._overridesQueue = Promise.resolve();

        /** accountId -> { context: AccountContext, worker: WorkerHandle | null } */
        this.accounts = new Map();
        this._registry = null; // loaded lazily by init()
        this._shuttingDown = false;
        // Stage 7-8 FINAL §1a/§2/§3: pending DASH_QUERY round-trips,
        // requestId -> { resolve, reject, timer }. See queryWorkerDashboard()
        // below and _onWorkerMessage()'s DASH_REPLY branch.
        this._dashboardQueries = new Map();
        // Stage 7-8.1: set by index.js once the ONE central Dashboard exists.
        this.onDashboardNotification = onDashboardNotification;
        this.maxPendingQueries = maxPendingQueries;
        this.numberGuard = numberGuard || createNumberGuard({ filePath: path.join(projectRoot, 'database', 'number-registry.json') });
    }

    // Stage 5: falls back to the same centralized, single-tag terminal
    // logger everything else uses (core/terminalLogger.js) instead of
    // building its own "[Account: x] " string - see that file's header
    // for why only it is allowed to do that. index.js always supplies its
    // own logger in production; this fallback only matters for tests/
    // scripts that construct an AccountManager without one.
    _defaultLogger() {
        return {
            info: (id, msg) => getScopedLogger(id || 'system').info(msg),
            warn: (id, msg) => getScopedLogger(id || 'system').warn(msg),
            error: (id, msg) => getScopedLogger(id || 'system').error(msg),
        };
    }

    _reconcileNumberRegistry() {
        try {
            const linked = [];
            for (const [id, entry] of this.accounts) {
                const credsPath = path.join(entry.context.paths.auth, 'creds.json');
                try {
                    const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
                    const me = creds?.me?.id;
                    if (me) linked.push({ accountId: id, phoneNumber: String(me) });
                } catch (e) { /* not paired yet, or unreadable */ }
            }
            const report = this.numberGuard.reconcile(linked);
            for (const c of report.conflicts) {
                this.logger.warn(c.accountId, 'Linked number is already registered to another account.');
            }
        } catch (e) {
            this.logger.warn(null, `Number registry reconcile skipped: ${e.message}`);
        }
    }

    // --- Registry -----------------------------------------------------

    /** Loads database/accounts.json (creating an empty one if missing), then - Stage 2 compatibility, §22 - registers "default" if the registry is completely empty so a fresh checkout behaves exactly as before with zero setup. Call once at Supervisor boot. */
    async init() {
        await fs.ensureDir(path.dirname(this.registryPath));
        if (!(await fs.pathExists(this.registryPath))) {
            this._registry = { accounts: {} };
            await this._saveRegistry();
        } else {
            try {
                this._registry = await fs.readJson(this.registryPath);
                if (!this._registry || typeof this._registry !== 'object') throw new Error('registry root is not an object');
                if (!this._registry.accounts || typeof this._registry.accounts !== 'object') this._registry.accounts = {};
            } catch (e) {
                this.logger.error(null, `Registry at ${this.registryPath} is unreadable/corrupt (${e.message}); starting a fresh one. The old file was left on disk for inspection.`);
                this._registry = { accounts: {} };
            }
        }

        // Stage 4, item #9: don't assume an existing account's on-disk
        // layout is complete (a partial checkout, an interrupted creation
        // from an older stage, a hand-edited registry...). ensureDirectories()
        // is fully idempotent and never overwrites a file that's already
        // there and valid (see AccountContext / AccountDataInitializer),
        // so repairing every account on every startup is always safe.
        for (const id of Object.keys(this._registry.accounts)) {
            const context = new AccountContext({ id, projectRoot: this.projectRoot });
            context.ensureDirectories();
            const report = context.lastDataInitReport;
            if (report && (report.created.length || report.repaired.length)) {
                this.logger.info(id, `Startup data check: created [${report.created.join(', ') || '-'}], repaired [${report.repaired.join(', ') || '-'}].`);
            }
            this.accounts.set(id, { context, worker: null });
        }

        // Stage 9: (a) the Console theme/sound left accounts/<id>/config.json
        // for the operator-level database/console.json; (b) every account owns
        // its own bot settings (prefix / on-off / mode). Both migrations are
        // idempotent and never overwrite anything that is already in place.
        try {
            const report = migrateLegacyThemeSettings(this.projectRoot, Object.keys(this._registry.accounts));
            if (report.seeded || report.stripped.length) {
                this.logger.info(null, `Console theme migration: seeded=${report.seeded}, moved out of account configs [${report.stripped.join(', ') || '-'}].`);
            }
        } catch (e) {
            this.logger.warn(null, `Console theme migration skipped: ${e.message}`);
        }
        for (const [id, entry] of this.accounts) {
            try { this._seedSettings(id, entry.context); } catch (e) { this.logger.warn(id, `Settings seeding skipped: ${e.message}`); }
        }

        this._reconcileNumberRegistry();

        if (Object.keys(this._registry.accounts).length === 0) {
            await this.createAccount(DEFAULT_ACCOUNT_ID);
        }

        return this;
    }

    /**
     * Gives an account the `settings` block of its own config.json if it has
     * none. The ORIGINAL "default" account keeps the prefix / on-off / mode it
     * had in the old shared asta/config.js (read once as text); every other
     * account starts from the plain defaults.
     */
    _seedSettings(id, context) {
        if (accountSettings.hasStoredSettings(context.paths.config)) return false;
        let initial = {};
        if (id === DEFAULT_ACCOUNT_ID) {
            try {
                initial = accountSettings.parseLegacyConfigSource(fs.readFileSync(path.join(this.projectRoot, 'asta', 'config.js'), 'utf8'));
            } catch (e) { /* no legacy file - defaults */ }
        }
        const record = fs.existsSync(context.paths.config) ? (() => { try { return fs.readJsonSync(context.paths.config); } catch (e) { return {}; } })() : context.toRecord();
        record.settings = accountSettings.normalizeStoredSettings(initial);
        delete record.theme;
        delete record.sound;
        accountSettings.writeRecordAtomic(context.paths.config, record);
        return true;
    }

    async _saveRegistry() {
        // Registry entries are metadata only (id/status/timestamps) by
        // construction - see createAccount()/_touchRecord() below, which
        // never write auth keys, passwords, or any credential into
        // this._registry. Nothing here needs to be scrubbed before writing.
        //
        // Stage 6.1 fix, item #9: this used to be a single direct
        // fs.writeJson() straight onto the real file - a crash/power-loss
        // mid-write left database/accounts.json truncated and unreadable,
        // with no way back short of hand-editing it (init() would then log
        // "unreadable/corrupt" and silently start a fresh, EMPTY registry,
        // forgetting every account that existed). Now: write to a .tmp
        // file, validate it actually parses back to the same data, THEN
        // rename() it over the real file. rename() on the same filesystem
        // is atomic on every OS this project targets (Linux/Termux) - the
        // real file is either the fully-old version or the fully-new one,
        // never a partial write, no matter when a crash happens.
        //
        // Stage 6.1.2 fix: that atomicity guarantee only holds for ONE
        // save at a time. This method is called from several places that
        // can legitimately fire close together - most importantly,
        // deleteAccount() calls stopAccount() -> that Worker's 'exit'
        // event handler (_onWorkerExit) fires an UN-AWAITED
        // "this._saveRegistry().catch(() => {})" the moment it sees the
        // process exit, and then deleteAccount() itself calls (and
        // awaits) _saveRegistry() again right after, once the id is
        // removed from the registry. Both calls used to write to the
        // exact same literal ".tmp" path - if their writeFile()/rename()
        // pairs interleaved (call A's write, call B's write, call B's
        // rename, call A's rename), A's STALE data would win and get
        // written over B's, even though B ran second and awaited
        // completion. In deleteAccount()'s case, that meant the account's
        // own directory really was deleted from disk, but
        // database/accounts.json could end up still listing it - which
        // resurrects the account (AccountContext recreates its missing
        // directories) the next time the Supervisor restarts, and can
        // simply look like "I deleted it and it didn't delete" if init()
        // happens to run again soon after (e.g. a crash/restart in
        // between). Every call is now funneled through a single queue
        // (this._registrySaveQueue) so saves always run one at a time, in
        // call order, and each one uses its own uniquely-named tmp file
        // (extra defense in depth on top of the queue, not a substitute
        // for it) so two in-flight saves can never collide on one path.
        const run = () => this._saveRegistryNow();
        const queued = this._registrySaveQueue.then(run, run); // run this save whether or not the previous one succeeded
        this._registrySaveQueue = queued.catch(() => {}); // never let one failed save break the chain for later calls
        return queued;
    }

    async _saveRegistryNow() {
        await this._backupRegistryIfNeeded();
        const tmpPath = `${this.registryPath}.tmp.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const json = JSON.stringify(this._registry, null, 2);
        JSON.parse(json); // fail loudly here, before ever touching a file, if this._registry somehow became non-serializable
        await fs.writeFile(tmpPath, json, 'utf8');
        await fs.rename(tmpPath, this.registryPath);
    }

    // Stage 6.1 fix, item #10: one extra safety net on top of the atomic
    // write above - a rolling daily snapshot under database/backups/, so
    // "accidentally wrote back the wrong thing" (a bad edit, a bug in a
    // future stage, not just a crash) is still recoverable a day later.
    // Deliberately ONE file per calendar day, not one per save (this can
    // be called many times a minute during normal operation) - the first
    // save of a new day copies the PREVIOUS day's final state forward
    // before applying today's change, then every later save that day is a
    // no-op here. Best-effort: a backup failure never blocks the real
    // (atomic) save above.
    async _backupRegistryIfNeeded() {
        try {
            if (!(await fs.pathExists(this.registryPath))) return; // nothing to back up yet (first-ever init())
            const backupsDir = path.join(this.projectRoot, 'database', 'backups');
            await fs.ensureDir(backupsDir);
            const dateStr = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
            const backupPath = path.join(backupsDir, `accounts-${dateStr}.json`);
            if (await fs.pathExists(backupPath)) return; // already have today's snapshot
            await fs.copy(this.registryPath, backupPath);
        } catch (e) {
            // best-effort only - see comment above
        }
    }

    _touchRecord(id, patch) {
        const record = this._registry.accounts[id];
        if (!record) return null;
        Object.assign(record, patch);
        return record;
    }

    /** Fix #6 - records one drop/reconnect so health can see flapping over a window. */
    _noteReconnect(worker) {
        if (!worker) return;
        const now = Date.now();
        worker.recentReconnects = (worker.recentReconnects || []).filter((t) => now - t < RECONNECT_WINDOW_MS);
        worker.recentReconnects.push(now);
        worker.reconnectCount = (worker.reconnectCount || 0) + 1;
        worker.lastReconnectAt = new Date(now).toISOString();
    }

    /** Fix #7 - a worker that just answered is demonstrably alive: keep lastSeenAt fresh (throttled). */
    noteWorkerActivity(id) {
        const entry = this.accounts.get(id);
        const worker = entry && entry.worker;
        if (!worker || worker.status !== 'connected') return;
        const now = Date.now();
        if (worker._lastSeenWrite && now - worker._lastSeenWrite < LAST_SEEN_WRITE_MS) return;
        worker._lastSeenWrite = now;
        this._touchRecord(id, { lastSeenAt: new Date(now).toISOString() });
        this._saveRegistry().catch(() => {});
    }

    // --- Queries --------------------------------------------------------

    hasAccount(id) {
        return this.accounts.has(id);
    }

    getAccount(id) {
        const entry = this.accounts.get(id);
        if (!entry) return null;
        const record = this._registry.accounts[id] || {};
        const w = entry.worker;
        return {
            ...record,
            worker: w
                ? {
                    pid: w.pid,
                    status: w.status,
                    startedAt: w.startedAt,
                    lastMessageAt: w.lastMessageAt,
                    restartCount: w.restartCount,
                    reconnectCount: w.reconnectCount || 0,
                    lastReconnectAt: w.lastReconnectAt || null,
                    reconnectsInWindow: (w.recentReconnects || []).filter((t) => Date.now() - t < RECONNECT_WINDOW_MS).length,
                    reconnectWindowMs: RECONNECT_WINDOW_MS,
                    flapping: (w.recentReconnects || []).filter((t) => Date.now() - t < RECONNECT_WINDOW_MS).length >= RECONNECT_DEGRADED_AT,
                    lastError: w.lastError,
                    // Stage 4, item #16/#17 - never includes auth state/keys,
                    // only the masked phone number and the short pairing code.
                    pairing: w.pairing || { state: 'idle', phoneNumberMasked: null, code: null, error: null },
                }
                : null,
        };
    }

    /**
     * Stage 4, item #15 - sends { phoneNumber, code? } to a worker that is
     * currently PAIRING_WAITING (see _onWorkerMessage above). This is what
     * lets the Dashboard supply a phone number without any terminal
     * involved - see main.js's resolvePairingCredentials() for the worker
     * side of this exchange. Throws if the account isn't actually waiting
     * for one, so a stray call can't accidentally re-trigger pairing on an
     * already-connected account.
     */
    async requestPairing(id, { phoneNumber, code, authz } = {}) {
        validateAccountId(id);
        const entry = this.accounts.get(id);
        if (!entry || !entry.worker || !entry.worker.child) {
            throw new Error(`Account "${id}" is not running - start it first`);
        }
        if (!phoneNumber || !String(phoneNumber).replace(/[^0-9]/g, '').length) {
            throw new Error('phoneNumber is required');
        }
        if (entry.worker.pairing?.state !== 'waiting') {
            throw new Error(`Account "${id}" is not waiting for pairing (current pairing state: "${entry.worker.pairing?.state}")`);
        }
        let reserved;
        try {
            reserved = this.numberGuard.reserve({ phoneNumber, accountId: id, authz: authz && typeof authz === 'object' ? authz : {} });
        } catch (e) {
            if (e instanceof NumberGuardError) {
                this.logger.warn(id, `Pairing refused by the number guard (${e.code}).`);
                throw new AccountError(ErrorCodes.PAIRING_BLOCKED, e.code, { accountId: id, reason: e.code, retryAfterMs: e.retryAfterMs });
            }
            throw e;
        }
        sendToWorker(entry.worker.child, ToWorker.PAIR, { phoneNumber: reserved.digits, code });
        return true;
    }

    listAccounts() {
        return Array.from(this.accounts.keys()).map((id) => this.getAccount(id));
    }

    listRunning() {
        return this.listAccounts().filter((a) => a.worker && a.worker.status && !['offline', 'failed'].includes(a.worker.status));
    }

    // --- Creation / deletion ---------------------------------------------

    /**
     * Creates accounts/<id>/{auth,data,logs,cache}/config.json (with every
     * required runtime JSON file initialized - see AccountContext /
     * AccountDataInitializer) and a registry entry. Does NOT start a
     * WhatsApp connection. Generates a safe id if none is given.
     *
     * Stage 4, item #8 - Atomic creation: if anything fails partway
     * through (disk full, permissions, etc.), the partially-created
     * accounts/<id>/ directory is removed and no registry entry is
     * written - callers never see a half-created account.
     *
     * Stage 9: `ownerUserId` (a Dashboard user id) makes the new account
     * that user's bot. 1 user = 1 account, so this throws OWNER_HAS_ACCOUNT
     * if the owner already has one. All creations are serialized (see
     * _createQueue in the constructor), so that check cannot race.
     */
    async createAccount(id, { ownerUserId } = {}) {
        return this._withCreateLock(() => this._createAccountLocked(id, { ownerUserId }));
    }

    /**
     * Idempotent provisioning primitive: returns the account this owner
     * already has, or creates it. Because it runs under the same lock as
     * createAccount(), N concurrent calls for the same owner produce
     * exactly ONE account.
     * @returns {Promise<{ account: object, created: boolean }>}
     */
    async ensureAccountForOwner(ownerUserId) {
        validateOwnerUserId(ownerUserId);
        return this._withCreateLock(async () => {
            const existing = this.findAccountByOwner(ownerUserId);
            if (existing) return { account: existing, created: false };
            const account = await this._createAccountLocked(undefined, { ownerUserId });
            return { account, created: true };
        });
    }

    _withCreateLock(fn) {
        const run = () => fn();
        const queued = this._createQueue.then(run, run);
        this._createQueue = queued.catch(() => {});
        return queued;
    }

    async _createAccountLocked(id, { ownerUserId } = {}) {
        if (ownerUserId !== undefined && ownerUserId !== null) {
            validateOwnerUserId(ownerUserId);
            if (this.findAccountByOwner(ownerUserId)) {
                throw new AccountError(ErrorCodes.OWNER_HAS_ACCOUNT, 'This user already has a bot account');
            }
        } else {
            ownerUserId = null;
        }
        if (id) {
            validateAccountId(id);
            if (this.hasAccount(id)) throw new Error(`Account "${id}" already exists`);
        } else {
            do { id = generateAccountId(); } while (this.hasAccount(id));
        }
        if (this.accounts.size >= this.maxAccounts) {
            throw new AccountError(ErrorCodes.ACCOUNT_LIMIT, `MAX_ACCOUNTS (${this.maxAccounts}) reached - refusing to create another account`);
        }

        const context = new AccountContext({ id, projectRoot: this.projectRoot });
        try {
            context.ensureDirectories(); // also runs AccountDataInitializer
            const configRecord = context.loadOrCreateConfig();
            this._seedSettings(id, context);
            // Informational copy only - the registry below is the authority on ownership.
            const cfg = fs.readJsonSync(context.paths.config);
            cfg.ownerUserId = ownerUserId;
            accountSettings.writeRecordAtomic(context.paths.config, cfg);

            this._registry.accounts[id] = {
                accountId: id,
                ownerUserId,
                status: 'offline',
                createdAt: configRecord.createdAt || new Date().toISOString(),
                lastConnectedAt: null,
                lastSeenAt: null,
            };
            await this._saveRegistry();
        } catch (e) {
            delete this._registry.accounts[id];
            try { await fs.remove(context.rootDir); } catch (cleanupErr) {
                this.logger.error(id, `Failed to clean up incomplete account directory after a creation error: ${cleanupErr.message}`);
            }
            this.logger.error(id, `Account creation failed and was rolled back: ${e.message}`);
            throw e;
        }

        this.accounts.set(id, { context, worker: null });
        this.logger.info(id, 'Account created.');
        return this.getAccount(id);
    }

    // --- Ownership (Stage 9) ----------------------------------------------
    // The registry (database/accounts.json) is the ONE source of truth for
    // who owns an account. A Dashboard user record also remembers its
    // accountId, but authorization always re-checks it here.

    /** The full account view whose owner is `ownerUserId`, or null. */
    findAccountByOwner(ownerUserId) {
        if (typeof ownerUserId !== 'string' || !ownerUserId) return null;
        for (const [id, record] of Object.entries(this._registry?.accounts || {})) {
            if (record.ownerUserId === ownerUserId && this.accounts.has(id)) return this.getAccount(id);
        }
        return null;
    }

    /** ownerUserId of an account (null = ownerless, e.g. the legacy "default" account). Throws ACCOUNT_NOT_FOUND for an unknown id. */
    getAccountOwner(accountId) {
        validateAccountId(accountId);
        if (!this.accounts.has(accountId)) throw new AccountError(ErrorCodes.ACCOUNT_NOT_FOUND, 'Account not found', { accountId });
        return this._registry.accounts[accountId]?.ownerUserId ?? null;
    }

    isOwnedBy(accountId, userId) {
        try {
            const owner = this.getAccountOwner(accountId);
            return owner !== null && typeof userId === 'string' && owner === userId;
        } catch (e) {
            return false;
        }
    }

    // --- Command Control (developer overrides, database/command-overrides.json) ------

    /** The stored overrides (empty if the file is missing/corrupt). */
    getCommandOverrides() {
        return commandOverrides.readOverrides(this.projectRoot);
    }

    /** Ids of the accounts whose Worker is up right now. */
    _runningAccountIds() {
        const out = [];
        for (const [id, entry] of this.accounts) {
            const w = entry.worker;
            if (w && w.child && w.pid != null && !['offline', 'failed', 'stopping'].includes(w.status)) out.push(id);
        }
        return out;
    }

    /**
     * The plugin catalog (file values / current values / override per plugin). All accounts run the same
     * plugin files, so any running Worker can answer.
     */
    async getCommandCatalog() {
        const ids = this._runningAccountIds();
        for (const id of ids) {
            try {
                const catalog = await this.queryWorkerDashboard(id, 'getCommandCatalog', []);
                if (Array.isArray(catalog)) return catalog;
            } catch (e) { /* try the next running Worker */ }
        }
        throw new AccountError(ErrorCodes.ACCOUNT_NOT_RUNNING, 'No bot is running, so the command list is not available - start a bot first');
    }

    /** Tells every running Worker to re-read the overrides. Workers that are not running load them on start. */
    async applyCommandOverridesEverywhere() {
        const ids = this._runningAccountIds();
        const results = await Promise.allSettled(ids.map((id) => this.queryWorkerDashboard(id, 'applyCommandOverrides', [])));
        return { running: ids.length, applied: results.filter((r) => r.status === 'fulfilled').length, failed: results.filter((r) => r.status === 'rejected').length };
    }

    /**
     * The one write path for the overrides: serialized (two Dashboard requests can never interleave their
     * read-modify-write), backed up, written atomically, then re-applied in every running Worker.
     * `mutate(current)` gets a deep copy of what is stored and returns `{ after, entry }` (or throws to abort
     * without writing anything); `after` is normalized before it is written.
     * @returns {Promise<{ before: object, after: object, entry: object|null, applied: {running:number, applied:number, failed:number} }>}
     */
    saveCommandOverrides(mutate) {
        const run = async () => {
            const before = commandOverrides.readOverrides(this.projectRoot).overrides;
            const { after: proposed, entry = null } = await mutate(JSON.parse(JSON.stringify(before)));
            const after = commandOverrides.normalizeData(proposed);
            commandOverrides.backupOverrides(this.projectRoot);
            commandOverrides.writeOverrides(this.projectRoot, after);
            const applied = await this.applyCommandOverridesEverywhere();
            return { before, after, entry, applied };
        };
        const queued = this._overridesQueue.then(run, run);
        this._overridesQueue = queued.catch(() => {});
        return queued;
    }

    // --- Account-scoped bot settings (Stage 9) ------------------------------

    /** The settings of one account (defaults for anything missing). */
    getAccountSettings(id) {
        validateAccountId(id);
        const entry = this.accounts.get(id);
        if (!entry) throw new AccountError(ErrorCodes.ACCOUNT_NOT_FOUND, 'Account not found', { accountId: id });
        return accountSettings.readSettings(entry.context.paths.config);
    }

    /**
     * Validates and saves a settings patch for ONE account, then tells that
     * account's Worker (only) to pick it up. The Worker also re-reads the
     * file on its own when it changes, so a Worker that is stopped, busy or
     * slow just applies it on its next message / next start - no other
     * account is touched and nothing is restarted.
     * @param {{ role?: 'user'|'developer' }} [opts] which access modes are allowed
     * @returns {Promise<{ settings: object, appliedLive: boolean, workerRunning: boolean }>}
     */
    async updateAccountSettings(id, patch, { role = 'user' } = {}) {
        validateAccountId(id);
        const entry = this.accounts.get(id);
        if (!entry) throw new AccountError(ErrorCodes.ACCOUNT_NOT_FOUND, 'Account not found', { accountId: id });
        const v = accountSettings.validateSettingsPatch(patch, { role });
        if (!v.ok) {
            const err = new AccountError(ErrorCodes.BAD_REQUEST, Object.values(v.errors)[0], { accountId: id });
            err.details = v.errors;
            throw err;
        }
        const previous = this._settingsQueues.get(id) || Promise.resolve();
        const run = async () => {
            const settings = accountSettings.writeSettings(entry.context.paths.config, v.patch);
            const w = entry.worker;
            const workerRunning = Boolean(w && w.child && w.pid != null && !['offline', 'failed', 'stopping'].includes(w.status));
            let appliedLive = false;
            if (workerRunning) {
                try {
                    await this.queryWorkerDashboard(id, 'applyAccountSettings', []);
                    appliedLive = true;
                } catch (e) { /* saved on disk; the Worker re-reads it on its own */ }
            }
            return { settings, appliedLive, workerRunning };
        };
        const queued = previous.then(run, run);
        this._settingsQueues.set(id, queued.catch(() => {}));
        return queued;
    }

    /**
     * Disconnects the WhatsApp session of ONE account: best-effort logout
     * (unlinks the device on WhatsApp's side), stop the Worker, then wipe
     * accounts/<id>/auth/ (and only that directory) so the next start asks
     * for a fresh pairing. The account itself, its settings and its data are
     * kept. This is also how a logged-out account is reset without a terminal.
     */
    async disconnectWhatsApp(id) {
        validateAccountId(id);
        const entry = this.accounts.get(id);
        if (!entry) throw new AccountError(ErrorCodes.ACCOUNT_NOT_FOUND, 'Account not found', { accountId: id });
        const w = entry.worker;
        if (!this._manualLogout) this._manualLogout = new Set();
        this._manualLogout.add(id);
        try {
            if (w && w.child && w.pid != null && ['connected', 'connecting', 'pairing', 'reconnecting'].includes(w.status)) {
                try { await this.queryWorkerDashboard(id, 'logoutWhatsApp', [], { timeoutMs: 8000 }); } catch (e) { /* best effort */ }
            }
            await this.stopAccount(id);
        } finally {
            setTimeout(() => this._manualLogout?.delete(id), 5000).unref?.();
        }

        const expectedAuth = path.join(this.projectRoot, 'accounts', id, 'auth');
        const authDir = entry.context?.paths?.auth;
        if (authDir !== expectedAuth) {
            throw new Error(`Refusing to wipe: resolved auth path does not match expected accounts/${id}/auth`);
        }
        await fs.emptyDir(authDir);
        try { this.numberGuard.release({ accountId: id }); } catch (e) { this.logger.warn(id, `Number release failed: ${e.message}`); }
        if (entry.worker) entry.worker.pairing = { state: 'idle', phoneNumberMasked: null, code: null, error: null };
        this._touchRecord(id, { status: 'offline', lastSeenAt: new Date().toISOString() });
        await this._saveRegistry();
        this.logger.info(id, 'WhatsApp session disconnected (auth cleared).');
        return this.getAccount(id);
    }

    /**
     * Removes ONLY this account's WhatsApp connection files (accounts/<id>/auth and
     * accounts/<id>/cache) after stopping its Worker. The account, its settings,
     * its data and its owner are untouched, and no other account is ever reached:
     * the directories are resolved from the account id and must match the context
     * paths exactly. `reason: 'logged_out'` (a real logout detected on the Worker)
     * restarts the Worker afterwards so the account waits for a new pairing;
     * `reason: 'manual'` leaves the account stopped.
     */
    async clearConnectionFiles(id, { reason = 'manual' } = {}) {
        validateAccountId(id);
        const entry = this.accounts.get(id);
        if (!entry) throw new AccountError(ErrorCodes.ACCOUNT_NOT_FOUND, 'Account not found', { accountId: id });
        if (!this._clearing) this._clearing = new Set();
        if (this._clearing.has(id)) return this.getAccount(id);
        this._clearing.add(id);
        try {
            const expectedAuth = path.join(this.projectRoot, 'accounts', id, 'auth');
            const expectedCache = path.join(this.projectRoot, 'accounts', id, 'cache');
            const authDir = entry.context?.paths?.auth;
            if (authDir !== expectedAuth) {
                throw new Error(`Refusing to wipe: resolved auth path does not match expected accounts/${id}/auth`);
            }
            await this.stopAccount(id);
            await fs.emptyDir(expectedAuth);
            if (await fs.pathExists(expectedCache)) await fs.emptyDir(expectedCache);
            try { this.numberGuard.release({ accountId: id }); } catch (e) { this.logger.warn(id, `Number release failed: ${e.message}`); }
            if (entry.worker) entry.worker.pairing = { state: 'idle', phoneNumberMasked: null, code: null, error: null };
            this._touchRecord(id, { status: reason === 'logged_out' ? 'logged_out' : 'offline', lastSeenAt: new Date().toISOString() });
            await this._saveRegistry();
            this.logger.info(id, `Connection files cleared (${reason}).`);
            if (reason === 'logged_out') {
                try { await this.startAccount(id); } catch (e) { this.logger.warn(id, `Restart after logout cleanup failed: ${e.message}`); }
            }
            return this.getAccount(id);
        } finally {
            this._clearing.delete(id);
        }
    }

    /** Stop -> remove files -> remove registry record, in that order (Stage 3 brief §18). Never triggered by a plain disconnect/logout - only an explicit call. */
    async deleteAccount(id) {
        validateAccountId(id);
        if (!this.hasAccount(id)) throw new Error(`Account "${id}" does not exist`);

        await this.stopAccount(id).catch((e) => this.logger.warn(id, `stopAccount before delete: ${e.message}`));

        const entry = this.accounts.get(id);
        this.accounts.delete(id);

        // Defense in depth: re-derive the path from a freshly validated id
        // rather than trusting entry.context, and refuse to remove anything
        // outside accounts/<id>/.
        const expectedRoot = path.join(this.projectRoot, 'accounts', id);
        const targetRoot = entry?.context?.rootDir || expectedRoot;
        if (targetRoot !== expectedRoot) {
            throw new Error(`Refusing to delete: resolved path ${targetRoot} does not match expected accounts/${id}/`);
        }
        await fs.remove(targetRoot);

        delete this._registry.accounts[id];
        await this._saveRegistry();
        try { this.numberGuard.release({ accountId: id }); } catch (e) { this.logger.warn(id, `Number release failed: ${e.message}`); }

        this.logger.info(id, 'Account deleted.');
        return true;
    }

    // --- Process lifecycle ------------------------------------------------

    /** Forks one main.js (or the configured workerEntry) for this account. No-op if already running. */
    async startAccount(id) {
        validateAccountId(id);
        if (!this.hasAccount(id)) throw new Error(`Account "${id}" is not registered - call createAccount() first`);
        if (this._shuttingDown) throw new Error('AccountManager is shutting down - refusing to start new workers');

        const entry = this.accounts.get(id);
        if (entry.worker && entry.worker.status === 'logged_out') {
            // Fix #5 - a logged-out account CAN be started again (it will ask
            // for a phone number and pair afresh). Its old worker may still be
            // alive, so stop it first instead of orphaning it.
            if (entry.worker.child) {
                await this.stopAccount(id).catch((e) => this.logger.warn(id, `stopAccount before start of a logged-out account: ${e.message}`));
            }
        }
        if (entry.worker && entry.worker.status && !['offline', 'failed', 'logged_out'].includes(entry.worker.status)) {
            // Fix #5 - "already running" used to be a silent 200 that did
            // nothing. It is now a real, typed error the Dashboard can show.
            throw new AccountError(ErrorCodes.ACCOUNT_ALREADY_RUNNING, `Account "${id}" is already ${entry.worker.status}`, { accountId: id });
        }

        // Stage 3, item #29/#39: only the FIRST worker currently running
        // gets the real terminal stdin - this preserves the exact existing
        // interactive pairing/logout-confirmation UX for the common single
        // (or "primary") account case. Additional concurrent accounts get
        // stdin: 'ignore' - sharing one terminal's stdin across several
        // unrelated child processes is unsafe (input would go to whichever
        // process happens to read it first). This is a real limitation for
        // concurrent interactive prompts - see docs/STAGE_3_CHANGELOG.md.
        const anyOtherRunning = this.listRunning().some((a) => a.accountId !== id);
        const stdin = anyOtherRunning ? 'ignore' : 'inherit';

        const worker = {
            child: null,
            pid: null,
            status: 'starting',
            startedAt: new Date().toISOString(),
            lastMessageAt: null,
            restartCount: 0,
            reconnectCount: 0,
            recentReconnects: [],
            lastReconnectAt: null,
            lastError: null,
            intentionalStop: false,
            restartTimer: null,
            _resolveStop: null,
            // Stage 4, item #16 - pairing state is per-account/per-worker,
            // never global. One of: idle | waiting | pairing | connecting |
            // connected | failed. "pairing" means the Dashboard has a code
            // to show (see PAIRING_CODE below); "waiting" means the worker
            // asked for a phone number and doesn't have one yet.
            pairing: { state: 'idle', phoneNumberMasked: null, code: null, error: null },
        };
        entry.worker = worker;
        this._touchRecord(id, { status: 'starting' });
        await this._saveRegistry();

        this._spawn(id, entry, stdin);
        return this.getAccount(id);
    }

    _spawn(id, entry, stdin = 'ignore') {
        const worker = entry.worker;
        // Stage 6.1 fix: a Worker's own terminalLogger instance never
        // actually renders anything the Supervisor prints (its whole
        // stdout is captured and re-tagged by _relayOutput below instead -
        // see that function's header). So THIS account's tag color has to
        // be resolved and applied here, in the Supervisor's own process,
        // reading straight off disk (no IPC needed - Supervisor and Worker
        // share the same filesystem) rather than relying on anything the
        // Worker itself does with core/terminalLogger.js.
        try {
            const themeName = getSelectedThemeName(id, this.projectRoot);
            const hex = getThemeColorSync(themeName, this.projectRoot);
            if (hex) setScopeThemeColor(id, hex);
        } catch (e) { /* best-effort - a missing/corrupt theme just keeps the previous or default tag color */ }

        const child = fork(this.workerEntry, [], {
            stdio: [stdin, 'pipe', 'pipe', 'pipe', 'ipc'],
            env: { ...process.env, ...this._envFor(entry) },
        });
        worker.child = child;
        worker.pid = child.pid;
        this.logger.info(id, `Worker starting (pid ${child.pid}).`);

        this._relayOutput(id, child.stdout, (line) => this.logger.info(id, line));
        this._relayOutput(id, child.stderr, (line) => this.logger.error(id, line));

        child.on('message', (data) => this._onWorkerMessage(id, entry, data));
        child.on('exit', (code, signal) => this._onWorkerExit(id, entry, code, signal));
        child.on('error', (err) => {
            worker.lastError = { message: err.message, at: new Date().toISOString() };
            this.logger.error(id, `Child process error: ${err.message}`);
        });
    }

    // Stage 5: relays the Worker's raw stdout/stderr line untouched. The
    // scope tag is added exactly once, by whichever logger `write` calls
    // into (index.js's logger -> core/terminalLogger.js). Before Stage 5
    // this function prepended "[Account: id] " itself AND handed the
    // already-tagged line to that same logger, which tagged it again -
    // that double-wrap was the root cause of "[Account: default]
    // [Account: default] ..." - see docs/STAGE_5_FINAL_AUDIT.md.
    //
    // Stage 6.1 fix: readline's 'line' event fires ONCE PER LINE, so a
    // multi-line block a Worker prints in one console.log() call (like
    // the old full ASCII banner used to be) arrives here as many separate
    // lines, each one independently tagged - shredding it into ~20
    // "[accountId] <fragment>" lines instead of one clean banner. That's
    // why the Worker itself no longer prints anything but small,
    // single-line messages (see main.js's startBot()); the real banner
    // now only exists in index.js's own console.log(), which is never
    // routed through this relay at all. This function's own behavior
    // (tag every line exactly once) was already correct - the bug was a
    // caller handing it something bigger than one line was ever meant to
    // safely become.
    _relayOutput(id, stream, write) {
        if (!stream) return;
        const rl = readline.createInterface({ input: stream });
        rl.on('line', (line) => write(line));
    }

    _onWorkerMessage(id, entry, data) {
        const worker = entry.worker;
        if (!worker) return;
        worker.lastMessageAt = new Date().toISOString();

        // Legacy bare-string messages (pre-Stage-3, still sent by main.js
        // and plugins/إعدادات/settings.js) keep working exactly as before.
        if (data === 'reset') {
            this.logger.warn(id, 'Worker requested a clean restart.');
            worker.intentionalStop = true; // this exit is expected - don't count it as a crash
            try { worker.child.kill(); } catch (e) {}
            worker.restartCount = 0; // an intentional reset is not a crash-retry
            setTimeout(() => { worker.intentionalStop = false; this._spawn(id, entry, 'ignore'); }, 1000);
            return;
        }
        if (data === 'uptime') {
            try { worker.child.send(process.uptime()); } catch (e) {}
            return;
        }

        // Structured Stage 3 IPC events - see core/account/ipc.js.
        if (isType(data, ToSupervisor.READY)) {
            worker.status = 'connecting';
            this._touchRecord(id, { status: 'connecting' });
            this._saveRegistry().catch(() => {});
        } else if (isType(data, ToSupervisor.CONNECTED)) {
            try {
                this.numberGuard.confirm({ accountId: id, connectedNumber: data.phoneNumber, operator: id === DEFAULT_ACCOUNT_ID });
            } catch (e) {
                this.logger.error(id, `Connected number rejected by the number guard (${e?.code || 'error'}); disconnecting.`);
                this.disconnectWhatsApp(id).catch((err) => this.logger.warn(id, `Disconnect after guard rejection failed: ${err.message}`));
                return;
            }
            worker.status = 'connected';
            worker.restartCount = 0; // a real connection resets the backoff counter
            worker.pairing = { state: 'connected', phoneNumberMasked: worker.pairing?.phoneNumberMasked || null, code: null, error: null };
            const now = new Date().toISOString();
            if (id !== DEFAULT_ACCOUNT_ID && !this._registry.accounts[id]?.lastConnectedAt) {
                notifyDevGroup(`🆕 *تنصيب جديد*\n📱 الرقم: +${data.phoneNumber || 'غير معروف'}\n🤖 الحساب: ${id}\n🕒 ${new Date().toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' })}`);
            }
            this._touchRecord(id, { status: 'connected', lastConnectedAt: now, lastSeenAt: now });
            this._saveRegistry().catch(() => {});
            this.logger.info(id, 'Connected.');
            this._updates?.onConnected(id);
        } else if (isType(data, ToSupervisor.DISCONNECTED)) {
            this._noteReconnect(worker);
            worker.status = 'reconnecting';
            this._touchRecord(id, { status: 'reconnecting', lastSeenAt: new Date().toISOString() });
            this._saveRegistry().catch(() => {});
        } else if (isType(data, ToSupervisor.LOGGED_OUT)) {
            try { this.numberGuard.release({ accountId: id }); } catch (e) { this.logger.warn(id, `Number release failed: ${e.message}`); }
            worker.status = 'logged_out';
            worker.pairing = { state: 'idle', phoneNumberMasked: null, code: null, error: null };
            this._touchRecord(id, { status: 'logged_out', lastSeenAt: new Date().toISOString() });
            this._saveRegistry().catch(() => {});
            this.logger.warn(id, 'Logged out.');
            if (!this._manualLogout?.has(id)) {
                setImmediate(() => {
                    this.clearConnectionFiles(id, { reason: 'logged_out' }).catch((e) => this.logger.error(id, `Logout cleanup failed: ${e.message}`));
                });
            }
        } else if (isType(data, ToSupervisor.ERROR)) {
            worker.lastError = { message: data.message || 'unknown', at: new Date().toISOString() };
        } else if (isType(data, ToSupervisor.PAIRING_WAITING)) {
            // Stage 4, item #15/#16: the worker has no phone number and is
            // waiting for one - via the Dashboard (requestPairing() below)
            // or, if it owns a real terminal, an operator typing it in.
            worker.status = 'pairing';
            worker.pairing = { state: 'waiting', phoneNumberMasked: null, code: null, error: null };
            this._touchRecord(id, { status: 'pairing' });
            this._saveRegistry().catch(() => {});
            this.logger.info(id, 'Waiting for a phone number to pair.');
        } else if (isType(data, ToSupervisor.PAIRING_CODE)) {
            worker.status = 'pairing';
            worker.pairing = { state: 'pairing', phoneNumberMasked: data.phoneNumberMasked || null, code: data.code || null, error: null };
            this._touchRecord(id, { status: 'pairing' });
            this._saveRegistry().catch(() => {});
            this.logger.info(id, `Pairing code ready for ${data.phoneNumberMasked || 'unknown number'}.`);
        } else if (isType(data, ToSupervisor.PAIRING_FAILED)) {
            try { this.numberGuard.release({ accountId: id, onlyReserved: true }); } catch (e) { this.logger.warn(id, `Number release failed: ${e.message}`); }
            worker.pairing = { state: 'failed', phoneNumberMasked: worker.pairing?.phoneNumberMasked || null, code: null, error: data.message || 'unknown' };
            this.logger.warn(id, `Pairing failed: ${data.message || 'unknown'}`);
        } else if (isType(data, ToSupervisor.STATUS) || isType(data, ToSupervisor.PONG)) {
            // no-op beyond the lastMessageAt touch above - callers read getAccount(id)
        } else if (isType(data, ToSupervisor.DASH_REPLY)) {
            // Stage 7-8 FINAL §1a/§2/§3 - resolves the matching promise from
            // queryWorkerDashboard() below.
            // Stage 7-8.1 (IDOR hardening): a reply only resolves a request
            // that was actually sent to THIS worker. Before, any worker that
            // guessed/observed a requestId could have answered for another
            // account; now `pending.accountId` must equal the replying
            // worker's id.
            const pending = this._dashboardQueries.get(data.requestId);
            if (pending && pending.accountId === id) {
                clearTimeout(pending.timer);
                this._dashboardQueries.delete(data.requestId);
                if (data.ok) {
                    this.noteWorkerActivity(id);
                    pending.resolve(data.result);
                } else {
                    // The raw Worker message stays in the Supervisor log only;
                    // what travels on to the Dashboard is sanitized.
                    this.logger.warn(id, `Dashboard query "${pending.method}" failed in worker: ${sanitizeErrorMessage(data.error, 300)}`);
                    pending.reject(new AccountError(ErrorCodes.WORKER_ERROR, sanitizeErrorMessage(data.error || 'Worker dashboard query failed'), { accountId: id }));
                }
            }
        } else if (isType(data, ToSupervisor.UPDATE_REQUEST)) {
            this._updates ||= createUpdateCoordinator(this);
            this._updates.request(id, data).catch((e) => this.logger.error(id, `Update request failed: ${e.message}`));
        } else if (isType(data, ToSupervisor.DASH_NOTIFY)) {
            // Stage 7-8.1: forward a Worker's notification to the central
            // Dashboard's queue. Kind is allow-listed and text is capped and
            // stripped of control characters - the Worker is trusted code,
            // but this still keeps a buggy message from polluting the UI.
            if (typeof this.onDashboardNotification === 'function' && NOTIFY_KINDS.has(data.kind)) {
                const text = String(data.text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300);
                if (text) {
                    try { this.onDashboardNotification(id, data.kind, text); } catch (e) { /* a notification hook must never break the Supervisor */ }
                }
            }
        }
    }

    // Stage 7-8 FINAL §1a/§2/§3: generic RPC used by the ONE central
    // Dashboard (see index.js) to run a named function from a specific
    // account Worker's own dashboard context (main.js's
    // buildDashboardContext()) and get its return value back here, since
    // that data (uptime, stats, plugin list, live connection state) only
    // ever exists in that Worker's own memory. Rejects (never hangs) if:
    // the account/worker isn't running, the worker never replies within
    // `timeoutMs`, or the worker exits while the request is in flight
    // (see _onWorkerExit()'s cleanup below).
    async queryWorkerDashboard(id, method, args = [], { timeoutMs = parseInt(process.env.DASHBOARD_WORKER_TIMEOUT_MS || '8000', 10) } = {}) {
        validateAccountId(id);
        if (!isAllowedWorkerMethod(method)) {
            throw new AccountError(ErrorCodes.BAD_REQUEST, 'Unsupported dashboard method', { accountId: id });
        }
        const entry = this.accounts.get(id);
        if (!entry) {
            throw new AccountError(ErrorCodes.ACCOUNT_NOT_FOUND, 'Account not found', { accountId: id });
        }
        const child = entry.worker?.child;
        if (!child || entry.worker.pid == null || ['offline', 'failed', 'stopping'].includes(entry.worker.status)) {
            throw new AccountError(ErrorCodes.ACCOUNT_OFFLINE, 'Account offline', { accountId: id });
        }
        let inFlight = 0;
        for (const pending of this._dashboardQueries.values()) if (pending.accountId === id) inFlight += 1;
        if (inFlight >= this.maxPendingQueries) {
            throw new AccountError(ErrorCodes.WORKER_BUSY, 'Worker is busy - try again shortly', { accountId: id });
        }
        const requestId = crypto.randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this._dashboardQueries.delete(requestId);
                reject(new AccountError(ErrorCodes.WORKER_TIMEOUT, 'Request timeout', { accountId: id }));
            }, timeoutMs);
            this._dashboardQueries.set(requestId, { resolve, reject, timer, accountId: id, method });
            sendToWorker(child, ToWorker.DASH_QUERY, { requestId, method, args });
        });
    }

    /**
     * Stage 7-8.1: the ONE place an account's History.txt path is derived,
     * for the central Dashboard's log viewer. Built from the validated id
     * and the registry's own AccountContext (never from request input), and
     * only ever used server-side - it is never sent to the browser.
     */
    getAccountHistoryPath(id) {
        validateAccountId(id);
        const entry = this.accounts.get(id);
        if (!entry) throw new AccountError(ErrorCodes.ACCOUNT_NOT_FOUND, 'Account not found', { accountId: id });
        const expectedRoot = path.join(this.projectRoot, 'accounts', id);
        const dataDir = entry.context?.paths?.data || path.join(expectedRoot, 'data');
        const resolved = path.resolve(dataDir, 'History.txt');
        if (!resolved.startsWith(path.resolve(expectedRoot) + path.sep)) {
            throw new AccountError(ErrorCodes.BAD_REQUEST, 'Invalid account path', { accountId: id });
        }
        return resolved;
    }

    _envFor(entry) {
        const context = entry.context;
        return {
            ASTA_ACCOUNT_ID: context.id,
            ASTA_ACCOUNT_ROOT_DIR: context.paths.root,
            ASTA_ACCOUNT_AUTH_DIR: context.paths.auth,
            ASTA_ACCOUNT_DATA_DIR: context.paths.data,
            ASTA_ACCOUNT_LOGS_DIR: context.paths.logs,
            ASTA_ACCOUNT_CACHE_DIR: context.paths.cache,
            // Command Control: Workers read the developer's overrides from <project>/database/command-overrides.json.
            ASTA_PROJECT_ROOT: this.projectRoot,
            // Stage 7-8.1: tells main.js it is a Supervisor-managed Worker,
            // so it must NOT start a Dashboard of its own (the ONE central
            // Dashboard lives in the Supervisor process - see index.js).
            ASTA_WORKER_MODE: 'supervised',
        };
    }

    _onWorkerExit(id, entry, code, signal) {
        const worker = entry.worker;
        if (!worker) return;
        worker.pid = null;

        // Stage 7-8 FINAL §1a/§2/§3 - a DASH_QUERY in flight to a worker
        // that just died would otherwise hang until its own timeout;
        // fail it immediately instead so the central Dashboard can show
        // an error right away rather than a multi-second stall.
        for (const [requestId, pending] of this._dashboardQueries) {
            if (pending.accountId !== id) continue;
            clearTimeout(pending.timer);
            this._dashboardQueries.delete(requestId);
            pending.reject(new AccountError(ErrorCodes.WORKER_EXITED, 'Worker unavailable', { accountId: id }));
        }

        if (worker.intentionalStop) {
            worker.status = 'offline';
            this._touchRecord(id, { status: 'offline', lastSeenAt: new Date().toISOString() });
            this._saveRegistry().catch(() => {});
            this.logger.info(id, 'Worker stopped.');
            if (typeof worker._resolveStop === 'function') worker._resolveStop();
            return;
        }

        if (code === 0) {
            worker.status = 'offline';
            this._touchRecord(id, { status: 'offline', lastSeenAt: new Date().toISOString() });
            this._saveRegistry().catch(() => {});
            this.logger.info(id, `Worker exited cleanly (code 0, signal ${signal || 'none'}).`);
            return; // matches pre-Stage-3 behavior: a clean exit is never auto-restarted
        }

        if (this._shuttingDown) {
            worker.status = 'offline';
            return; // Supervisor is going down - don't schedule new restarts
        }

        if (code === 429) {
            this.logger.warn(id, 'Rate limit exceeded - waiting 10s before retrying (not counted against the restart limit).');
            worker.status = 'reconnecting';
            setTimeout(() => this._spawn(id, entry, 'ignore'), 10000);
            return;
        }

        // Item #14 - exponential backoff, capped restart attempts, then
        // mark the account "failed" and stop retrying automatically. This
        // is scoped entirely to `worker`/`entry` for THIS account - other
        // accounts' timers/counters are untouched.
        if (worker.restartCount < this.maxRestartAttempts) {
            const backoff = this.restartBackoffMs[Math.min(worker.restartCount, this.restartBackoffMs.length - 1)];
            worker.restartCount += 1;
            this._noteReconnect(worker);
            worker.status = 'reconnecting';
            this._touchRecord(id, { status: 'reconnecting' });
            this._saveRegistry().catch(() => {});
            this.logger.warn(id, `Worker exited (code ${code}, signal ${signal || 'none'}). Restarting in ${backoff}ms (attempt ${worker.restartCount}/${this.maxRestartAttempts}).`);
            worker.restartTimer = setTimeout(() => this._spawn(id, entry, 'ignore'), backoff);
        } else {
            worker.status = 'failed';
            worker.lastError = { message: `Exceeded ${this.maxRestartAttempts} restart attempts (last exit code ${code})`, at: new Date().toISOString() };
            this._touchRecord(id, { status: 'failed' });
            this._saveRegistry().catch(() => {});
            this.logger.error(id, `Giving up after ${this.maxRestartAttempts} restart attempts. Marked as failed - call restartAccount("${id}") to try again manually.`);
        }
    }

    /** Sends STOP, waits up to stopTimeoutMs for a clean exit, then SIGKILLs. Safe to call on an account that isn't running. */
    async stopAccount(id, { timeoutMs = this.stopTimeoutMs } = {}) {
        validateAccountId(id);
        const entry = this.accounts.get(id);
        if (!entry || !entry.worker || !entry.worker.child || entry.worker.pid == null) {
            this._touchRecord(id, { status: 'offline' });
            if (this._registry) await this._saveRegistry().catch(() => {});
            return true;
        }

        const worker = entry.worker;
        if (worker.restartTimer) { clearTimeout(worker.restartTimer); worker.restartTimer = null; }
        worker.intentionalStop = true;
        worker.status = 'stopping';

        const exited = new Promise((resolve) => { worker._resolveStop = resolve; });
        sendToWorker(worker.child, ToWorker.STOP);

        const timedOut = await Promise.race([
            exited.then(() => false),
            new Promise((resolve) => setTimeout(() => resolve(true), timeoutMs)),
        ]);

        if (timedOut && worker.child && worker.pid != null) {
            this.logger.warn(id, `Did not exit within ${timeoutMs}ms - sending SIGKILL.`);
            try { worker.child.kill('SIGKILL'); } catch (e) {}
            await exited; // 'exit' still fires after SIGKILL
        }
        return true;
    }

    async restartAccount(id) {
        await this.stopAccount(id);
        const entry = this.accounts.get(id);
        if (entry && entry.worker) entry.worker.restartCount = 0; // an intentional restart is not a crash-retry
        return this.startAccount(id);
    }

    /** Stops every running account (Stage 3 brief §15, called from index.js's SIGINT/SIGTERM handler). */
    async stopAll({ timeoutMs } = {}) {
        this._shuttingDown = true;
        const ids = this.listRunning().map((a) => a.accountId);
        await Promise.all(ids.map((id) => this.stopAccount(id, timeoutMs ? { timeoutMs } : {})));
    }
}
