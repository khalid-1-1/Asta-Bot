import { getPlugins, loadPlugins, getPluginIssues, isCommandDisabled, recordCommandRuntimeError } from "./plugins.js";
import * as telemetry from "./telemetry.js"; // Stage 7: additive stats/log hooks only
import { getLiveSettings } from "../core/account/accountSettings.js";
import { getControlEngine } from "../core/control/controlEngine.js";
import { playOK } from "../utils/sound.js";

const playError = () => {}; 

import elitePro from "./elite-pro.js";
import developer from "./developer.js";
import { ToSupervisor, sendToSupervisor } from "../core/account/ipc.js";
import { getMainBotPriority, YIELD_NOTICE_TEXT } from "../core/group/mainBotPriority.js";
import permissions from "./permissions.js";
import waUtils from "./waUtils.js";
import fs from "fs";
import axios from "axios";
import { pipeline } from "stream/promises";
import path from "path";
import chalk from "chalk";
import { DisconnectReason } from '@whiskeysockets/baileys';
import { fileURLToPath } from 'url';
import { getAccountDataDir, getAccountId } from '../core/account/paths.js';
import { getGroupMutes } from './../core/group/muteStore.js';
import { checkRestriction } from './../core/restrictions.js';
import { checkBan } from './../core/bans.js'; // "حظر": per-group deny-list (inverse of the "حصر" allow-list); separate storage
import { getProtection } from "../core/security/index.js"; // protection system (links / contacts / spam / admin guard) - OFF until the owner enables it
import { createPassiveDispatcher, createTextDispatcher } from "./passiveHooks.js"; // plugins with `onMessage` also receive non-command audio (e.g. the voice notes that follow ".دمج_صوت")
import { getButtonsEngine, isButtonsEnabled } from "../core/buttons/index.js";
import { extractPress } from "../core/buttons/transport.js";
import { idsFromMessage } from "../core/buttons/ButtonsEngine.js";
import { isFajrPress, handleFajrPress, isFajrManagedChat, handleFajrGroupChat } from "../core/fajr/index.js";
import { isZarfHandler, runWithoutPrefixResolution, installPrefixResolver } from '../core/prefix.js';
import { runWithChannelBrand, runWithoutChannelBrand, installChannelBrand } from '../core/channelBrand.js';

let plugins = null;
const messageBuffer = [];
let sockGlobal;
let systemLoggerSock = null;
// Persistent across message batches (and reconnects) - tracks chats that currently
// have a pending password-lock prompt, so re-entrant commands are ignored while waiting.
const activeListeners = new Map();

// Stage 3, item #9 (Cooldown): purely optional, per-plugin. A plugin only
// gets rate-limited if it explicitly sets `cooldown` (ms) on its AstaPlugin
// export - see handlers/plugins.js for validation of that field. This is
// NOT applied to every command automatically, and it is intentionally a
// simple in-memory map (resets on restart) - a real Rate Limiting system
// is explicitly out of scope for this stage.
const cooldownState = new Map();

function cooldownKey(command, sender) {
    return `${command}::${sender?.pn || sender?.lid || "unknown"}`;
}

function checkCooldown(handler, command, sender) {
    const cooldownMs = Number(handler?.cooldown);
    if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return { onCooldown: false };

    const key = cooldownKey(command, sender);
    const last = cooldownState.get(key);
    const now = Date.now();

    if (last && (now - last) < cooldownMs) {
        return { onCooldown: true, remainingMs: cooldownMs - (now - last) };
    }
    return { onCooldown: false };
}

function markCooldown(handler, command, sender) {
    const cooldownMs = Number(handler?.cooldown);
    if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return;
    cooldownState.set(cooldownKey(command, sender), Date.now());
}

// Stage 5, item #12 (Maps Cleanup): cooldownState only ever grew - a
// timestamp was written on every cooldown-gated command but nothing ever
// removed it, so a long-running bot would accumulate one entry per
// (command, user) pair forever. This is a conservative sweep (not tied to
// any single plugin's cooldown value, since that isn't stored): anything
// idle for over an hour is almost certainly a stale, long-expired entry -
// real cooldowns in this codebase are seconds-to-minutes - so pruning at
// that age cannot affect an active cooldown.
const COOLDOWN_PRUNE_AGE_MS = 60 * 60 * 1000;
setInterval(() => {
    const now = Date.now();
    for (const [key, ts] of cooldownState) {
        if (now - ts > COOLDOWN_PRUNE_AGE_MS) cooldownState.delete(key);
    }
}, 10 * 60 * 1000);


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);




// Stage 2: account-scoped once AccountContext has run; same fallback
// (process.cwd()/asta/data) otherwise.
const dataDir = getAccountDataDir(path.join(process.cwd(), "asta", "data"));
const historyPath = path.join(dataDir, "History.txt");


const groupStatesPath = path.join(dataDir, "groupStates.json");

