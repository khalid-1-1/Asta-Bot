/**
 * core/account/paths.js
 * -----------------------------------------------------------------------
 * Stage 2 (Account Context & Storage Refactor).
 *
 * A tiny, dependency-free resolver that every module which used to
 * hardcode a path under `asta/`, `handlers/`, the project root, or
 * `ملف_الاتصال/` now calls instead. It reads the environment variables
 * that `core/account/AccountContext.js` sets once, early in process
 * bootstrap (see `index.js` / `main.js`).
 *
 * Why environment variables and not a direct import of AccountContext
 * in every file: several of these modules (plugins especially) are
 * loaded dynamically, in isolation, and must keep working exactly as
 * before if something ever imports them without going through the
 * normal `index.js` → `main.js` boot path (a standalone script, a unit
 * test, a REPL). An unset env var here means "AccountContext hasn't
 * run" and every helper below falls back to the *exact* pre-Stage-2
 * path, so behavior is unchanged unless AccountContext is actually
 * driving the process - which is also why this file, on its own,
 * proves nothing: it's the call sites in main.js/handlers/plugins that
 * make Stage 2 real, not this file's existence.
 */

import path from 'path';

export function getAccountId(fallback = 'default') {
    return process.env.ASTA_ACCOUNT_ID || fallback;
}

export function getAccountRootDir(fallback) {
    return process.env.ASTA_ACCOUNT_ROOT_DIR || fallback;
}

export function getAccountAuthDir(fallback) {
    return process.env.ASTA_ACCOUNT_AUTH_DIR || fallback;
}

export function getAccountDataDir(fallback) {
    return process.env.ASTA_ACCOUNT_DATA_DIR || fallback;
}

export function getAccountLogsDir(fallback) {
    return process.env.ASTA_ACCOUNT_LOGS_DIR || fallback;
}

export function getAccountCacheDir(fallback) {
    return process.env.ASTA_ACCOUNT_CACHE_DIR || fallback;
}

/**
 * Stage 6 (Security + Account Isolation + Theme Restoration): resolves
 * accounts/<id>/config.json - the same file AccountContext#loadOrCreateConfig
 * already reads/writes - so that modules loaded independently of an
 * AccountContext instance (plugins, main.js's theme bootstrap) can reach
 * the SAME per-account config file for account-scoped settings like the
 * selected theme/sound (see core/account/themeConfig.js), instead of each
 * one either hardcoding a shared global path or reimplementing its own
 * resolution logic.
 */
export function getAccountConfigPath(fallback) {
    const root = getAccountRootDir(null);
    return root ? path.join(root, 'config.json') : fallback;
}

/** True once AccountContext has actually initialized this process. */
export function isAccountContextActive() {
    return Boolean(process.env.ASTA_ACCOUNT_ID);
}
