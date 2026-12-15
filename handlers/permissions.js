import developer from "./developer.js";
import elitePro from "./elite-pro.js";
import ownerPro from "./owner-pro.js";
import { getBotOwnerStore } from "./bot-owner.js";
import { expandIdentity, identityOf, intersects, botIdentity } from "./identity.js";
import { getAccountId } from "../core/account/paths.js";

export const LEVELS = Object.freeze({
    USER: 0,
    ELITE: 1,
    OWNER: 2,
    BOT_OWNER: 3,
    DEVELOPER: 4,
});

export const LEVEL_LABELS_AR = Object.freeze({
    [LEVELS.USER]: "مستخدم عادي",
    [LEVELS.ELITE]: "نخبة",
    [LEVELS.OWNER]: "أونر",
    [LEVELS.BOT_OWNER]: "مالك البوت",
    [LEVELS.DEVELOPER]: "مطور",
});

const LEVEL_ALIASES = Object.freeze({
    user: LEVELS.USER,
    elite: LEVELS.ELITE,
    owner: LEVELS.OWNER,
    botowner: LEVELS.BOT_OWNER,
    developer: LEVELS.DEVELOPER,
});

const DEFAULT_ACCOUNT = "default";

export function normalize(id) {
    return developer.normalize(id);
}

export function isDeveloper({ pn, lid } = {}) {
    return developer.isDeveloper({ pn, lid });
}


export function isHardcodedOwner({ pn, lid } = {}) {
    return isDeveloper({ pn, lid });
}


export function isOwner({ pn, lid } = {}) {
    if (isDeveloper({ pn, lid }) || ownerPro.isOwner({ pn, lid })) return true;
    return getBotOwnerStore().matches(identityOf(pn, lid).digits);
}


export function getOwners() {
    return ownerPro.getOwners();
}


export async function addOwner({ sock, ids } = {}) {
    return ownerPro.addOwner({ sock, ids });
}


export async function rmOwner({ sock, ids } = {}) {
    return ownerPro.rmOwner({ sock, ids });
}


export async function ownerReset() {
    return ownerPro.ownerReset();
}


export async function isElite({ sock, id } = {}) {
    if (!id) return false;
    try {
        
        if (sock && typeof sock.isElite === "function") {
            return await sock.isElite({ sock, id });
        }
        return await elitePro.isElite({ sock, id });
    } catch (e) {
        return false;
    }
}


export function hasFullAccess({ isHardcodedOwner: hardcodedOwnerFlag = false, isOwner: ownerFlag = false } = {}) {
    return Boolean(hardcodedOwnerFlag || ownerFlag);
}


export function isHardcodedBypassJid(jid) {
    return developer.getDeveloperNumbers().includes(normalize(jid));
}


export function resolveSenderRole({ fromMe, isOwner: ownerFlag, isBotOwner: botOwnerFlag, isHardcodedOwner: hardcodedOwnerFlag } = {}) {
    if (fromMe) return "BOT";
    if (hardcodedOwnerFlag) return "DEVELOPER";
    if (botOwnerFlag) return "BOT_OWNER";
    if (ownerFlag) return "OWNER";
    return "USER";
}


export function resolveSenderLevel({ isHardcodedOwner: hardcodedOwnerFlag, isBotOwner: botOwnerFlag, isOwner: ownerFlag, isElite: eliteFlag } = {}) {
    if (hardcodedOwnerFlag) return LEVELS.DEVELOPER;
    if (botOwnerFlag) return LEVELS.BOT_OWNER;
    if (ownerFlag) return LEVELS.OWNER;
    if (eliteFlag) return LEVELS.ELITE;
    return LEVELS.USER;
}

function levelFromName(name) {
    if (!name) return null;
    const key = String(name).trim().toLowerCase().replace(/[-_\s]/g, "");
    return Object.prototype.hasOwnProperty.call(LEVEL_ALIASES, key) ? LEVEL_ALIASES[key] : null;
}

