/**
 * core/prefix.js - one central place for the command prefix a user SEES.
 * -----------------------------------------------------------------------
 * Every text that shows a command to the user is written with the token
 *     {prefix}
 * (e.g. "{prefix}اونر اضف"). Right before a message leaves the bot, that token
 * is replaced with the prefix of THE BOT INSTANCE that is sending it:
 *     "."  -> ".اونر اضف"      "!"  -> "!اونر اضف"      "فار" -> "فاراونر اضف"
 *
 * - Each bot account runs in its own worker process with its own config.json, so
 *   getPrefix() always answers for the instance that asks - never a shared value.
 * - The replacement is applied to a COPY of the outgoing content, so shared
 *   constants are never mutated (a changed prefix is picked up on the next send).
 * - Commands under plugins/الزرف (the Zarf folder) are completely excluded:
 *   while one of them runs, nothing is replaced (see runWithoutPrefixResolution).
 * - Which commands are executed, and how, is not touched here: this module only
 *   changes how a command is DISPLAYED.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { getLiveSettings, DEFAULT_PREFIX } from './account/accountSettings.js';

export const PREFIX_TOKEN = '{prefix}';
export const ZARF_FOLDER = 'الزرف';

const bypass = new AsyncLocalStorage();

/**
 * The prefix of the bot instance in `botContext`.
 *   - undefined          -> this process's own account (the normal case)
 *   - a string           -> that string is the prefix
 *   - { prefix }         -> that value
 *   - { settings }       -> settings.prefix
 *   - { configPath }     -> read that account's config.json
 *   - { getPrefix() }    -> its answer
 */
export function getPrefix(botContext) {
    try {
        if (typeof botContext === 'string') return botContext;
        if (botContext && typeof botContext === 'object') {
            if (typeof botContext.getPrefix === 'function') return String(botContext.getPrefix() ?? '');
            if (typeof botContext.prefix === 'string') return botContext.prefix;
            if (botContext.settings && typeof botContext.settings.prefix === 'string') return botContext.settings.prefix;
            if (typeof botContext.configPath === 'string') {
                const p = getLiveSettings(botContext.configPath)?.prefix;
                return typeof p === 'string' ? p : DEFAULT_PREFIX;
            }
        }
        const p = getLiveSettings()?.prefix;
        return typeof p === 'string' ? p : DEFAULT_PREFIX;
    } catch {
        return DEFAULT_PREFIX;
    }
}

/** Replace every {prefix} in a string. */
export function resolvePrefixText(text, prefix) {
    if (typeof text !== 'string' || !text.includes(PREFIX_TOKEN)) return text;
    // Native buttons carry their texts inside JSON strings: a prefix such as " or \ must be escaped there.
    const p = /["\\]/.test(prefix) && /^\s*(?:\{\s*"|\[\s*[[{"])/.test(text) ? JSON.stringify(prefix).slice(1, -1) : prefix;
    return text.split(PREFIX_TOKEN).join(p);
}

const isBinary = (v) => v instanceof Uint8Array || (typeof Buffer !== 'undefined' && Buffer.isBuffer(v));
const isLong = (v) => v && typeof v === 'object' && typeof v.low === 'number' && typeof v.high === 'number' && typeof v.unsigned === 'boolean';

function hasToken(value, seen) {
    if (typeof value === 'string') return value.includes(PREFIX_TOKEN);
    if (!value || typeof value !== 'object' || isBinary(value) || isLong(value) || value instanceof Date) return false;
    if (seen.has(value)) return false;
    seen.add(value);
    for (const k of Object.keys(value)) if (hasToken(value[k], seen)) return true;
    return false;
}

function replaceDeep(value, prefix, seen) {
    if (typeof value === 'string') return resolvePrefixText(value, prefix);
    if (!value || typeof value !== 'object' || isBinary(value) || isLong(value) || value instanceof Date) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    if (!hasToken(value, new WeakSet())) return value; // untouched branches keep their identity
    if (Array.isArray(value)) return value.map((v) => replaceDeep(v, prefix, seen));
    const copy = Object.create(Object.getPrototypeOf(value));
    for (const k of Object.keys(value)) copy[k] = replaceDeep(value[k], prefix, seen);
    return copy;
}

/** Copy of `content` (a text, a sendMessage payload or a WhatsApp message proto) with every {prefix} replaced. */
export function resolvePrefixDeep(content, prefix) {
    return replaceDeep(content, prefix, new WeakSet());
}

/** Run fn with prefix resolution switched off (used for Zarf commands). */
export function runWithoutPrefixResolution(fn) {
    return bypass.run(true, fn);
}

export function isPrefixResolutionBypassed() {
    return bypass.getStore() === true;
}

const decodeEscapes = (s) => String(s).replace(/#U([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

/** True for a plugin file that lives in the Zarf folder (also when a tool mangled the Arabic folder name to #Uxxxx). */
export function isZarfPluginPath(filePath) {
    if (!filePath) return false;
    const parts = decodeEscapes(filePath).split(/[\\/]+/);
    return parts.slice(0, -1).includes(ZARF_FOLDER);
}

export function isZarfHandler(handler) {
    return Boolean(handler) && isZarfPluginPath(handler.filePath);
}

/**
 * Make sock.sendMessage / sock.relayMessage resolve {prefix} for THIS socket's bot.
 * Idempotent. `getContext` (optional) supplies the botContext for getPrefix().
 */
export function installPrefixResolver(sock, getContext = () => undefined) {
    if (!sock || sock.__prefixResolverInstalled) return sock;
    Object.defineProperty(sock, '__prefixResolverInstalled', { value: true, enumerable: false });

    if (typeof sock.sendMessage === 'function') {
        const original = sock.sendMessage.bind(sock);
        sock.sendMessage = (jid, content, ...rest) => {
            if (!isPrefixResolutionBypassed() && content && typeof content === 'object' && hasToken(content, new WeakSet())) {
                content = resolvePrefixDeep(content, getPrefix(getContext()));
            }
            return original(jid, content, ...rest);
        };
    }
    if (typeof sock.relayMessage === 'function') {
        const originalRelay = sock.relayMessage.bind(sock);
        sock.relayMessage = (jid, message, ...rest) => {
            if (!isPrefixResolutionBypassed() && message && typeof message === 'object' && hasToken(message, new WeakSet())) {
                message = resolvePrefixDeep(message, getPrefix(getContext()));
            }
            return originalRelay(jid, message, ...rest);
        };
    }
    return sock;
}

export default { PREFIX_TOKEN, ZARF_FOLDER, getPrefix, resolvePrefixText, resolvePrefixDeep, runWithoutPrefixResolution, isPrefixResolutionBypassed, isZarfPluginPath, isZarfHandler, installPrefixResolver };
