/**
 * core/bans.js
 * -----------------------------------------------------------------------
 * "حظر" - the inverse of "حصر" (core/restrictions.js).
 *   حصر : the group may use ONLY the listed categories/commands (allow-list).
 *   حظر : the group may NOT use the listed categories/commands (deny-list); everything else stays available.
 *
 * Own storage (<account data dir>/bans.json) so restrictions.json is never touched; per account (the data dir
 * is per account) and per group. It reuses the SAME category / command matching as the restriction system
 * (isAllowedBy / validateTokens), so names, aliases and categories behave identically.
 *
 * Who is affected: ordinary members and elite members in the banned group. Owners, the developer and the bot
 * number are not (the same rule group restrictions already follow), so an owner can always lift a ban.
 * Restriction and ban are independent checks; a command runs only if BOTH let it through.
 */
import fs from "fs";
import path from "path";
import { getAccountDataDir } from "./account/paths.js";
import { isAllowedBy, validateTokens } from "./restrictions.js";

const OWNER_LEVEL = 2;

function storeFile() {
  return path.join(getAccountDataDir(path.join(process.cwd(), "asta")), "bans.json");
}

function readStore() {
  try {
    const file = storeFile();
    if (!fs.existsSync(file)) return { groups: {} };
    const txt = fs.readFileSync(file, "utf8");
    const raw = txt.trim() ? JSON.parse(txt) : {};
    const groups = raw && typeof raw.groups === "object" && raw.groups && !Array.isArray(raw.groups) ? raw.groups : {};
    return { groups };
  } catch (e) {
    console.error("[BAN] failed to read bans.json:", e?.message || e);
    return { groups: {} };
  }
}

function writeStore(data) {
  const file = storeFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

const unique = (list) => [...new Set(list)];

/** Resolves the typed words to real categories / command names (same rules as حصر). */
export function resolveBanTokens(tokens, plugins) {
  const { allow, unknown, categories } = validateTokens(tokens, plugins);
  return { tokens: allow, unknown, categories };
}

export function getBans() {
  return readStore();
}

export function getGroupBan(groupJid) {
  return readStore().groups[groupJid] || null;
}

/** Adds to the group's deny-list. Existing entries are kept. Returns { deny, added }. */
export function addGroupBan(groupJid, tokens, by = null) {
  const data = readStore();
  const prev = data.groups[groupJid]?.deny || [];
  const deny = unique([...prev, ...tokens]);
  const added = deny.filter((t) => !prev.includes(t));
  data.groups[groupJid] = { deny, by, at: new Date().toISOString() };
  writeStore(data);
  return { deny, added };
}

/** Removes some tokens (or everything when tokens is empty/null) from the group's deny-list. */
export function removeGroupBan(groupJid, tokens = null) {
  const data = readStore();
  const entry = data.groups[groupJid];
  if (!entry) return { found: false, removed: [], deny: [] };
  if (!tokens || !tokens.length) {
    delete data.groups[groupJid];
    writeStore(data);
    return { found: true, removed: [...entry.deny], deny: [] };
  }
  const removed = entry.deny.filter((t) => tokens.includes(t));
  const deny = entry.deny.filter((t) => !tokens.includes(t));
  if (deny.length) data.groups[groupJid] = { ...entry, deny, at: new Date().toISOString() };
  else delete data.groups[groupJid];
  writeStore(data);
  return { found: true, removed, deny };
}

/** { blocked, scope: "ban", deny } - never blocks owners / developer / bot number. */
export function checkBan({ chatId, handler, command, level = 0 }) {
  if (level >= OWNER_LEVEL || !chatId) return { blocked: false };
  const entry = readStore().groups[chatId];
  if (!entry || !entry.deny?.length) return { blocked: false };
  if (isAllowedBy(entry.deny, handler, command)) return { blocked: true, scope: "ban", deny: entry.deny };
  return { blocked: false };
}

export default { resolveBanTokens, getBans, getGroupBan, addGroupBan, removeGroupBan, checkBan };