export function requiredLevelOf(handler) {
    if (!handler) return LEVELS.USER;
    let level = LEVELS.USER;
    if (handler.dev === "on") level = Math.max(level, LEVELS.DEVELOPER);
    const named = levelFromName(handler.requiredLevel);
    if (named !== null) level = Math.max(level, named);
    if (handler.lock === "on") level = Math.max(level, LEVELS.OWNER);
    if (handler.elite === "on") level = Math.max(level, LEVELS.ELITE);
    return level;
}

export function toLegacyLevel(level) {
    if (level >= LEVELS.DEVELOPER) return 3;
    if (level >= LEVELS.OWNER) return 2;
    return level;
}

export function levelLabel(level) {
    return LEVEL_LABELS_AR[level] || LEVEL_LABELS_AR[LEVELS.USER];
}

export function isProtectedTarget(rawId) {
    if (!rawId) return false;
    const id = String(rawId);
    const ctx = id.endsWith("@lid") ? { lid: id } : { pn: id };
    return isDeveloper(ctx) || isOwner(ctx);
}


export function splitProtectedTargets(ids = []) {
    const list = ids || [];
    const protectedIds = list.filter((id) => isProtectedTarget(id));
    const allowedIds = list.filter((id) => !isProtectedTarget(id));
    return { allowed: allowedIds, protected: protectedIds };
}


export async function splitProtectedTargetsAsync({ sock, ids = [], chatId } = {}) {
    const allowed = [], protectedIds = [];
    for (const id of ids || []) {
        const { level } = await levelOfIdentity({ sock, ids: [id], chatId });
        (level >= LEVELS.OWNER ? protectedIds : allowed).push(id);
    }
    return { allowed, protected: protectedIds };
}

export function filterProtectedTargets(ids = []) {
    return splitProtectedTargets(ids).allowed;
}


export function getProtectedTargets(ids = []) {
    return splitProtectedTargets(ids).protected;
}


/**
 * Rank rules shared by every punishment command (كتم / طرد / خفض / حذف ...):
 *   - the sender's rank must be STRICTLY higher than the target's rank,
 *     developers included (a developer cannot punish another developer);
 *   - nobody can punish themselves or the bot's own account;
 *   - identities are compared across phone-number and LID forms.
 * Lifting a punishment (فك الكتم) only requires rank >= the target's rank.
 */
export function isDesignatedBotOwner(identity, { fromMe = false } = {}) {
    if (fromMe) return true;
    const store = getBotOwnerStore();
    const record = store.get();
    if (record) return store.matches(identity.digits);
    if (getAccountId(DEFAULT_ACCOUNT) === DEFAULT_ACCOUNT && developer.isDeveloperDigits(identity.digits)) return true;
    return false;
}

export async function levelOfIdentity({ sock, ids = [], chatId = null, fromMe = false } = {}) {
    const identity = await expandIdentity(sock, ids, { chatId });
    if (developer.isDeveloperDigits(identity.digits)) return { level: LEVELS.DEVELOPER, identity };
    if (isDesignatedBotOwner(identity, { fromMe })) return { level: LEVELS.BOT_OWNER, identity };
    if (fromMe) return { level: LEVELS.OWNER, identity };
    for (const id of [...identity.pns, ...identity.lids]) {
        const ctx = id.endsWith("@lid") ? { lid: id } : { pn: id };
        if (ownerPro.isOwner(ctx)) return { level: LEVELS.OWNER, identity };
    }
    for (const id of [...identity.pns, ...identity.lids]) {
        if (await isElite({ sock, id })) return { level: LEVELS.ELITE, identity };
    }
    return { level: LEVELS.USER, identity };
}

export async function getTargetLevel({ sock, id, chatId } = {}) {
    if (!id) return LEVELS.USER;
    return (await levelOfIdentity({ sock, ids: [id], chatId })).level;
}

