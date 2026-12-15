import fs from "fs";
import path from "path";
import { atomicWriteJsonSync, readJsonSafeSync } from "../atomicIO.js";
import { withFileLockSync } from "../fileLock.js";
import { getAccountDataDir, getAccountConfigPath } from "../account/paths.js";
import { getLiveSettings, writeSettings, invalidateSettingsCache } from "../account/accountSettings.js";

export const MODES = Object.freeze(["public", "elite", "owner", "dev"]);
export const SCOPE = Object.freeze({ HERE: "here", ALL: "all", GROUPS: "groups", PRIVATE: "private" });
export const REASON = Object.freeze({
    ACCOUNT_OFF: "ACCOUNT_OFF",
    GROUPS_OFF: "GROUPS_OFF",
    PRIVATE_OFF: "PRIVATE_OFF",
    GROUP_OFF: "GROUP_OFF",
    PRIVATE_CHAT_OFF: "PRIVATE_CHAT_OFF",
    GROUP_DEFAULT_OFF: "GROUP_DEFAULT_OFF",
});

const isGroupJid = (jid) => typeof jid === "string" && jid.endsWith("@g.us");
const isPrivateJid = (jid) => typeof jid === "string" && (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid"));
const MAX_PRIVATE_CHATS = 5000;
const flag = (v) => (v === "on" || v === "off" ? v : null);

function emptyState() {
    return { version: 1, groupsAll: null, privateAll: null, groupModes: {}, privateChats: {} };
}

function sanitizeState(raw) {
    const s = emptyState();
    if (!raw || typeof raw !== "object") return s;
    s.groupsAll = flag(raw.groupsAll);
    s.privateAll = flag(raw.privateAll);
    if (raw.groupModes && typeof raw.groupModes === "object" && !Array.isArray(raw.groupModes)) {
        for (const [jid, mode] of Object.entries(raw.groupModes)) {
            if (isGroupJid(jid) && MODES.includes(mode)) s.groupModes[jid] = mode;
        }
    }
    s.privateChats = {};
    if (raw.privateChats && typeof raw.privateChats === "object" && !Array.isArray(raw.privateChats)) {
        for (const [jid, v] of Object.entries(raw.privateChats)) {
            if (isPrivateJid(jid) && v === "off" && Object.keys(s.privateChats).length < MAX_PRIVATE_CHATS) s.privateChats[jid] = "off";
        }
    }
    return s;
}

function sanitizeGroupStates(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [jid, v] of Object.entries(raw)) if (typeof v === "boolean") out[jid] = v;
    return out;
}

function defaultAccountAdapter() {
    return {
        read() {
            const s = getLiveSettings();
            return { bot: s.bot === "off" ? "off" : "on", mode: MODES.includes(s.mode) ? s.mode : "public" };
        },
        write(patch) {
            const configPath = getAccountConfigPath(null);
            if (!configPath) throw new Error("no account context");
            writeSettings(configPath, patch);
            invalidateSettingsCache();
        },
    };
}