// Stage 2, item #9: plugins keep working exactly as before if they only
// destructure { sock, msg, args, BIDS, sender } - this is purely additive.
// A plugin that wants to know which account it's running under (Stage 3+
// groundwork) can now also destructure `account` without any other file
// needing to change.
const currentAccountDescriptor = Object.freeze({
    id: getAccountId(),
    paths: Object.freeze({ data: dataDir }),
});


function getGroupStates() {
    try {
        if (!fs.existsSync(groupStatesPath)) {
            fs.writeFileSync(groupStatesPath, JSON.stringify({}));
        }
        return JSON.parse(fs.readFileSync(groupStatesPath, "utf8"));
    } catch (e) {
        return {};
    }
}


function saveGroupState(chatId, isActive) {
    const states = getGroupStates();
    states[chatId] = isActive;
    fs.writeFileSync(groupStatesPath, JSON.stringify(states, null, 2));
}


if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}


export function logToHistory(logData) {
    try {
        const timestamp = new Date().toLocaleString('en-US', { hour12: false });

        const entry = `\n[${timestamp}]\n${logData}\n`;
        fs.appendFileSync(historyPath, entry, "utf8");
    } catch (e) {

    }
}


const normalizeJid = (jid) => jid ? jid.split('@')[0].split(':')[0] : '';

// Passive hooks (handlers/passiveHooks.js). handleSingleMessage() returns early for anything without the
// command prefix, so a plugin that needs the plain voice notes sent AFTER its command (.دمج_صوت) never saw
// them. A plugin may now declare `onMessage` in its AstaPlugin and receive non-command audio messages.
// Observational only (never changes how a message is handled) and gated like commands: bot ON, group ON,
// plugin enabled. The sender is derived exactly like the command path below.
function buildSenderContext(sock, msg, chatId, isGroup) {
    if (!sock?.user?.id) return null;
    const BIDS = {
        pn: sock.user.id.split(":")[0] + "@s.whatsapp.net",
        lid: sock.user.lid?.split(":")[0] + "@lid",
    };
    const sender = {
        name: msg.pushName || "Unknown",
        pn: msg.key.participantAlt ||
            (msg.key.remoteJidAlt?.endsWith("s.whatsapp.net") && msg.key.fromMe ? BIDS.pn : msg.key.remoteJidAlt) ||
            (msg.key.fromMe ? BIDS.pn : (isGroup ? msg.key.participant : chatId)),
        lid: msg.key.participant ||
             (msg.key.remoteJid?.endsWith("lid") && msg.key.fromMe ? BIDS.lid : msg.key.remoteJid) ||
             null,
    };
    if (sender.pn) sender.pn = normalizeJid(sender.pn) + "@s.whatsapp.net";
    return { BIDS, sender };
}

const dispatchPassiveHooks = createPassiveDispatcher({
    getPlugins,
    isCommandDisabled,
    isGroupActive: (chatId) => getControlEngine().evaluate({ chatId, isGroup: true }).active,
    buildContext: buildSenderContext,
    account: currentAccountDescriptor,
});

const dispatchTextHooks = createTextDispatcher({
    getPlugins,
    isCommandDisabled,
    isGroupActive: (chatId) => getControlEngine().evaluate({ chatId, isGroup: true }).active,
    buildContext: buildSenderContext,
    account: currentAccountDescriptor,
});



function normalizeAccessMode(raw) {
    if (raw === "on") return "elite";     
    if (raw === "off") return "public";
    if (["public", "elite", "owner", "dev"].includes(raw)) return raw;
    return "public";
}

/**
 * Stage 9 (multi-user SaaS): the prefix, the bot on/off state and the access
 * mode are read from THIS ACCOUNT's own accounts/<id>/config.json (the
 * "settings" block) - never from the shared asta/config.js source file that
 * every account used to read. getLiveSettings() is a cached, mtime-checked
 * read, so a change made from the Dashboard applies to the very next message
 * with no restart, and only for this account.
 */
function getLiveSystemConfig() {
    const s = getLiveSettings();
    return {
        prefix: s.prefix,
        botState: s.bot,
        modeState: s.mode,
        accessMode: normalizeAccessMode(s.mode)
    };
}


function isAllowedByAccessMode(accessMode, { isOwner, isHardcodedOwner, senderIsElite, senderHasFullAccess }) {
    switch (accessMode) {
        case "dev":    
            return isHardcodedOwner;
        case "owner":  
            return isOwner || senderHasFullAccess;
        case "elite":  
            return isOwner || senderHasFullAccess || senderIsElite;
        case "public": 
        default:
            return true;
    }
}

async function safeSendMessage(sock, jid, msg, options = {}) {
    try {
        return await sock.sendMessage(jid, msg, options);
    } catch (err) {
        if (err?.data === 429) {
            await new Promise(r => setTimeout(r, 2000));
            return await sock.sendMessage(jid, msg, options);
        }
        throw err;
    }
}


