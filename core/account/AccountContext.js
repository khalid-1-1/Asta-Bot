/**
 * core/account/AccountContext.js
 * -----------------------------------------------------------------------
 * Stage 2 (Account Context & Storage Refactor).
 *
 * This is the ONE place in the project that knows where a WhatsApp
 * account's files live. Everything that used to compute its own path
 * under `asta/`, the project root, or `ملف_الاتصال/` now derives it,
 * directly or indirectly, from an AccountContext instance.
 *
 * Stage 2 scope: exactly one account ("default") is ever created or
 * used. There is no Account Manager, no registry of multiple accounts,
 * no concurrent accounts - this is deliberately just the storage/identity
 * layer that Stage 3+ (a real Account Manager + Connection Manager) will
 * be built on top of, per docs/MULTI_ACCOUNT_ARCHITECTURE.md.
 *
 * Layout created under `accounts/<id>/`:
 *   auth/     Baileys credentials (replaces the old ملف_الاتصال/ folder)
 *   data/     History.txt, groupStates.json, pluginState.json, stats.json,
 *             welcome.json, welcomeGroups.json, guilds.json, groups.json,
 *             3dd.json + its enc/enc1 key (all formerly under asta/ or root)
 *   logs/     account-scoped log files (handlers/logger.js)
 *   cache/    reserved for Stage 3+ (nothing writes here yet)
 *   config.json  small per-account metadata record (see AccountContext#toRecord)
 */

import fs from 'fs-extra';
import path from 'path';
import { ensureAccountDataFiles } from './AccountDataInitializer.js';

const DEFAULT_ACCOUNT_ID = 'default';

export class AccountContext {
    /**
     * @param {object} opts
     * @param {string} opts.id            Account id (e.g. "default", "acc_xxx").
     * @param {string} opts.projectRoot   Absolute path to the project root.
     */
    constructor({ id = DEFAULT_ACCOUNT_ID, projectRoot } = {}) {
        if (!projectRoot) {
            throw new Error('AccountContext requires projectRoot');
        }

        this.id = id;
        this.projectRoot = projectRoot;
        this.rootDir = path.join(projectRoot, 'accounts', id);

        this.paths = Object.freeze({
            root: this.rootDir,
            auth: path.join(this.rootDir, 'auth'),
            data: path.join(this.rootDir, 'data'),
            logs: path.join(this.rootDir, 'logs'),
            cache: path.join(this.rootDir, 'cache'),
            config: path.join(this.rootDir, 'config.json'),
        });
    }

    /**
     * Creates accounts/<id>/{auth,data,logs,cache} if they don't exist yet,
     * AND (Stage 4, items #3/#9) ensures every required runtime JSON file
     * exists in data/ with a valid, correctly-shaped default - whether this
     * is a brand new account or an existing one that's missing some files.
     * Idempotent, and never overwrites an existing valid file - see
     * core/account/AccountDataInitializer.js for exactly what gets created
     * and why each default is shaped the way it is.
     */
    ensureDirectories() {
        fs.ensureDirSync(this.paths.auth);
        fs.ensureDirSync(this.paths.data);
        fs.ensureDirSync(this.paths.logs);
        fs.ensureDirSync(this.paths.cache);
        this.lastDataInitReport = ensureAccountDataFiles(this.paths.data, { accountId: this.id });
        return this;
    }

    /** Reads accounts/<id>/config.json, creating a minimal default record the first time. Idempotent. */
    loadOrCreateConfig() {
        if (fs.existsSync(this.paths.config)) {
            try {
                return fs.readJsonSync(this.paths.config);
            } catch (e) {
                // Corrupt/unreadable config.json must never crash boot - fall through
                // and rewrite a fresh minimal record, same failure mode this project
                // already uses for its other JSON stores (see handlers/pluginState.js).
                console.error(`[AccountContext] Failed to read ${this.paths.config}, recreating:`, e.message);
            }
        }
        const record = this.toRecord();
        fs.writeJsonSync(this.paths.config, record, { spaces: 2 });
        return record;
    }

    /** The small per-account metadata record described in docs/MULTI_ACCOUNT_ARCHITECTURE.md §F, scoped to what Stage 2 actually needs. */
    toRecord() {
        const now = new Date().toISOString();
        return {
            accountId: this.id,
            status: 'offline',
            createdAt: now,
            lastConnectedAt: null,
            lastSeenAt: null,
        };
    }

    /**
     * Publishes this account's paths as environment variables so modules
     * that resolve their own paths via core/account/paths.js (plugins,
     * handlers loaded independently of this class) pick up the same
     * locations without every single one of them importing AccountContext
     * directly. Must be called once, early, before any of those modules
     * are imported (index.js does this before forking main.js; main.js
     * does it again defensively at the top of its own module in case it
     * is ever run directly).
     */
    publishToEnv() {
        process.env.ASTA_ACCOUNT_ID = this.id;
        process.env.ASTA_ACCOUNT_ROOT_DIR = this.paths.root;
        process.env.ASTA_ACCOUNT_AUTH_DIR = this.paths.auth;
        process.env.ASTA_ACCOUNT_DATA_DIR = this.paths.data;
        process.env.ASTA_ACCOUNT_LOGS_DIR = this.paths.logs;
        process.env.ASTA_ACCOUNT_CACHE_DIR = this.paths.cache;
        return this;
    }

    /** One-call setup: directories exist, config.json exists, env vars published. */
    static bootstrap({ id = DEFAULT_ACCOUNT_ID, projectRoot } = {}) {
        const account = new AccountContext({ id, projectRoot });
        account.ensureDirectories();
        account.loadOrCreateConfig();
        account.publishToEnv();
        return account;
    }
}

export { DEFAULT_ACCOUNT_ID };