export function senderIdsOf(sock, msg) {
    const key = msg?.key || {};
    if (key.fromMe) return [sock?.user?.id, sock?.user?.lid];
    return [msg?.sender?.pn, msg?.sender?.lid, key.participant, key.participantAlt, key.remoteJidAlt, String(key.remoteJid || "").endsWith("@g.us") ? null : key.remoteJid].filter(Boolean);
}

export async function getSenderLevel({ sock, msg } = {}) {
    if (!msg) return LEVELS.USER;
    if (Number.isInteger(msg.senderLevel)) return msg.senderLevel;
    const computed = await computeSenderLevel({ sock, msg });
    let flagged = LEVELS.USER;
    if (msg.isHardcodedOwner) flagged = LEVELS.DEVELOPER;
    else if (msg.isBotOwner) flagged = LEVELS.BOT_OWNER;
    else if (msg.isOwner) flagged = LEVELS.OWNER;
    return Math.max(computed, flagged);
}

async function computeSenderLevel({ sock, msg }) {
    const chatId = msg.key?.remoteJid;
    const fromMe = Boolean(msg.key?.fromMe);
    const ids = senderIdsOf(sock, msg);
    if (fromMe) {
        const own = await levelOfIdentity({ sock, ids, chatId, fromMe: true });
        return Math.max(own.level, LEVELS.OWNER);
    }
    return (await levelOfIdentity({ sock, ids, chatId })).level;
}

function isBotAccount(sock, identity) {
    return intersects(botIdentity(sock), identity);
}

export async function canPunish({ sock, msg, targetId, senderLevel, chatId } = {}) {
    if (!targetId) return { allowed: false, reason: "no_target" };
    const room = chatId || msg?.key?.remoteJid;
    const target = await levelOfIdentity({ sock, ids: [targetId], chatId: room });
    if (isBotAccount(sock, target.identity)) return { allowed: false, reason: "target_is_bot" };

    const senderIdentity = await expandIdentity(sock, senderIdsOf(sock, msg), { chatId: room });
    if (intersects(senderIdentity, target.identity)) return { allowed: false, reason: "target_is_self" };

    const from = senderLevel ?? (await getSenderLevel({ sock, msg }));
    return from > target.level
        ? { allowed: true, reason: "higher_rank", senderLevel: from, targetLevel: target.level }
        : { allowed: false, reason: "target_rank_not_lower", senderLevel: from, targetLevel: target.level };
}

export async function canLiftPunishment({ sock, msg, targetId, senderLevel, chatId } = {}) {
    if (!targetId) return { allowed: false, reason: "no_target" };
    const room = chatId || msg?.key?.remoteJid;
    const target = await levelOfIdentity({ sock, ids: [targetId], chatId: room });
    const from = senderLevel ?? (await getSenderLevel({ sock, msg }));
    if (from < LEVELS.ELITE) return { allowed: false, reason: "sender_rank_too_low", senderLevel: from, targetLevel: target.level };
    return from >= target.level
        ? { allowed: true, reason: "rank_sufficient", senderLevel: from, targetLevel: target.level }
        : { allowed: false, reason: "target_rank_higher", senderLevel: from, targetLevel: target.level };
}

export async function splitPunishTargets({ sock, msg, ids = [] } = {}) {
    const senderLevel = await getSenderLevel({ sock, msg });
    const allowed = [], denied = [];
    for (const id of ids || []) {
        const verdict = await canPunish({ sock, msg, targetId: id, senderLevel });
        (verdict.allowed ? allowed : denied).push(id);
    }
    return { allowed, denied };
}

export async function splitLiftTargets({ sock, msg, ids = [] } = {}) {
    const senderLevel = await getSenderLevel({ sock, msg });
    const allowed = [], denied = [];
    for (const id of ids || []) {
        const verdict = await canLiftPunishment({ sock, msg, targetId: id, senderLevel });
        (verdict.allowed ? allowed : denied).push(id);
    }
    return { allowed, denied };
}

