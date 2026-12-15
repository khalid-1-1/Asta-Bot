/**
 * core/group/muteStore.js
 * -----------------------------------------------------------------------
 * Backing store for the "كتم" (mute) punishment command
 * (plugins/جروب/mute.js): { [groupJid]: [mutedJid, ...] }, persisted per
 * account under accounts/<id>/data/mutedUsers.json - same
 * getAccountDataDir()/readJsonSafe()/writeJsonAtomic() convention every
 * other per-account JSON store in this project already uses.
 *
 * This file only manages the list. The actual "delete every message a
 * muted person sends" enforcement lives in handlers/messages.js
 * (handleSingleMessage calls isMuted() near the very top, before the
 * command-prefix check - a mute has to catch every message, not just
 * ones starting with the bot's prefix).
 */

import path from "path";
import { getAccountDataDir } from "../account/paths.js";
import { readJsonSafe, writeJsonAtomic } from "../account/safeJson.js";

function storeFile() {
    const dir = getAccountDataDir(path.join(process.cwd(), "asta"));
    return path.join(dir, "mutedUsers.json");
}

function load() {
    return readJsonSafe(storeFile(), {}, { label: "mutedUsers.json" });
}

function save(data) {
    writeJsonAtomic(storeFile(), data);
}

export function getGroupMutes(groupJid) {
    const data = load();
    return Array.isArray(data[groupJid]) ? [...data[groupJid]] : [];
}

export function isMuted(groupJid, jid) {
    return getGroupMutes(groupJid).includes(jid);
}

export function setMuted(groupJid, jid, muted) {
    const data = load();
    const current = new Set(Array.isArray(data[groupJid]) ? data[groupJid] : []);
    if (muted) current.add(jid);
    else current.delete(jid);
    data[groupJid] = [...current];
    save(data);
}

export function clearGroupMutes(groupJid) {
    const data = load();
    data[groupJid] = [];
    save(data);
}

const digitsOfJid = (jid) => String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");

export function isMutedAny(groupJid, ids) {
    const wanted = new Set([...(ids || [])].map(digitsOfJid).filter((d) => d.length >= 5));
    if (!wanted.size) return false;
    return getGroupMutes(groupJid).some((j) => wanted.has(digitsOfJid(j)));
}

export function setMutedAll(groupJid, ids, muted) {
    const list = [...new Set([...(ids || [])].filter(Boolean))];
    if (muted) {
        for (const id of list) setMuted(groupJid, id, true);
        return;
    }
    const wanted = new Set(list.map(digitsOfJid).filter((d) => d.length >= 5));
    const data = load();
    const current = Array.isArray(data[groupJid]) ? data[groupJid] : [];
    data[groupJid] = current.filter((j) => !wanted.has(digitsOfJid(j)));
    save(data);
}
