/**
 * core/install/installPolicy.js
 * -----------------------------------------------------------------------
 * Who is asking, which chat is truly private, and which numbers are protected -
 * for the "تنصيب" (install) command.
 *
 * This file deliberately does NOT own a permission system. Developer / Owner
 * identity always comes from handlers/permissions.js (which in turn reads
 * handlers/developer.js and handlers/owner-pro.js); it is injected as `permissions`
 * so the policy can be unit-tested without Baileys or the jsonion store.
 *
 * Four different things are kept apart on purpose:
 *   - WhatsApp developer      permissions.isDeveloper()           (DEV_NUMBERS / DEV_LIDS)
 *   - WhatsApp owner          permissions.isOwner() minus the developer check (owner-pro store)
 *   - dashboard primary owner a dashboard user flagged isPrimaryOwner (or any non-"user" dashboard role)
 *   - customer account        a dashboard user with role "user"
 */

const PN_SUFFIX = "@s.whatsapp.net";
const LID_SUFFIX = "@lid";

export const ROLE = Object.freeze({ DEVELOPER: "developer", USER: "user" });

/** "201012345678:12@s.whatsapp.net" -> "201012345678" ; anything else -> "" */
export function digitsOfJid(jid) {
    return String(jid ?? "").split("@")[0].split(":")[0].replace(/\D/g, "");
}

export const isPnJid = (jid) => typeof jid === "string" && jid.endsWith(PN_SUFFIX);
export const isLidJid = (jid) => typeof jid === "string" && jid.endsWith(LID_SUFFIX);
export const isGroupJid = (jid) => typeof jid === "string" && jid.endsWith("@g.us");
const isPrivateChat = (jid) => isPnJid(jid) || isLidJid(jid);

/** Strips the ":device" part so a JID is comparable: "2010:5@s.whatsapp.net" -> "2010@s.whatsapp.net". */
export function cleanJid(jid) {
    const s = String(jid ?? "");
    const at = s.indexOf("@");
    if (at === -1) return "";
    return `${s.slice(0, at).split(":")[0]}${s.slice(at)}`;
}

/**
 * Everything WhatsApp told us about the sender of this message, split into the two address
 * spaces Baileys 7 uses. Only values that really are in the right address space are returned:
 * a LID is never reported as a phone number (a LID's digits are NOT a phone number).
 *
 * @returns {{ pnJids: string[], lidJids: string[], phoneDigits: string|null }}
 */
export function collectIdentity({ msg, sender, chatId } = {}) {
    const key = msg?.key || {};
    const raw = [
        key.participantAlt,
        key.participant,
        key.remoteJidAlt,
        isPrivateChat(chatId) ? chatId : null,
        sender?.pn,
        sender?.lid,
    ];
    const pnJids = new Set();
    const lidJids = new Set();
    for (const value of raw) {
        const jid = cleanJid(value);
        if (!jid) continue;
        if (isPnJid(jid)) pnJids.add(jid);
        else if (isLidJid(jid)) lidJids.add(jid);
    }
    // sender.pn built by handlers/messages.js can be a LID's digits with a PN suffix when WhatsApp gave no
    // PN at all. It is only trusted as a phone number if it was not ALSO seen as a LID.
    const lidDigits = new Set([...lidJids].map(digitsOfJid));
    const trustedPn = [...pnJids].filter((j) => !lidDigits.has(digitsOfJid(j)));
    const phoneDigits = trustedPn.length ? digitsOfJid(trustedPn[0]) : null;
    return { pnJids: trustedPn, lidJids: [...lidJids], phoneDigits };
}

/**
 * The JID of the REQUESTER's own private chat, or null when it cannot be established safely.
 * Never returns a group id (or any broadcast/newsletter id).
 */
export function privateJidOf(msg, sender, chatId) {
    if (isPrivateChat(chatId)) return cleanJid(chatId);
    if (!isGroupJid(chatId)) return null;
    // In a group the only trustworthy source is the sender identity WhatsApp attached to the message.
    // collectIdentity() already drops a "phone number" that is really a LID's digits.
    const { pnJids, lidJids } = collectIdentity({ msg, sender, chatId });
    return pnJids[0] || lidJids[0] || null;
}

/** True when `jid` is a safe place to deliver login data: a private chat id, never a group. */
export const isSafeCredentialTarget = (jid) => Boolean(jid) && isPrivateChat(String(jid)) && !isGroupJid(String(jid));

/**
 * @param {object} deps
 * @param {{ isDeveloper: Function, isOwner: Function, isProtectedTarget: Function }} deps.permissions
 */
