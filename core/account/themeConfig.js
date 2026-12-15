/**
 * core/account/themeConfig.js
 * -----------------------------------------------------------------------
 * CONSOLE theme + sound (an OPERATOR / server-console setting).
 *
 * History: Stage 6 moved the selected theme/sound out of two shared files
 * (asta/themes/settings.txt, soundState.txt) into each account's own
 * accounts/<id>/config.json. Stage 9 (True Multi-User SaaS) moves it once
 * more, because the theme is NOT a bot setting an end user should ever see:
 * it only decides the ASCII banner, accent colour and sound of the SERVER
 * console the operator watches. So:
 *
 *   database/console.json   { "theme": "2", "sound": false,
 *                             "accounts": { "<accountId>": { "theme": "3" } } }
 *
 *   - `theme` / `sound` : the operator's console defaults;
 *   - `accounts[id].theme` : optional per-account accent, so an operator
 *     watching many accounts' log lines can tell the tags apart.
 *
 * It is written ONLY by operator tooling (never by the user-facing
 * Dashboard API, and never from WhatsApp) and it is never stored in, or
 * read from, accounts/<id>/config.json any more. The asset folders
 * (asta/themes/<n>/) are unchanged and shared.
 *
 * Migration (migrateLegacyThemeSettings, run by AccountManager#init):
 *   1. if database/console.json does not exist yet, seed theme/sound from
 *      the original "default" account's legacy config.json keys, or - for
 *      installs older than Stage 6 - from asta/themes/settings.txt +
 *      soundState.txt, or plain defaults;
 *   2. an account whose legacy theme differs from the console default keeps
 *      it as accounts[id].theme (its tag colour does not change on upgrade);
 *   3. the legacy `theme` / `sound` keys are removed from every
 *      accounts/<id>/config.json.
 * Idempotent: running it again changes nothing.
 */

import fs from 'fs-extra';
import path from 'path';
import crypto from 'crypto';
import { pathToFileURL } from 'url';
import { stripLegacyConsoleKeys } from './accountSettings.js';

const DEFAULT_THEME = '1';
const DEFAULT_SOUND = false;
// The theme name ends up in a filesystem path (asta/themes/<name>/), so it
// is restricted to a plain token - never something with separators or "..".
const THEME_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function isValidThemeName(name) {
    return typeof name === 'string' && THEME_NAME_RE.test(name);
}

export function consoleConfigPath(projectRoot) {
    return path.join(projectRoot, 'database', 'console.json');
}

function legacyPaths(projectRoot) {
    const themesDir = path.join(projectRoot, 'asta', 'themes');
    return {
        settings: path.join(themesDir, 'settings.txt'),
        soundState: path.join(themesDir, 'soundState.txt'),
    };
}

function readLegacyTheme(projectRoot) {
    try {
        const { settings } = legacyPaths(projectRoot);
        if (!fs.existsSync(settings)) return null;
        const value = fs.readFileSync(settings, 'utf-8').trim().replace(/[[\]]/g, '');
        return isValidThemeName(value) ? value : null;
    } catch (e) {
        return null;
    }
}

function readLegacySound(projectRoot) {
    try {
        const { soundState } = legacyPaths(projectRoot);
        if (!fs.existsSync(soundState)) return null;
        return fs.readFileSync(soundState, 'utf-8').trim() === '[on]';
    } catch (e) {
        return null;
    }
}

function normalizeConsoleConfig(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const accounts = {};
    if (r.accounts && typeof r.accounts === 'object') {
        for (const [id, v] of Object.entries(r.accounts)) {
            if (/^[a-zA-Z0-9_-]{3,64}$/.test(id) && v && isValidThemeName(v.theme)) accounts[id] = { theme: v.theme };
        }
    }
    return {
        theme: isValidThemeName(r.theme) ? r.theme : DEFAULT_THEME,
        sound: typeof r.sound === 'boolean' ? r.sound : DEFAULT_SOUND,
        accounts,
    };
}

