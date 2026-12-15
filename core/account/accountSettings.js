/**
 * core/account/accountSettings.js
 * -----------------------------------------------------------------------
 * Stage 9 (True Multi-User SaaS) - account-scoped BOT SETTINGS.
 *
 * Before Stage 9 the bot's live prefix, on/off state and access mode were
 * text fields inside the SHARED SOURCE FILE asta/config.js, rewritten by
 * regex from a WhatsApp command. Every account (Worker process) read that
 * one file, so changing the prefix for one bot changed it for all of them.
 *
 * Now the settings of an account live in that account's own
 * accounts/<id>/config.json, under the `settings` key:
 *
 *     { "accountId": "...", ..., "settings": { "prefix": ".", "bot": "on", "mode": "public" } }
 *
 * Two audiences use this module:
 *   - the SUPERVISOR / central Dashboard, which validates and WRITES an
 *     account's settings (AccountManager#updateAccountSettings) - it always
 *     passes an explicit config path derived from a validated account id;
 *   - the WORKER, which only READS them, on every incoming message, through
 *     getLiveSettings() below (cheap: one stat() + a cached parse, re-read
 *     only when the file changed). That is what makes a prefix change take
 *     effect immediately with no restart.
 *
 * What is deliberately NOT a setting here:
 *   - the Console theme / sound (an operator/server concern - see
 *     core/account/themeConfig.js and database/console.json);
 *   - anything about identity or ownership (role, ownerUserId, accountId).
 * validateSettingsPatch() rejects every key that is not in the allow-list,
 * which is what stops a request body like { "theme": "3" } or
 * { "ownerUserId": "usr_x" } from ever reaching config.json.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getAccountConfigPath } from './paths.js';

export const DEFAULT_PREFIX = '.';
export const MAX_PREFIX_LENGTH = 3;

export const ACCOUNT_SETTING_DEFAULTS = Object.freeze({
    prefix: DEFAULT_PREFIX,
    bot: 'on',
    mode: 'public',
});

/**
 * Access modes an ordinary user may choose for their own bot. "owner" is
 * included - a user fully controls their own bot, and the account's own
 * WhatsApp number is automatically Owner+Elite in it anyway (see
 * handlers/messages.js). "developer" is deliberately excluded: setting a
 * bot to developer-only would lock its own owner out of their own bot,
 * leaving only the hardcoded global developer able to use it.
 */
export const USER_MODES = Object.freeze(['public', 'elite', 'owner']);
/** Access modes a developer/superadmin may set on any bot. "owner"/"dev" lock the bot to hardcoded developer/owner numbers, which is not something an end user needs. */
export const DEVELOPER_MODES = Object.freeze(['public', 'elite', 'owner', 'dev']);

export const SETTING_KEYS = Object.freeze(['prefix', 'bot', 'mode']);

// 1-3 code points, no whitespace, no control/format/unassigned/private-use
// characters (\p{C}) - which also excludes zero-width and bidi-override
// characters that could make a prefix look like something else.
const PREFIX_RE = /^[^\s\p{C}]{1,3}$/u;

/**
 * An empty prefix ("no prefix") is a deliberately valid choice, not just a
 * legacy leftover: the WhatsApp `اعدادات بريفكس` command has always allowed
 * it (typing nothing, or "فارغ", clears the prefix) and normalizeStoredSettings()
 * preserves "" for exactly that reason. This must accept "" too, or the
 * Dashboard rejects as "invalid" a value the bot command accepts fine.
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 */
export function validatePrefix(value) {
    if (typeof value !== 'string') return { ok: false, error: 'prefix must be a string' };
    if (value === '') return { ok: true, value: '' };
    if (!PREFIX_RE.test(value)) {
        return { ok: false, error: `prefix must be empty (no prefix), or 1-${MAX_PREFIX_LENGTH} visible characters with no spaces` };
    }
    return { ok: true, value };
}

/**
 * Validates a settings patch coming from the Dashboard.
 * @param {object} patch
 * @param {{ role?: 'user'|'developer' }} [opts] Which set of access modes is allowed.
 * @returns {{ ok: true, patch: object } | { ok: false, errors: Record<string,string> }}
 */
export function validateSettingsPatch(patch, { role = 'user' } = {}) {
    const errors = {};
    const clean = {};
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return { ok: false, errors: { _: 'settings must be an object' } };
    }
    for (const key of Object.keys(patch)) {
        if (!SETTING_KEYS.includes(key)) {
            errors[key] = 'unknown or read-only setting';
            continue;
        }
        const value = patch[key];
        if (key === 'prefix') {
            const r = validatePrefix(value);
            if (r.ok) clean.prefix = r.value; else errors.prefix = r.error;
        } else if (key === 'bot') {
            if (value === 'on' || value === 'off') clean.bot = value;
            else errors.bot = 'bot must be "on" or "off"';
        } else if (key === 'mode') {
            const allowed = role === 'developer' ? DEVELOPER_MODES : USER_MODES;
            if (typeof value === 'string' && allowed.includes(value)) clean.mode = value;
            else errors.mode = `mode must be one of: ${allowed.join(', ')}`;
        }
    }
    if (Object.keys(errors).length) return { ok: false, errors };
    if (Object.keys(clean).length === 0) return { ok: false, errors: { _: 'nothing to update' } };
    return { ok: true, patch: clean };
}