export function createInstallPolicy({ permissions }) {
    if (!permissions) throw new Error("createInstallPolicy: permissions is required");

    /** @returns {{ role: string, isDeveloper: boolean, identity: object, actorKey: string, actorLabel: string }} */
    function resolveActor({ msg, sender, chatId }) {
        const identity = collectIdentity({ msg, sender, chatId });
        let isDev = false;
        try {
            const pn = identity.pnJids[0] || undefined;
            const lid = identity.lidJids[0] || undefined;
            isDev = Boolean(permissions.isDeveloper({ pn, lid }));
            // any other address of the same person counts too (PN + LID of one developer)
            if (!isDev) {
                isDev = identity.pnJids.some((p) => permissions.isDeveloper({ pn: p })) || identity.lidJids.some((l) => permissions.isDeveloper({ lid: l }));
            }
        } catch {
            isDev = false; // fail closed
        }
        const first = identity.phoneDigits ? `pn:${identity.phoneDigits}` : identity.lidJids[0] ? `lid:${digitsOfJid(identity.lidJids[0])}` : "unknown";
        return {
            role: isDev ? ROLE.DEVELOPER : ROLE.USER,
            isDeveloper: isDev,
            identity,
            actorKey: first,
            actorLabel: identity.pnJids[0] || identity.lidJids[0] || "unknown",
            devKey: isDev ? developerKey(identity) : null,
        };
    }

    function developerKey(identity) {
        const pn = identity.pnJids.find((p) => permissions.isDeveloper({ pn: p }));
        if (pn) return `pn:${digitsOfJid(pn)}`;
        const lid = identity.lidJids.find((l) => permissions.isDeveloper({ lid: l }));
        return lid ? `lid:${digitsOfJid(lid)}` : null;
    }

    async function phoneJidOfLid(sock, lid, chatId) {
        try {
            const mapped = cleanJid(await sock?.signalRepository?.lidMapping?.getPNForLID?.(lid));
            if (isPnJid(mapped)) return mapped;
        } catch {}
        if (!isGroupJid(chatId) || typeof sock?.groupMetadata !== "function") return null;
        try {
            const meta = await sock.groupMetadata(chatId);
            const me = (meta?.participants || []).find((p) => [p?.id, p?.lid].some((j) => cleanJid(j) === lid));
            return [me?.phoneNumber, me?.jid, me?.id].map(cleanJid).find(isPnJid) || null;
        } catch {
            return null;
        }
    }

    async function revealActor({ sock, msg, sender, chatId }) {
        const actor = resolveActor({ msg, sender, chatId });
        if (actor.identity.phoneDigits) return actor;
        for (const lid of actor.identity.lidJids) {
            const pn = await phoneJidOfLid(sock, lid, chatId);
            if (!pn) continue;
            const revealed = resolveActor({ msg, sender: { ...sender, pn, lid }, chatId });
            if (revealed.identity.phoneDigits) return revealed;
        }
        return actor;
    }

    /** Is any of the addresses a protected WhatsApp identity (developer or owner)? */
    function isProtectedJid(jid) {
        try {
            return Boolean(permissions.isProtectedTarget(jid));
        } catch {
            return true; // cannot tell -> treat as protected (fail closed)
        }
    }

    /**
     * Is this phone number a protected WhatsApp identity (developer / owner)?
     * Checks the PN form and, when the socket can map it, the LID form as well, because dynamic
     * owners are frequently stored by LID only.
     * @returns {Promise<{ protected: boolean, unknown?: boolean }>}
     */
    async function isProtectedNumber(sock, digits) {
        const pn = `${digits}${PN_SUFFIX}`;
        if (isProtectedJid(pn)) return { protected: true };
        let lid = null;
        let lookupFailed = false;
        try {
            const mapped = await sock?.signalRepository?.lidMapping?.getLIDForPN?.(pn);
            if (mapped) lid = cleanJid(mapped);
        } catch { /* try the other resolver */ }
        if (!lid && typeof sock?.onWhatsApp === "function") {
            try {
                const [info] = (await sock.onWhatsApp(pn)) || [];
                if (info?.lid) lid = cleanJid(info.lid);
            } catch {
                lookupFailed = true;
            }
        }
        if (lid && isProtectedJid(lid)) return { protected: true };
        return lookupFailed ? { protected: false, unknown: true } : { protected: false };
    }

    /** Does the verified identity of the sender prove they own `digits`? (WhatsApp-authenticated PN equals the target) */
    function ownsNumber(actor, digits) {
        return Boolean(digits) && actor.identity.phoneDigits === digits;
    }

    async function verifyOwnership(sock, actor, digits) {
        if (!digits) return false;
        if (actor.identity.phoneDigits) return ownsNumber(actor, digits);
        const pn = `${digits}${PN_SUFFIX}`;
        let lid = null;
        try {
            lid = cleanJid(await sock?.signalRepository?.lidMapping?.getLIDForPN?.(pn));
        } catch {}
        if (!lid && typeof sock?.onWhatsApp === "function") {
            try {
                const [info] = (await sock.onWhatsApp(pn)) || [];
                lid = cleanJid(info?.lid);
            } catch {}
        }
        return isLidJid(lid) && actor.identity.lidJids.includes(lid);
    }

    return { resolveActor, revealActor, isProtectedJid, isProtectedNumber, ownsNumber, verifyOwnership };
}

export default { createInstallPolicy, collectIdentity, privateJidOf, isSafeCredentialTarget, digitsOfJid, cleanJid, ROLE };
