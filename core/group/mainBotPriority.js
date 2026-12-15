import fs from "fs";
import path from "path";
import { identityOf, intersects } from "../../handlers/identity.js";

const TTL_MS = 60 * 1000;
const DEVELOPER_ROLES = new Set(["owner", "admin"]);
const SETTINGS_TTL_MS = 3 * 1000;
const NOTICE_COOLDOWN_MS = 60 * 1000;
const HEARTBEAT_MS = 15 * 1000;
const ONLINE_STALE_MS = 45 * 1000;
export const YIELD_NOTICE_TEXT = "*تم ايقاف البوت احتراما لبوت المطور*";
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function createMainBotPriority({
  accountId = process.env.ASTA_ACCOUNT_ID || "default",
  projectRoot = process.env.ASTA_PROJECT_ROOT || process.cwd(),
  dataDir = process.env.DASHBOARD_DATA_DIR || path.join(projectRoot, "dashboard", "data"),
  now = Date.now,
  ttlMs = TTL_MS,
} = {}) {
  const groupCache = new Map();
  const settingsFile = path.join(dataDir, "main-bot-priority.json");
  const noticeAt = new Map();
  const onlineFile = path.join(dataDir, "main-bot-online.json");
  let heartbeat = null;
  let settingsCache = { at: -Infinity, value: { enabled: true, allowed: {} } };
  let mainCache = { at: 0, identity: null };
  let linkCache = { at: 0, value: false };

  function readSettings() {
    if (now() - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.value;
    const raw = readJson(settingsFile);
    const allowed = {};
    for (const [id, v] of Object.entries(raw?.allowed && typeof raw.allowed === "object" ? raw.allowed : {})) if (v === true && ACCOUNT_ID_RE.test(id)) allowed[id] = true;
    const value = { enabled: raw?.enabled !== false, allowed };
    settingsCache = { at: now(), value };
    return value;
  }

  function writeSettings(next) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${settingsFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ enabled: next.enabled !== false, allowed: next.allowed || {} }, null, 2));
    fs.renameSync(tmp, settingsFile);
    settingsCache = { at: -Infinity, value: settingsCache.value };
    return readSettings();
  }

  function setEnabled(enabled) {
    const cur = readSettings();
    return writeSettings({ enabled: Boolean(enabled), allowed: { ...cur.allowed } });
  }

  function setAllowed(targetId, allowed) {
    if (!ACCOUNT_ID_RE.test(String(targetId || ""))) return null;
    const cur = readSettings();
    const list = { ...cur.allowed };
    if (allowed) list[targetId] = true; else delete list[targetId];
    return writeSettings({ enabled: cur.enabled, allowed: list });
  }

  function shouldNotify(chatId) {
    const last = noticeAt.get(chatId);
    if (last !== undefined && now() - last < NOTICE_COOLDOWN_MS) return false;
    noticeAt.set(chatId, now());
    if (noticeAt.size > 500) noticeAt.delete(noticeAt.keys().next().value);
    return true;
  }

  function writeOnline(online) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${onlineFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ online, at: now() }));
      fs.renameSync(tmp, onlineFile);
    } catch (err) {
      console.error("[Priority] online state write failed:", err?.message || err);
    }
  }

  function setMainOnline(online) {
    if (accountId !== "default") return;
    clearInterval(heartbeat);
    heartbeat = null;
    writeOnline(Boolean(online));
    if (!online) return;
    heartbeat = setInterval(() => writeOnline(true), HEARTBEAT_MS);
    heartbeat.unref?.();
  }

  function mainOnline() {
    const state = readJson(onlineFile);
    return state?.online === true && now() - Number(state.at) < ONLINE_STALE_MS;
  }

  function mainIdentity() {
    if (mainCache.identity && now() - mainCache.at < ttlMs) return mainCache.identity;
    const creds = readJson(path.join(projectRoot, "accounts", "default", "auth", "creds.json"));
    const identity = creds?.me ? identityOf(creds.me.id, creds.me.lid, creds.me.jid) : null;
    mainCache = { at: now(), identity };
    return identity;
  }

  function linkedByDeveloper() {
    if (now() - linkCache.at < ttlMs) return linkCache.value;
    const raw = readJson(path.join(dataDir, "admin.json"));
    const users = Array.isArray(raw?.accounts) ? raw.accounts : [];
    const value = users.some((u) => u && !u.disabled && u.accountId === accountId && DEVELOPER_ROLES.has(u.role));
    linkCache = { at: now(), value };
    return value;
  }

  async function mainBotInGroup(sock, chatId) {
    const hit = groupCache.get(chatId);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    const main = mainIdentity();
    if (!main || typeof sock?.groupMetadata !== "function") return false;
    try {
      const meta = await sock.groupMetadata(chatId);
      const value = (Array.isArray(meta?.participants) ? meta.participants : []).some((p) => intersects(identityOf(p?.id, p?.lid, p?.phoneNumber, p?.jid), main));
      groupCache.set(chatId, { at: now(), value });
      return value;
    } catch {
      return hit?.value ?? false;
    }
  }

  async function shouldYield({ sock, chatId }) {
    if (accountId === "default") return false;
    if (!chatId || !String(chatId).endsWith("@g.us")) return false;
    const settings = readSettings();
    if (!settings.enabled) return false;
    if (settings.allowed[accountId]) return false;
    if (linkedByDeveloper()) return false;
    if (!mainOnline()) return false;
    return mainBotInGroup(sock, chatId);
  }

  return { shouldYield, setMainOnline, mainOnline, mainBotInGroup, linkedByDeveloper, mainIdentity, readSettings, setEnabled, setAllowed, shouldNotify, accountId };
}

let shared = null;
export function getMainBotPriority() {
  if (!shared) shared = createMainBotPriority();
  return shared;
}

export default { createMainBotPriority, getMainBotPriority };