/** The operator's Console settings (defaults if the file is missing/corrupt). */
export function readConsoleConfig(projectRoot) {
    if (!projectRoot) return normalizeConsoleConfig(null);
    try {
        return normalizeConsoleConfig(JSON.parse(fs.readFileSync(consoleConfigPath(projectRoot), 'utf8')));
    } catch (e) {
        return normalizeConsoleConfig(null);
    }
}

function writeConsoleConfigFile(projectRoot, config) {
    const file = consoleConfigPath(projectRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

/**
 * Operator-level update of the Console settings. `patch` may contain
 * { theme?, sound?, accountThemes?: { [accountId]: themeName|null } }.
 * Invalid values are ignored (never written). Returns the new config.
 */
export function writeConsoleConfig(projectRoot, patch = {}) {
    const current = readConsoleConfig(projectRoot);
    if (isValidThemeName(patch.theme)) current.theme = patch.theme;
    if (typeof patch.sound === 'boolean') current.sound = patch.sound;
    if (patch.accountThemes && typeof patch.accountThemes === 'object') {
        for (const [id, name] of Object.entries(patch.accountThemes)) {
            if (!/^[a-zA-Z0-9_-]{3,64}$/.test(id)) continue;
            if (name === null) delete current.accounts[id];
            else if (isValidThemeName(name)) current.accounts[id] = { theme: name };
        }
    }
    writeConsoleConfigFile(projectRoot, current);
    return current;
}

/**
 * The Console theme + sound for THIS process's account (read-only for a
 * Worker). With no account context, or no projectRoot, plain defaults.
 * Never writes anything.
 */
export function readThemeSoundConfig(projectRoot) {
    const cfg = readConsoleConfig(projectRoot);
    const id = process.env.ASTA_ACCOUNT_ID || null;
    const theme = (id && cfg.accounts[id]?.theme) || cfg.theme;
    return { theme, sound: cfg.sound };
}

/** Operator-level write of the GLOBAL console theme/sound (kept under the old name for operator scripts). */
export function writeThemeSoundConfig(patch, projectRoot) {
    if (!projectRoot) return false;
    try {
        writeConsoleConfig(projectRoot, { theme: patch?.theme, sound: patch?.sound });
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * One-time, idempotent migration - see the file header. `accountIds` are the
 * ids currently in the registry. Returns a small report (for logging/tests).
 */
export function migrateLegacyThemeSettings(projectRoot, accountIds = []) {
    const report = { seeded: false, accountThemes: [], stripped: [] };
    const file = consoleConfigPath(projectRoot);
    const existed = fs.existsSync(file);
    const legacy = {};
    for (const id of accountIds) {
        if (!/^[a-zA-Z0-9_-]{3,64}$/.test(id)) continue;
        const cfgPath = path.join(projectRoot, 'accounts', id, 'config.json');
        if (!fs.existsSync(cfgPath)) continue;
        let removed = {};
        try {
            const rec = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            if (rec && ('theme' in rec || 'sound' in rec)) legacy[id] = { theme: rec.theme, sound: rec.sound };
            removed = stripLegacyConsoleKeys(cfgPath);
        } catch (e) { /* unreadable config: nothing to migrate for it */ }
        if (Object.keys(removed).length) report.stripped.push(id);
    }

    const cfg = readConsoleConfig(projectRoot);
    let dirty = false;
    if (!existed) {
        const src = legacy.default || {};
        const theme = isValidThemeName(src.theme) ? src.theme : readLegacyTheme(projectRoot) || DEFAULT_THEME;
        const sound = typeof src.sound === 'boolean' ? src.sound : (readLegacySound(projectRoot) ?? DEFAULT_SOUND);
        cfg.theme = theme;
        cfg.sound = sound;
        dirty = true;
        report.seeded = true;
    }
    for (const [id, v] of Object.entries(legacy)) {
        if (isValidThemeName(v.theme) && v.theme !== cfg.theme && !cfg.accounts[id]) {
            cfg.accounts[id] = { theme: v.theme };
            report.accountThemes.push(id);
            dirty = true;
        }
    }
    if (dirty) writeConsoleConfigFile(projectRoot, cfg);
    return report;
}

// -----------------------------------------------------------------------
// Shared theme-ASSET loading (unchanged): used by main.js's per-account
// bootstrap, index.js's Supervisor banner and AccountManager's tag colouring.
// -----------------------------------------------------------------------

/**
 * Which theme name a given account's console output uses, straight off
 * disk - no AccountContext/env vars needed (the Supervisor manages many
 * accounts and never runs "inside" any one of them). Reads the operator's
 * Console config only - never accounts/<id>/config.json.
 */
export function getSelectedThemeName(accountId, projectRoot) {
    const cfg = readConsoleConfig(projectRoot);
    return (accountId && cfg.accounts[accountId]?.theme) || cfg.theme || DEFAULT_THEME;
}

function firstThemeJsFile(themeFolder) {
    if (!fs.existsSync(themeFolder)) return null;
    const jsFiles = fs.readdirSync(themeFolder).filter((f) => f.endsWith('.js'));
    return jsFiles.length ? path.join(themeFolder, jsFiles[0]) : null;
}

/**
 * Synchronous, regex-only accent-color lookup for one theme - deliberately
 * does NOT `import()` the theme's .js file (unlike loadThemeAssets()
 * below), so it never executes an account's theme module inside the
 * SUPERVISOR's own process. Used by AccountManager to color that
 * account's [scope] tag for every line the Supervisor relays from it -
 * see core/account/AccountManager.js#_spawn and core/terminalLogger.js's
 * file header for why the tag has to be colored on the Supervisor side
 * at all (a Worker's own terminalLogger calls never reach the Supervisor;
 * only its raw, unformatted stdout text does).
 */
export function getThemeColorSync(themeName, projectRoot) {
    try {
        if (!isValidThemeName(themeName)) return null;
        const filePath = firstThemeJsFile(path.join(projectRoot, 'asta', 'themes', themeName));
        if (!filePath) return null;
        const content = fs.readFileSync(filePath, 'utf-8');
        const match = content.match(/chalk\.hex\(['"](#(?:[0-9A-Fa-f]{6}))['"]\)/);
        return match ? match[1] : null;
    } catch (e) {
        return null;
    }
}

/**
 * Full theme assets (rendered ASCII art + accent color + bundled sound
 * file), for whoever actually needs to DISPLAY/PLAY a theme rather than
 * just know its accent color. This does `import()` the theme's .js file
 * (that's how the ASCII art itself is generated), so it's only meant to
 * be called for the account/theme the CALLING process is actually about
 * to show something for - main.js for its own account's bootstrap,
 * index.js once for the Supervisor's own startup banner (see that file's
 * printBanner()) - never in a loop over every account from the
 * Supervisor, which is what getThemeColorSync() above is for instead.
 */
export async function loadThemeAssets(themeName, projectRoot) {
    try {
        if (!isValidThemeName(themeName)) return null;
        const themeFolder = path.join(projectRoot, 'asta', 'themes', themeName);
        const asciiArtPath = firstThemeJsFile(themeFolder);
        if (!asciiArtPath) return null;
        const themeArt = await import(pathToFileURL(asciiArtPath).href);
        const mp3Files = fs.readdirSync(themeFolder).filter((f) => f.endsWith('.mp3'));
        const soundPath = mp3Files.length ? path.join(themeFolder, mp3Files[0]) : '';
        const themeContent = fs.readFileSync(asciiArtPath, 'utf-8');
        const match = themeContent.match(/chalk\.hex\(['"](#(?:[0-9A-Fa-f]{6}))['"]\)/);
        return { asciiArt: themeArt.asciiArt || '', soundPath, themeColor: match ? match[1] : 'FF6BFF' };
    } catch (e) {
        return null;
    }
}