function attachSystemLogger(sock) {
    if (systemLoggerSock === sock) return;

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            let logMsg = "";

            if (statusCode === 408) {
                logMsg = "⚠ [SYSTEM CRITICAL]: Internet Connection Lost (408).";
            } else if (statusCode === 440) {
                logMsg = "👮‍♂️ [SECURITY ALERT]: Session Conflict (440).";
            } else if (statusCode === DisconnectReason.loggedOut) {
                logMsg = "⛔ [SYSTEM]: Device Logged Out.";
            } else if (statusCode === DisconnectReason.forbidden) {
                logMsg = "🚫 [SYSTEM]: Account BANNED.";
            } else {
                logMsg = `ℹ [SYSTEM]: Connection Closed (${statusCode}).`;
            }
            
            
            logToHistory(`__________________\n${logMsg}\n__________________`);
        }
        
        if (connection === 'open') {
             logToHistory(`__________________\n✅ [SYSTEM]: Bot Connected (${sock.user?.id})\n__________________`);
        }
    });

    systemLoggerSock = sock;
}


export async function initializePlugins(themeColor) {
    try {
        
        let hexColor = themeColor || '#00FF00';
        if (!hexColor.startsWith('#')) hexColor = '#' + hexColor;

        
        plugins = await loadPlugins(hexColor);
        
        
        console.log(chalk.hex(hexColor).bold("🔌 PLUGINS LOADED & READY."));
    } catch (err) {
        console.error("Error loading plugins:", err);
        logToHistory(`__________________\n❌ [ERROR]: Plugin Loading Failed\nMSG: ${err.message}\n__________________`); 
    }
}

export async function handleMessages(sock, { messages }) {
    // Safety net (idempotent): whatever created the socket, replies to users never contain a literal {prefix}.
    installPrefixResolver(sock);
    installChannelBrand(sock);

    sockGlobal = { ...sock, ...elitePro, ...waUtils };
    if (!sockGlobal.ev && sock.ev) sockGlobal.ev = sock.ev;
    
    attachSystemLogger(sock);

    messageBuffer.push(...messages);
}

setInterval(async () => {
    if (messageBuffer.length === 0) return;
    const messagesToProcess = [...messageBuffer];
    messageBuffer.length = 0;

    for (const msg of messagesToProcess) {
        try {
            if (sockGlobal) await handleSingleMessage(sockGlobal, msg);
        } catch (err) {
            console.error(chalk.red("❌ كراش صامت في الكود:"), err);
        }
    }
}, 100);


async function resolvePressContext(sock, msg, sender) {
    const level = await permissions.getSenderLevel({ sock, msg: { key: msg.key, sender } });
    const hardcoded = permissions.isHardcodedOwner({ pn: sender.pn, lid: sender.lid }) || level >= permissions.LEVELS.DEVELOPER;
    const owner = permissions.isOwner({ pn: sender.pn, lid: sender.lid }) || Boolean(msg.key.fromMe) || level >= permissions.LEVELS.OWNER;
    let elite = level >= permissions.LEVELS.ELITE;
    if (!elite) {
        try { elite = Boolean(await sock.isElite({ sock, id: sender.pn })); } catch (e) {}
    }
    if (msg.key.fromMe) elite = true;
    if (developer.getDeveloperNumbers().includes(normalizeJid(sender.pn))) elite = true;
    return {
        isOwner: owner,
        isBotOwner: level >= permissions.LEVELS.BOT_OWNER,
        isHardcodedOwner: Boolean(hardcoded),
        isElite: elite,
        senderLevel: level,
        isBypass: permissions.isHardcodedBypassJid(msg.key.remoteJid),
    };
}

async function handleButtonPress(sock, msg, { chatId, isGroup, control, accessMode, press }) {
    if (!isButtonsEnabled()) return;
    if (control.active === false) return;
    const built = buildSenderContext(sock, msg, chatId, isGroup);
    if (!built) return;
    const perm = await resolvePressContext(sock, msg, built.sender);
    const fullAccess = permissions.hasFullAccess({ isHardcodedOwner: perm.isHardcodedOwner, isOwner: perm.isOwner });
    const allowed = isAllowedByAccessMode(accessMode, {
        isOwner: perm.isOwner,
        isHardcodedOwner: perm.isHardcodedOwner,
        senderIsElite: perm.isElite,
        senderHasFullAccess: fullAccess,
    });
    if (!allowed && !perm.isBypass) return;
    const ids = idsFromMessage(msg, sock);
    try {
        const result = await getButtonsEngine().handlePress({ sock, msg, chatId, press, ids, perm });
        if (result.status !== "ok" && result.status !== "closed") {
            logToHistory(`__________________\n[BUTTON] ${result.status}\nUSER: ${built.sender.pn}\nCHAT: ${chatId}\n__________________`);
        }
    } catch (e) {
        console.error("[BUTTONS] press failed:", e?.message || e);
    }
}

