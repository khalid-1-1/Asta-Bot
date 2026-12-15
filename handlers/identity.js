const MIN_DIGITS = 5;
const GROUP_TTL_MS = 60 * 1000;
const groupCache = new Map();

export const digitsOf = (id) => String(id || "").split("@")[0].split(":")[0].replace(/\D/g, "");

const serverOf = (id) => {
    const s = String(id || "");
    return s.includes("@") ? s.split("@")[1] : "";
};

const isLidId = (id) => serverOf(id) === "lid";

export function emptyIdentity() {
    return { digits: new Set(), pns: new Set(), lids: new Set() };
}

function addId(identity, raw) {
    const d = digitsOf(raw);
    if (d.length < MIN_DIGITS) return;
    identity.digits.add(d);
    if (isLidId(raw)) identity.lids.add(`${d}@lid`);
    else identity.pns.add(`${d}@s.whatsapp.net`);
}

export function identityOf(...ids) {
    const identity = emptyIdentity();
    for (const id of ids.flat()) if (id) addId(identity, id);
    return identity;
}

export function intersects(a, b) {
    for (const d of a.digits) if (b.digits.has(d)) return true;
    return false;
}

async function lidMappingLookup(sock, id) {
    const mapping = sock?.signalRepository?.lidMapping;
    if (!mapping) return null;
    try {
        if (isLidId(id)) {
            const fn = mapping.getPNForLID || mapping.getPN;
            if (typeof fn === "function") return await fn.call(mapping, id);
        } else {
            const fn = mapping.getLIDForPN || mapping.getLID;
            if (typeof fn === "function") return await fn.call(mapping, id);
        }
    } catch {}
    return null;
}

async function groupParticipants(sock, chatId) {
    if (!chatId || !String(chatId).endsWith("@g.us") || typeof sock?.groupMetadata !== "function") return [];
    const hit = groupCache.get(chatId);
    if (hit && Date.now() - hit.at < GROUP_TTL_MS) return hit.list;
    try {
        const meta = await sock.groupMetadata(chatId);
        const list = Array.isArray(meta?.participants) ? meta.participants : [];
        groupCache.set(chatId, { at: Date.now(), list });
        return list;
    } catch {
        return hit?.list || [];
    }
}

export function clearIdentityCache() {
    groupCache.clear();
}

export async function expandIdentity(sock, rawIds, { chatId = null, useGroup = true } = {}) {
    const identity = identityOf(rawIds);
    const seeds = [...identity.pns, ...identity.lids];
    for (const id of seeds) {
        const mapped = await lidMappingLookup(sock, id);
        if (mapped) addId(identity, mapped);
    }
    if (useGroup && chatId && String(chatId).endsWith("@g.us")) {
        const participants = await groupParticipants(sock, chatId);
        for (const p of participants) {
            const own = identityOf(p?.id, p?.lid, p?.phoneNumber, p?.jid);
            if (intersects(own, identity)) {
                for (const d of own.pns) addId(identity, d);
                for (const d of own.lids) addId(identity, d);
            }
        }
    }
    return identity;
}

export async function isBotGroupAdmin(sock, chatId) {
    if (!chatId || !String(chatId).endsWith("@g.us") || typeof sock?.groupMetadata !== "function") return false;
    try {
        const meta = await sock.groupMetadata(chatId);
        const me = botIdentity(sock);
        for (const p of Array.isArray(meta?.participants) ? meta.participants : []) {
            if (!p?.admin) continue;
            if (intersects(identityOf(p.id, p.lid, p.phoneNumber, p.jid), me)) return true;
        }
    } catch {}
    return false;
}

export function botIdentity(sock) {
    return identityOf(sock?.user?.id, sock?.user?.lid, sock?.user?.jid);
}

export default { isBotGroupAdmin, digitsOf, identityOf, expandIdentity, intersects, botIdentity, emptyIdentity, clearIdentityCache };