export function createControlEngine({ dataDir, account } = {}) {
    const dir = dataDir || getAccountDataDir(path.join(process.cwd(), "asta", "data"));
    const statePath = path.join(dir, "controlState.json");
    const groupStatesPath = path.join(dir, "groupStates.json");
    const acct = account || defaultAccountAdapter();

    let cache = null;

    function stamp(file) {
        try {
            const st = fs.statSync(file);
            return `${st.mtimeMs}:${st.size}:${st.ino}`;
        } catch {
            return "missing";
        }
    }

    function load() {
        const key = `${stamp(statePath)}|${stamp(groupStatesPath)}`;
        if (cache && cache.key === key) return cache;
        cache = {
            key,
            state: sanitizeState(readJsonSafeSync(statePath, null)),
            groups: sanitizeGroupStates(readJsonSafeSync(groupStatesPath, {})),
        };
        return cache;
    }

    function mutate(fn) {
        return withFileLockSync(statePath, () => {
            cache = null;
            const { state, groups } = load();
            const next = { state: structuredClone(state), groups: { ...groups } };
            const result = fn(next);
            atomicWriteJsonSync(statePath, next.state);
            atomicWriteJsonSync(groupStatesPath, next.groups);
            cache = null;
            return result;
        });
    }

    function accountMode() {
        return acct.read().mode;
    }

    function effectiveMode(chatId) {
        const { state } = load();
        if (isGroupJid(chatId) && state.groupModes[chatId]) {
            return { mode: state.groupModes[chatId], source: "group" };
        }
        return { mode: accountMode(), source: "account" };
    }

    function evaluate({ chatId, isGroup = isGroupJid(chatId) } = {}) {
        const { state, groups } = load();
        const { mode, source } = effectiveMode(isGroup ? chatId : null);
        const out = (active, reason) => ({ active, reason, mode, modeSource: source, hardStop: !active && reason !== REASON.GROUP_DEFAULT_OFF });
        if (acct.read().bot === "off") return out(false, REASON.ACCOUNT_OFF);
        if (isGroup) {
            if (state.groupsAll === "off") return out(false, REASON.GROUPS_OFF);
            if (groups[chatId] === false) return out(false, REASON.GROUP_OFF);
            if (groups[chatId] === true) return out(true, null);
            if (state.groupsAll === "on") return out(true, null);
            return out(false, REASON.GROUP_DEFAULT_OFF);
        }
        if (state.privateAll === "off") return out(false, REASON.PRIVATE_OFF);
        if (state.privateChats[chatId] === "off") return out(false, REASON.PRIVATE_CHAT_OFF);
        return out(true, null);
    }

    function globalBlock(chatId) {
        const { state } = load();
        if (acct.read().bot === "off") return REASON.ACCOUNT_OFF;
        if (isGroupJid(chatId) && state.groupsAll === "off") return REASON.GROUPS_OFF;
        if (!isGroupJid(chatId) && state.privateAll === "off") return REASON.PRIVATE_OFF;
        return null;
    }

    function setPower({ scope, value, chatId } = {}) {
        if (value !== "on" && value !== "off") return { ok: false, error: "invalid_value" };
        if (scope === SCOPE.HERE) {
            const group = isGroupJid(chatId);
            if (!group && !isPrivateJid(chatId)) return { ok: false, error: "unsupported_chat" };
            if (value === "on") {
                const blocked = globalBlock(chatId);
                if (blocked) return { ok: false, error: "blocked_by_global", reason: blocked };
            }
            mutate((n) => {
                if (group) {
                    n.groups[chatId] = value === "on";
                } else if (value === "off") {
                    if (Object.keys(n.state.privateChats).length < MAX_PRIVATE_CHATS) n.state.privateChats[chatId] = "off";
                } else {
                    delete n.state.privateChats[chatId];
                }
            });
            return { ok: true, scope, value, chatKind: group ? "group" : "private" };
        }
        if (scope === SCOPE.ALL) {
            if (value === "off") {
                acct.write({ bot: "off" });
            } else {
                acct.write({ bot: "on" });
                mutate((n) => {
                    n.state.groupsAll = "on";
                    n.state.privateAll = "on";
                    n.state.privateChats = {};
                    for (const jid of Object.keys(n.groups)) if (n.groups[jid] === false) delete n.groups[jid];
                });
            }
            return { ok: true, scope, value };
        }
        if (scope === SCOPE.GROUPS) {
            mutate((n) => {
                n.state.groupsAll = value;
                if (value === "on") for (const jid of Object.keys(n.groups)) if (n.groups[jid] === false) delete n.groups[jid];
            });
            return { ok: true, scope, value, accountOff: acct.read().bot === "off" };
        }
        if (scope === SCOPE.PRIVATE) {
            mutate((n) => {
                n.state.privateAll = value;
                if (value === "on") n.state.privateChats = {};
            });
            return { ok: true, scope, value, accountOff: acct.read().bot === "off" };
        }
        return { ok: false, error: "invalid_scope" };
    }

    function setMode({ scope, mode, chatId } = {}) {
        if (!MODES.includes(mode)) return { ok: false, error: "invalid_mode" };
        if (scope === SCOPE.HERE) {
            if (!isGroupJid(chatId)) return { ok: false, error: "group_only" };
            mutate((n) => { n.state.groupModes[chatId] = mode; });
            return { ok: true, scope, mode };
        }
        if (scope === SCOPE.ALL) {
            acct.write({ mode });
            return { ok: true, scope, mode };
        }
        return { ok: false, error: "invalid_scope" };
    }

    function clearGroupMode(chatId) {
        if (!isGroupJid(chatId)) return { ok: false, error: "group_only" };
        mutate((n) => { delete n.state.groupModes[chatId]; });
        return { ok: true };
    }

    function describe(chatId) {
        const { state } = load();
        const isGroup = isGroupJid(chatId);
        const ev = evaluate({ chatId, isGroup });
        return {
            active: ev.active,
            reason: ev.reason,
            mode: ev.mode,
            modeSource: ev.modeSource,
            accountMode: accountMode(),
            accountOn: acct.read().bot === "on",
            groupsAll: state.groupsAll,
            privateAll: state.privateAll,
            customGroupModes: Object.keys(state.groupModes).length,
            stoppedPrivateChats: Object.keys(state.privateChats).length,
        };
    }

    return { evaluate, setPower, setMode, clearGroupMode, describe, effectiveMode, paths: { statePath, groupStatesPath } };
}

let shared = null;
export function getControlEngine() {
    if (!shared) shared = createControlEngine();
    return shared;
}

export function resetSharedControlEngine() {
    shared = null;
}

export default { createControlEngine, getControlEngine, MODES, SCOPE, REASON };