async function handleSingleMessage(sock, msg) {
const chatId = msg.key.remoteJid;

const text =
  msg.message?.conversation ||
  msg.message?.extendedTextMessage?.text || "";

const cleanText = text.trim().toLowerCase();

if (!msg.message || !msg.key) return;

    // Stage 10 (Dashboard Redesign & Visualization) - count every inbound
    // message the bot actually processes (real "Messages" telemetry for
    // the Dashboard), before any command-prefix filtering below. Does not
    // affect what happens to the message afterward - see
    // handlers/telemetry.js#recordMessage (best-effort, never throws).
    telemetry.recordMessage();

    if (activeListeners.has(chatId)) {
        return; 
    }

    const isGroup = chatId.endsWith("@g.us");

    // "كتم" enforcement (plugins/جروب/mute.js): has to run for EVERY
    // group message, not just ones starting with the bot's prefix - a
    // mute means "delete anything this person sends", so this must sit
    // before the prefix check below. Matches by bare digits (participant
    // may arrive as either a pn or a lid jid) so it works whichever
    // identity form was recorded when "كتم" was run. Whether someone MAY
    // be muted is decided by "كتم" itself (rank rule: permissions.canPunish -
    // Developer can mute anyone, Owner/Elite only lower ranks), so anyone in
    // the stored mute list is deleted here.
    if (isGroup) {
        try {
            const priority = getMainBotPriority();
            if (await priority.shouldYield({ sock, chatId })) {
                const rawText = msg.message?.conversation || msg.message?.extendedTextMessage?.text || "";
                const { prefix: yieldPrefix } = getLiveSystemConfig();
                if (rawText.startsWith(yieldPrefix)) {
                    const word = rawText.slice(yieldPrefix.length).trim().split(/\s+/)[0]?.toLowerCase();
                    if (word && getPlugins()[word]) {
                        const isPriorityCommand = word === "اولوية" && (await permissions.getSenderLevel({ sock, msg })) >= permissions.LEVELS.DEVELOPER;
                        if (!isPriorityCommand) {
                            if (priority.shouldNotify(chatId)) {
                                try { await sock.sendMessage(chatId, { text: YIELD_NOTICE_TEXT }, { quoted: msg }); } catch (e) { /* notice is best-effort */ }
                            }
                            return;
                        }
                    } else {
                        return;
                    }
                } else {
                    return;
                }
            }
        } catch (e) { /* priority check failing must never silence a bot */ }
    }

    if (isGroup && !msg.key.fromMe && msg.key.participant) {
        const participantForms = [msg.key.participant, msg.key.participantAlt].filter(Boolean).map(normalizeJid);
        const muted = getGroupMutes(chatId).some((j) => participantForms.includes(normalizeJid(j)));
        if (muted) {
            try {
                await sock.sendMessage(chatId, {
                    delete: {
                        remoteJid: chatId,
                        fromMe: false,
                        id: msg.key.id,
                        participant: msg.key.participant,
                    },
                });
            } catch (e) { /* best-effort - message may already be gone/too old to delete */ }
            return;
        }
    }

    const messageText = msg.message?.conversation || 
                        msg.message?.extendedTextMessage?.text || 
                        msg.message?.imageMessage?.caption || 
                        msg.message?.videoMessage?.caption || "";

    const { prefix } = getLiveSystemConfig();
    const control = getControlEngine().evaluate({ chatId, isGroup });
    const accessMode = normalizeAccessMode(control.mode);
    const botStopped = control.hardStop === true;

    if (msg.__astaButton !== true) {
        const press = extractPress(msg.message);
        if (press && isFajrPress(press)) {
            if (!botStopped) {
                try { await handleFajrPress({ sock, msg, chatId, press }); } catch (e) { console.error("[FAJR] press failed:", e?.message || e); }
            }
            return;
        }
        if (press) {
            await handleButtonPress(sock, msg, { chatId, isGroup, control, accessMode, press });
            return;
        }
    }

    // Audio that is not a command -> plugins with `onMessage`. Placed before the awaits below so clips keep
    // their arrival order; it never alters the flow (the message continues through the checks as before).
    if (!botStopped) {
        try { dispatchPassiveHooks(sock, msg, { chatId, isGroup }); } catch (e) { console.error("[PASSIVE]", e?.message || e); }
    }

    // Protection system (core/security): links / contacts / repeated text / flooding.
    // Runs for EVERY group message (like the mute check above), before command dispatch.
    // It is a no-op until the owner enables it (".حماية تفعيل"), never throws into this
    // pipeline, and a removed message is not processed any further. A command whose plugin
    // declares `acceptsLinks` (e.g. تحميل) keeps its link: only blocked/suspicious links are acted on.
    if (isGroup && !msg.key.fromMe && !botStopped) {
        try {
            const protection = await getProtection();
            const firstWord = messageText.slice(prefix.length).trim().split(/\s+/)[0]?.toLowerCase();
            const acceptsLinks = messageText.startsWith(prefix) && getPlugins()[firstWord]?.acceptsLinks === true;
            const verdict = await protection.inspectGroupMessage({ sock, msg, acceptsLinks });
            if (verdict?.handled) return;
        } catch (e) {
            console.error("[SECURITY] inspect failed:", e?.message || e);
        }
    }

    if (!botStopped && isGroup && !msg.key.fromMe && messageText && !messageText.startsWith(prefix) && isFajrManagedChat(chatId)) {
        handleFajrGroupChat({ sock, msg, chatId, text: messageText, identity: { pn: msg.key.participantAlt, lid: msg.key.participant } }).catch((e) => console.error("[FAJR] group chat failed:", e?.message || e));
    }

    if (!botStopped) {
        let consumed = false;
        try { consumed = dispatchTextHooks(sock, msg, { chatId, isGroup, text, prefix }); } catch (e) { console.error("[TEXT]", e?.message || e); }
        if (consumed) return;
    }

    if (
        !botStopped &&
        control.active !== false &&
        isButtonsEnabled() &&
        messageText &&
        msg.__astaButton !== true &&
        !(msg.key.fromMe && /^3EB0/i.test(String(msg.key.id || ""))) &&
        getButtonsEngine().hasActivity(chatId)
    ) {
        try {
            const built = buildSenderContext(sock, msg, chatId, isGroup);
            if (built) {
                const handled = await getButtonsEngine().handleText({
                    sock,
                    msg,
                    chatId,
                    ids: idsFromMessage(msg, sock),
                    text: messageText,
                    perm: () => resolvePressContext(sock, msg, built.sender),
                });
                if (handled.consumed) return;
            }
        } catch (e) {
            console.error("[BUTTONS] text capture failed:", e?.message || e);
        }
    }

    if (!messageText.startsWith(prefix)) return;

    const BIDS = {
        pn: sock.user.id.split(":")[0] + "@s.whatsapp.net",
        lid: sock.user.lid?.split(":")[0] + "@lid",
    };

    const sender = {
        name: msg.pushName || "Unknown",
        pn: msg.key.participantAlt || 
            (msg.key.remoteJidAlt?.endsWith("s.whatsapp.net") && msg.key.fromMe ? BIDS.pn : msg.key.remoteJidAlt) || 
            (msg.key.fromMe ? BIDS.pn : (isGroup ? msg.key.participant : chatId)),
        lid: msg.key.participant || 
             (msg.key.remoteJid?.endsWith("lid") && msg.key.fromMe ? BIDS.lid : msg.key.remoteJid) || 
             null,
    };

    if (sender.pn) sender.pn = normalizeJid(sender.pn) + "@s.whatsapp.net";

    const args = messageText.slice(prefix.length).trim().split(/\s+/);
    const command = args.shift()?.toLowerCase();
    
    if (!command) return;

    let senderIsElite = false;
    try { senderIsElite = await sock.isElite({ sock, id: sender.pn }); } catch (e) {}

    // The number THIS bot is linked to is automatically Elite + Owner in ITS
    // OWN bot only (never Developer): every account runs its own isolated
    // Worker process with its own WhatsApp connection, so `fromMe` here can
    // only ever be true for messages sent from this one account's own
    // number - it can never leak into, or be granted by, any other account's
    // bot. This lets an account's owner use their bot's owner/elite-only
    // commands (settings, وضع, kick, ...) right away, without first running
    // "اونر اضف" on themselves.
    if (msg.key.fromMe) senderIsElite = true;

    

// --- All of the role/access checks below live in handlers/permissions.js
// (handlers/developer.js and elite-pro.js remain the single sources of
// truth for the actual ids — permissions.js only reads from them, nothing
// is duplicated). The local function names (hasFullAccess,
// isHardcodedBypassJid) and the shape of `isOwner` are kept exactly as
// before so every call site further down in this file needs no changes.
//
// Permission model: USER < ELITE < OWNER < DEVELOPER (flat 4-rank
// hierarchy). The old middle "Sub-Owner" tier and its restricted-folders
// exception have been removed from the active permission system — a
// dynamic Owner now has exactly the same access as a hardcoded
// Owner/Developer, they just aren't the SAME rank (see isHardcodedOwner
// below, which is what canExecute()'s `dev: "on"` gate and
// resolveSenderLevel() use to tell them apart).
const ownerNumbers = developer.getDeveloperNumbers();
const ownerLids = developer.getDeveloperLids();

const senderLevel = await permissions.getSenderLevel({ sock, msg: { key: msg.key, sender } });
if (senderLevel >= permissions.LEVELS.ELITE) senderIsElite = true;
const isBotOwner = senderLevel >= permissions.LEVELS.BOT_OWNER;
const isOwner = permissions.isOwner({ pn: sender.pn, lid: sender.lid }) || Boolean(msg.key.fromMe) || senderLevel >= permissions.LEVELS.OWNER;

// Distinguishes the hardcoded Owner/Developer accounts (handlers/developer.js)
// from Dynamic Owners (اونر اضف). isOwner above is a merged flag (true for
// both); this stays false for a Dynamic Owner, which is what
// resolveSenderLevel()/the `dev: "on"` gate need to rank Developer strictly
// above Owner.
const isHardcodedOwner = permissions.isHardcodedOwner({ pn: sender.pn, lid: sender.lid }) || senderLevel >= permissions.LEVELS.DEVELOPER;

function hasFullAccess() {
    return permissions.hasFullAccess({ isHardcodedOwner, isOwner });
}

// Permanent bypass for hardcoded Owner/Developer numbers. Historically this
// checked a raw JID literal in 5 separate places in this file; centralized
// first into this local function, and now sourced from permissions.js
// (which in turn reads handlers/developer.js — still the single owner of
// these ids).
function isHardcodedBypassJid(jid) {
    return permissions.isHardcodedBypassJid(jid);
}


const senderRole = permissions.resolveSenderRole({ fromMe: msg.key.fromMe, isOwner, isBotOwner, isHardcodedOwner });
const eliteStatus = senderIsElite ? "YES" : "NO";
const locationType = isGroup ? "GROUP" : "PRIVATE";

        let ignoreReason = null;

    
    const earlyHandlerForCommand = getPlugins()[command];
    const senderHasFullAccess = hasFullAccess();

    const CONTROL_COMMANDS = new Set(["on", "off", "وضع", "الوضع", "mode"]);
    const isControlCommand = CONTROL_COMMANDS.has(command) && (isOwner || msg.key.fromMe);

    if (isControlCommand) {
        ignoreReason = null;
    } else if (control.reason === "ACCOUNT_OFF" && command !== "اعدادات" && command !== "bot" && command !== "تفعيل") {
        ignoreReason = "BOT : OFF = IGNORED";
    } else if (control.reason === "GROUPS_OFF" || control.reason === "PRIVATE_OFF") {
        ignoreReason = `${control.reason} = IGNORED`;
    } else if (control.reason === "PRIVATE_CHAT_OFF") {
        ignoreReason = "PRIVATE CHAT : OFF = IGNORED";
    } else if (control.reason === "GROUP_OFF") {
        ignoreReason = "GROUP : OFF = IGNORED";
    } else if (control.reason === "GROUP_DEFAULT_OFF") {
        ignoreReason = "GROUP IS OFF BY DEFAULT = IGNORED";
    } else if (!isAllowedByAccessMode(accessMode, { isOwner, isHardcodedOwner, senderIsElite, senderHasFullAccess }) && !isHardcodedBypassJid(msg.key.remoteJid) && !(earlyHandlerForCommand?.fajr === true && (isFajrManagedChat(chatId) || !isGroup))) {
        ignoreReason = `MODE : ${accessMode.toUpperCase()} = IGNORED`;
    }

        
    let logDetails = `__________________
SENDER : ${senderRole}
CMD    : ${command}
JID    : ${sender.pn}
LID    : ${sender.lid}
LOC    : ${locationType}
ELITE  : ${eliteStatus}`;

    if (ignoreReason) {
        logDetails += `\nREASON : ${ignoreReason}`;
    }
    logDetails += `\n__________________`;

    
    console.log(chalk.cyan(`__________________`));
    console.log(chalk.green(`SENDER : ${senderRole}`));
    console.log(chalk.bold.white(`CMD    : ${command}`));
    console.log(chalk.yellow(`JID    : ${sender.pn}`));
    console.log(chalk.magenta(`LID    : ${sender.lid}`));
    console.log(chalk.blue(`LOC    : ${locationType}`));
    console.log(chalk.red(`ELITE  : ${eliteStatus}`));

    if (ignoreReason) {
        console.log(chalk.bgRed.white.bold(` STATUS : ${ignoreReason} `));
    }
    console.log(chalk.cyan(`__________________`));


    logToHistory(logDetails);

    
    if (ignoreReason) return; 

    


    plugins = getPlugins();
    const handler = plugins[command];

    // Stage 8, item #4: a plugin disabled from the Dashboard is refused
    // silently, the same convention already used for every other
    // ignore-reason above (bot off, group off, access mode) - the plugin's
    // file/code is untouched, this is purely a dispatch-time gate.
    if (handler && isCommandDisabled(command)) {
        console.log(chalk.hex('#FFA500')(`COMMAND DISABLED: ${command}`));
        logToHistory(`__________________\n[PLUGIN] DISABLED\nCMD: ${command}\nUSER: ${sender.pn}\n__________________`);
        return;
    }

    if (!handler && !["حدث", "مشاكل"].includes(command)) {
        console.log(chalk.hex('#FFA500')(`COMMAND UNKNOWN: ${command}`));
        logToHistory(`__________________\nUNKNOWN: ${command}\nSENDER: ${sender.pn}\n__________________`);
        return;
    }

    
    if (command === "حدث") {
        if (!developer.isDeveloper({ pn: sender.pn, lid: sender.lid })) return;
        try {
            if (process.env.ASTA_WORKER_MODE === "supervised" && typeof process.send === "function") {
                sendToSupervisor(ToSupervisor.UPDATE_REQUEST, { requestId: `${Date.now()}-${msg.key.id}`, chatId });
                return await safeSendMessage(sock, chatId, { text: "🔄 بدأ تحديث كل الحسابات، التقرير هيوصلك لما يخلص." }, { quoted: msg });
            }
            await loadPlugins();
            return await safeSendMessage(sock, chatId, { react: { text: "✅", key: msg.key } });
        } catch (err) {
            if (messageText.length < 20) playError();
            logToHistory(`__________________\n[ERROR] RELOAD FAILED\nMSG: ${err.message}\n__________________`);
            return;
        }
    }

    if (command === "مشاكل") {
        if (!developer.isDeveloper({ pn: sender.pn, lid: sender.lid })) return;
        const issues = getPluginIssues().map((issue) => String(issue).split(process.cwd() + path.sep).join(""));
        const text = issues.length ? `⚠ مشاكل البلوجينات (${issues.length}):\n\n${issues.map((v, i) => `${i + 1}. ${v}`).join("\n\n")}` : "✨ لا توجد مشاكل برمجية.";
        return await safeSendMessage(sock, chatId, { text }, { quoted: msg });
    }

    if (!handler) return;

    msg.chat = chatId;
    msg.args = args;
    msg.sender = sender;
    msg.isOwner = isOwner;
    msg.isBotOwner = isBotOwner;
    msg.senderLevel = senderLevel;
    msg.isHardcodedOwner = isHardcodedOwner;
    msg.command = command;

    if (handler.group === true && !isGroup) {
        return await safeSendMessage(sock, chatId, { text: "❗ هذا الأمر يعمل في المجموعات فقط." }, { quoted: msg });
    }
    if (handler.prv === true && isGroup) {
        return await safeSendMessage(sock, chatId, { text: "❗ هذا الأمر يعمل في الخاص فقط." }, { quoted: msg });
    }


        const executeWithPermissions = async () => {

        
        const permissionCheck = permissions.canExecute(handler, {
            isOwner,
            isBotOwner,
            senderLevel,
            isHardcodedOwner,
            isElite: senderIsElite,
            isBypass: isHardcodedBypassJid(msg.key.remoteJid),
        });
        if (!permissionCheck.allowed) {
            telemetry.recordSecurity(`CMD: ${command}\nUSER: ${sender?.pn || sender?.lid || "unknown"}\nCHAT: ${chatId}\nREASON: ${permissionCheck.reason}`);
            await permissions.denyExecution({ sock, chatId, msg, reason: permissionCheck.reason });
            return;
        }

        try {
            const restriction = checkRestriction({
                chatId,
                senderIds: [sender?.pn, sender?.lid, msg.key.participant],
                handler,
                command,
                level: (isHardcodedOwner || isBotOwner || msg.key.fromMe) ? 3 : (isOwner ? 2 : (senderIsElite ? 1 : 0)), // المطور ورقم البوت = 3 (مش بيتحصروا)، الأونر = 2 (ممكن يتحصر)
            });
            if (restriction.blocked) {
                telemetry.recordSecurity(`CMD: ${command}\nUSER: ${sender?.pn || sender?.lid || "unknown"}\nCHAT: ${chatId}\nREASON: restricted:${restriction.scope}`);
                await safeSendMessage(sock, chatId, { react: { text: "🚫", key: msg.key } });
                return;
            }
            // حظر: independent of حصر - the command must pass BOTH. Developer / bot number / owners are never banned.
            const ban = checkBan({
                chatId,
                handler,
                command,
                level: (isHardcodedOwner || isBotOwner || msg.key.fromMe) ? 3 : (isOwner ? 2 : (senderIsElite ? 1 : 0)),
            });
            if (ban.blocked) {
                telemetry.recordSecurity(`CMD: ${command}\nUSER: ${sender?.pn || sender?.lid || "unknown"}\nCHAT: ${chatId}\nREASON: banned:${ban.scope}`);
                await safeSendMessage(sock, chatId, { react: { text: "🚫", key: msg.key } });
                return;
            }
        } catch (e) {
            console.error("[RESTRICT] check failed:", e?.message || e);
        }

        // Protection system: command flooding / expensive commands, and the admin guard for
        // sensitive group-management commands (rank floor, bot-is-admin check, kill switch, audit).
        let execSock = sock;
        try {
            const protection = await getProtection();
            const level = isHardcodedOwner ? 3 : (isOwner ? 2 : (senderIsElite ? 1 : 0));
            const rate = protection.checkCommandRate({ msg, chatId, command, level });
            if (rate.limited) {
                if (rate.notify) await safeSendMessage(sock, chatId, { react: { text: "⏳", key: msg.key } });
                return;
            }
            const guard = await protection.checkAdminCommand({ sock, msg, handler, command, senderLevel: level });
            if (!guard.allowed) {
                telemetry.recordSecurity(`CMD: ${command}\nUSER: ${sender?.pn || sender?.lid || "unknown"}\nCHAT: ${chatId}\nREASON: admin_guard:${guard.reason}`);
                if (guard.message) await safeSendMessage(sock, chatId, { text: guard.message }, { quoted: msg });
                return;
            }
            if (guard.category) execSock = { __guard: true, category: guard.category };
        } catch (e) {
            console.error("[SECURITY] command guard failed:", e?.message || e);
            execSock = sock;
        }

        // Optional per-plugin Cooldown (Stage 3, item #9). Only enforced when
        // the handler explicitly sets `cooldown` (ms) - see handlers/plugins.js.
        // Silent-by-default (a light ⏳ reaction), same convention as the
        // rest of this file's denial points.
        const cooldownCheck = checkCooldown(handler, command, sender);
        if (cooldownCheck.onCooldown) {
            await safeSendMessage(sock, chatId, { react: { text: "⏳", key: msg.key } });
            logToHistory(`__________________\n[COOLDOWN] BLOCKED\nCMD: ${command}\nUSER: ${sender.pn}\nREMAINING_MS: ${cooldownCheck.remainingMs}\n__________________`);
            return;
        }
        markCooldown(handler, command, sender);

        try {

            const originalIsElite = sock.isElite;
            

            sock.isElite = async (opts) => {
    const idToCheck = opts?.id || opts;
    const pureId = normalizeJid(idToCheck);
    
    
    if (ownerNumbers.includes(pureId)) {
        return true; 
    }
    
    return originalIsElite ? await originalIsElite(opts) : false;
};


            let runSock = sock;
            if (execSock && execSock.__guard) {
                try {
                    const protection = await getProtection();
                    runSock = protection.wrapSock(sock, { command, chatId, actor: msg.key.participant || sender.pn, category: execSock.category });
                } catch (e) { runSock = sock; }
            }
            // Zarf commands (plugins/الزرف) are excluded from the {prefix} display system: nothing is resolved while they run.
            const runHandler = () => handler.execute({ sock: runSock, msg, args, BIDS, sender, account: currentAccountDescriptor });
            const noChannel = isZarfHandler(handler) || handler.fajr === true;
            await (isZarfHandler(handler) ? runWithoutChannelBrand(() => runWithoutPrefixResolution(runHandler)) : (noChannel ? runWithoutChannelBrand(runHandler) : runWithChannelBrand(runHandler)));
            

            sock.isElite = originalIsElite;
            
            playOK();
            telemetry.recordCommand(command, sender, chatId);
        } catch (err) {
            const pluginFile = handler?.filePath ? path.basename(handler.filePath) : "unknown";
            console.error(`❌ Error in ${command}:`, err);
            logToHistory(`__________________\nPlugin Error\nPlugin: ${pluginFile}\nCommand: ${command}\nError: ${err.message}\n__________________`);
            telemetry.recordError(command, err, pluginFile);
            try { recordCommandRuntimeError(command, err.message); } catch (e) { /* Stage 8 tracking must never break error handling */ }
            if (messageText.length < 20) playError();
            await safeSendMessage(sock, chatId, { text: `❌ خطأ برمجي:\n${err.message}` }, { quoted: msg });
        }
    };



    // "قفل" (lock: "on") = Owner + Developer only. No password fallback: if
    // the sender doesn't have hasFullAccess() (hardcoded Owner/Developer, or
    // a dynamic Owner) and isn't the hardcoded bypass jid, they are denied
    // outright - no shared password can unlock this. This replaces the old
    // interactive password-prompt flow (previously ~100 lines below this
    // point: a message listener that collected up to 3 password attempts
    // via getSystemPassword()). The "اعدادات" control panel's password
    // view/set feature is untouched - only this specific "type the password
    // to bypass a locked command" path was removed, since `lock` no longer
    // means "requires a shared secret", it means "requires actually being
    // an Owner or Developer".
    if (handler.lock === "on" && !msg.key.fromMe && !hasFullAccess() && !isHardcodedBypassJid(msg.key.remoteJid)) {
        telemetry.recordSecurity(`CMD: ${command}\nUSER: ${sender?.pn || sender?.lid || "unknown"}\nCHAT: ${chatId}\nREASON: lock_owner_only`);
        logToHistory(`__________________\n[LOCK] DENIED (owner-only)\nCMD: ${command}\nUSER: ${sender.pn}\n__________________`);
        await safeSendMessage(sock, chatId, { react: { text: "🔒", key: msg.key } });
        return;
    }

    await executeWithPermissions();
}
