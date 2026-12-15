/**
 * core/channelBrand.js - puts the bot's WhatsApp channel on every command reply.
 * -----------------------------------------------------------------------
 * Every ordinary text / image / video / document message the bot sends - command
 * replies, admin messages, welcome and other automatic messages - carries the
 * "forwarded from channel" header of the channel configured in asta/channel.json
 * (or ASTA_CHANNEL_JID / _NAME / _URL). That is the same header the menus show.
 *
 *  - Exclusions use a safe execution context: runWithoutChannelBrand(fn) switches
 *    the channel off for everything fn sends, even asynchronously. Commands in
 *    plugins/الزرف (Zarf) and every Fajr campaign message use it.
 *  - The header is added once: a message that already carries it is left as it is.
 *  - Reactions, deletes, edits, polls, stickers, voice notes and messages that already
 *    carry a channel header (the menus) are left as they are.
 *  - Switch it off with ASTA_CHANNEL_ON_REPLIES=off.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { loadChannel } from './buttons/card.js';

const als = new AsyncLocalStorage();
const excludedAls = new AsyncLocalStorage();
const BRANDED_KEYS = ['text', 'image', 'video', 'document'];
const SKIP_KEYS = ['edit', 'delete', 'react', 'forward', 'poll', 'sticker', 'audio', 'location', 'contacts', 'viewOnceMessage', 'interactiveMessage'];

/** Run fn so that everything it sends (also later, asynchronously) carries the channel. */
export function runWithChannelBrand(fn) {
    return excludedAls.run(false, () => als.run(true, fn));
}

/** Run fn so that nothing it sends carries the channel (Zarf, Fajr campaign). Wins over any outer branding. */
export function runWithoutChannelBrand(fn) {
    return excludedAls.run(true, fn);
}

export function isChannelBrandExcluded() {
    return excludedAls.getStore() === true;
}

/** True when a send happens inside a command run or outside of one, as long as it is not excluded. */
export function isChannelBrandActive() {
    return !isChannelBrandExcluded();
}

/** Wrap a socket so every send it makes is excluded from channel branding (used by the Fajr system). */
export function excludeSocketFromChannelBrand(sock) {
    if (!sock || typeof sock !== 'object' || sock.__channelExcludedView) return sock;
    return new Proxy(sock, {
        get(target, prop, receiver) {
            if (prop === '__channelExcludedView') return true;
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') return value;
            return (...args) => runWithoutChannelBrand(() => value.apply(target, args));
        },
    });
}

let cached = { at: 0, channel: null };
function currentChannel(env = process.env) {
    const now = Date.now();
    if (now - cached.at > 60_000) cached = { at: now, channel: loadChannel(process.cwd(), env) };
    return cached.channel;
}

/** Content with the channel header added (a copy), or the very same object when nothing applies. */
export function brandContent(content, channel) {
    if (!content || typeof content !== 'object' || !channel?.jid) return content;
    if (SKIP_KEYS.some((k) => k in content)) return content;
    if (!BRANDED_KEYS.some((k) => k in content)) return content;
    if (content.contextInfo?.forwardedNewsletterMessageInfo) return content;
    return {
        ...content,
        contextInfo: {
            ...(content.contextInfo || {}),
            isForwarded: true,
            forwardingScore: Math.max(1, Number(content.contextInfo?.forwardingScore) || 0),
            forwardedNewsletterMessageInfo: { newsletterJid: channel.jid, newsletterName: channel.name || 'Asta', serverMessageId: -1 },
        },
    };
}

export function installChannelBrand(sock, { env = process.env } = {}) {
    if (!sock || sock.__channelBrandInstalled || typeof sock.sendMessage !== 'function') return sock;
    Object.defineProperty(sock, '__channelBrandInstalled', { value: true, enumerable: false });
    const original = sock.sendMessage.bind(sock);
    sock.sendMessage = (jid, content, ...rest) => {
        try {
            if (isChannelBrandActive() && String(env.ASTA_CHANNEL_ON_REPLIES || '').toLowerCase() !== 'off') content = brandContent(content, currentChannel(env));
        } catch { /* branding must never break a reply */ }
        return original(jid, content, ...rest);
    };
    return sock;
}

export default { runWithChannelBrand, runWithoutChannelBrand, isChannelBrandActive, isChannelBrandExcluded, excludeSocketFromChannelBrand, brandContent, installChannelBrand };