/** Coerces whatever is stored on disk into a complete, valid settings object (a hand-edited or partial file never crashes a Worker). A legacy EMPTY prefix ("") is preserved, because the pre-Stage-9 bot allowed it and silently changing it would change that bot's behaviour. */
export function normalizeStoredSettings(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    const prefix = typeof s.prefix === 'string' && (s.prefix === '' || PREFIX_RE.test(s.prefix)) ? s.prefix : ACCOUNT_SETTING_DEFAULTS.prefix;
    const bot = s.bot === 'off' ? 'off' : 'on';
    const mode = DEVELOPER_MODES.includes(s.mode) ? s.mode : ACCOUNT_SETTING_DEFAULTS.mode;
    return { prefix, bot, mode };
}

function readRecord(configPath) {
    try {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
        return {};
    }
}

/** Reads the settings of the account whose config.json is at `configPath` (defaults for anything missing). */
export function readSettings(configPath) {
    return normalizeStoredSettings(readRecord(configPath).settings);
}

export function hasStoredSettings(configPath) {
    const rec = readRecord(configPath);
    return Boolean(rec.settings && typeof rec.settings === 'object');
}

/** Atomic write: tmp file in the same directory -> rename. A crash can never leave a truncated config.json. */
export function writeRecordAtomic(configPath, record) {
    const tmp = `${configPath}.tmp.${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, configPath);
}

/**
 * Merges an ALREADY VALIDATED patch into accounts/<id>/config.json.
 * Also drops the pre-Stage-9 `theme`/`sound` keys if they are still there:
 * those are Console (operator) settings and no longer belong in an
 * account's own config.
 * @returns {{prefix:string, bot:string, mode:string}} the effective settings
 */
export function writeSettings(configPath, validatedPatch) {
    const record = readRecord(configPath);
    const merged = { ...normalizeStoredSettings(record.settings), ...validatedPatch };
    record.settings = merged;
    delete record.theme;
    delete record.sound;
    writeRecordAtomic(configPath, record);
    return merged;
}

/**
 * Removes the legacy `theme` / `sound` keys from an account config.json
 * (returns the removed values so the caller can migrate them to the
 * operator Console config). No-op if there is nothing to strip.
 */
export function stripLegacyConsoleKeys(configPath) {
    const record = readRecord(configPath);
    const removed = {};
    if ('theme' in record) { removed.theme = record.theme; delete record.theme; }
    if ('sound' in record) { removed.sound = record.sound; delete record.sound; }
    if (Object.keys(removed).length) writeRecordAtomic(configPath, record);
    return removed;
}

/**
 * One-time migration input for the ORIGINAL "default" account: reads the
 * pre-Stage-9 values out of the text of asta/config.js (where the old
 * WhatsApp settings command used to regex-edit them) so upgrading keeps
 * that bot's prefix / on-off / mode exactly as they were.
 */
export function parseLegacyConfigSource(sourceText) {
    const out = {};
    const prefix = sourceText.match(/let\s+prefix\s*=\s*['"](.*?)['"];/);
    if (prefix) out.prefix = prefix[1];
    const bot = sourceText.match(/bot:\s*['"](on|off)['"]/);
    if (bot) out.bot = bot[1];
    const mode = sourceText.match(/mode:\s*['"](on|off|public|elite|owner|dev)['"]/);
    if (mode) out.mode = mode[1] === 'on' ? 'elite' : mode[1] === 'off' ? 'public' : mode[1];
    return out;
}

// -----------------------------------------------------------------------
// Worker side: live, cached reader
// -----------------------------------------------------------------------
let cache = { path: null, mtimeMs: -1, size: -1, ino: -1, settings: null };

/** Forces the next getLiveSettings() call to re-read config.json (called when the Dashboard says "settings changed"). */
export function invalidateSettingsCache() {
    cache = { path: null, mtimeMs: -1, size: -1, ino: -1, settings: null };
}

/**
 * The CURRENT process's account settings. Re-reads the file only when its
 * mtime/size changed, so calling this once per incoming message is cheap.
 * Never throws: an unreadable file yields the defaults (or, if we already
 * had good values in memory, keeps those).
 */
export function getLiveSettings(configPath = getAccountConfigPath(null)) {
    if (!configPath) return { ...ACCOUNT_SETTING_DEFAULTS };
    try {
        const st = fs.statSync(configPath);
        // writeRecordAtomic() renames a NEW file over the old one, so the inode changes on every write - that catches an edit even on a filesystem with coarse mtime resolution.
        if (cache.path === configPath && cache.mtimeMs === st.mtimeMs && cache.size === st.size && cache.ino === st.ino && cache.settings) {
            return cache.settings;
        }
        const settings = readSettings(configPath);
        cache = { path: configPath, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, settings };
        return settings;
    } catch (e) {
        return cache.path === configPath && cache.settings ? cache.settings : { ...ACCOUNT_SETTING_DEFAULTS };
    }
}

export default {
    ACCOUNT_SETTING_DEFAULTS, DEFAULT_PREFIX, MAX_PREFIX_LENGTH, USER_MODES, DEVELOPER_MODES, SETTING_KEYS,
    validatePrefix, validateSettingsPatch, normalizeStoredSettings, readSettings, hasStoredSettings, writeSettings,
    stripLegacyConsoleKeys, parseLegacyConfigSource, invalidateSettingsCache, getLiveSettings, writeRecordAtomic,
};