export async function canManageOwnership({ sock, msg, action } = {}) {
    const room = msg?.key?.remoteJid;
    const fromMe = Boolean(msg?.key?.fromMe);
    const actor = await expandIdentity(sock, senderIdsOf(sock, msg), { chatId: room });
    const store = getBotOwnerStore();
    const record = store.get();
    if (action === "add") {
        if (record) return { allowed: false, reason: "owner_exists", actor };
        if (fromMe) return { allowed: true, reason: "account_holder", actor };
        if (developer.isDeveloperDigits(actor.digits)) return { allowed: true, reason: "developer", actor };
        return { allowed: false, reason: "not_authorized", actor };
    }
    if (action === "remove") {
        if (!record) return { allowed: false, reason: "no_owner", actor };
        if (store.matches(actor.digits)) return { allowed: true, reason: "current_owner", actor };
        if (fromMe) return { allowed: true, reason: "account_holder", actor };
        if (developer.isDeveloperDigits(actor.digits)) return { allowed: true, reason: "developer", actor };
        return { allowed: false, reason: "not_authorized", actor };
    }
    return { allowed: false, reason: "unknown_action", actor };
}

export async function canManageOwners({ sock, msg } = {}) {
    const actor = await expandIdentity(sock, senderIdsOf(sock, msg), { chatId: msg?.key?.remoteJid });
    const allowed = isDesignatedBotOwner(actor, { fromMe: Boolean(msg?.key?.fromMe) }) || developer.isDeveloperDigits(actor.digits);
    return { allowed, reason: allowed ? "bot_owner_or_developer" : "not_bot_owner" };
}

export function canExecute(handler, ctx = {}) {
    const {
        isOwner: ownerFlag = false,
        isHardcodedOwner: hardcodedOwnerFlag = false,
        isBotOwner: botOwnerFlag = false,
        isElite: eliteFlag = false,
        isBypass = false,
        senderLevel = null,
    } = ctx;

    const level = senderLevel ?? resolveSenderLevel({ isHardcodedOwner: hardcodedOwnerFlag, isBotOwner: botOwnerFlag, isOwner: ownerFlag, isElite: eliteFlag });

    if (handler?.dev === "on") {
        return level >= LEVELS.DEVELOPER
            ? { allowed: true, reason: "dev_only_developer" }
            : { allowed: false, reason: "dev_only_required" };
    }

    if (isBypass) return { allowed: true, reason: "hardcoded_bypass" };

    const required = requiredLevelOf(handler);
    if (required === LEVELS.USER) return { allowed: true, reason: "no_restriction" };
    return level >= required
        ? { allowed: true, reason: "required_level_met" }
        : { allowed: false, reason: required === LEVELS.ELITE ? "elite_required" : "required_level_not_met" };
}

export async function denyExecution({ sock, chatId, msg, reason, notify = false } = {}) {
    if (notify && sock && chatId) {
        try {
            await sock.sendMessage(chatId, { text: "🚫 غير مصرح لك بتنفيذ هذا الأمر." }, { quoted: msg });
        } catch (e) {
            
        }
    }
    return { allowed: false, reason };
}

const permissions = {
    LEVELS,
    LEVEL_LABELS_AR,
    requiredLevelOf,
    toLegacyLevel,
    levelLabel,
    levelOfIdentity,
    isDesignatedBotOwner,
    senderIdsOf,
    canLiftPunishment,
    splitLiftTargets,
    canManageOwnership,
    canManageOwners,
    normalize,
    isDeveloper,
    isHardcodedOwner,
    isOwner,
    getOwners,
    addOwner,
    rmOwner,
    ownerReset,
    isElite,
    hasFullAccess,
    isHardcodedBypassJid,
    resolveSenderRole,
    resolveSenderLevel,
    isProtectedTarget,
    splitProtectedTargets,
    splitProtectedTargetsAsync,
    filterProtectedTargets,
    getProtectedTargets,
    getTargetLevel,
    getSenderLevel,
    canPunish,
    splitPunishTargets,
    canExecute,
    denyExecution,
};

export default permissions;
