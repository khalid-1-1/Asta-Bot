import fs from "fs";
import path from "path";
import { getAccountDataDir } from "./account/paths.js";
import { normAr } from "../utils/astaText.js";

// قراءة/كتابة JSON محلية (من غير الاعتماد على ملفات تانية) — الكتابة atomic عشان الملف ما يبوظش
function readJsonSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const txt = fs.readFileSync(file, "utf8");
    return txt.trim() ? JSON.parse(txt) : fallback;
  } catch (e) {
    console.error("[RESTRICT] failed to read restrictions.json:", e?.message || e);
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

// مستويات: 0 عضو · 1 نخبة · 2 أونر · 3 المطور / رقم البوت
// المطور (3) ورقم البوت مش بيتحصروا أبدًا. الأونر (2) ممكن يتحصر.
const DEV_LEVEL = 3;
const OWNER_LEVEL = 2;

function storeFile() {
  return path.join(getAccountDataDir(path.join(process.cwd(), "asta")), "restrictions.json");
}

const emptyStore = () => ({ groups: {}, users: {}, global: null, owners: null });

function load() {
  const raw = readJsonSafe(storeFile(), emptyStore());
  return {
    groups: raw && typeof raw.groups === "object" && raw.groups ? raw.groups : {},
    users: raw && typeof raw.users === "object" && raw.users ? raw.users : {},
    global: raw && raw.global && Array.isArray(raw.global.allow) ? raw.global : null,
    owners: raw && raw.owners && Array.isArray(raw.owners.allow) ? raw.owners : null,
  };
}

function save(data) {
  writeJsonAtomic(storeFile(), data);
}

export const digitsOf = (jid) => String(jid ?? "").split("@")[0].split(":")[0].replace(/\D/g, "");

export function uniqueDigits(list) {
  return [...new Set((list || []).map(digitsOf).filter((d) => d.length >= 5))];
}

export function splitTokens(parts) {
  return (parts || [])
    .flatMap((p) => String(p).split(/[،,+]+/))
    .map((t) => t.trim())
    .filter(Boolean);
}

export function commandNamesOf(handler, command) {
  const own = Array.isArray(handler?.command) ? handler.command : handler?.command ? [handler.command] : [];
  return [...new Set([command, ...own].filter((c) => typeof c === "string").map((c) => normAr(c)))];
}

export function isAllowedBy(allow, handler, command) {
  const category = normAr(handler?.category || "");
  const names = commandNamesOf(handler, command);
  return (allow || []).some((token) => {
    const t = normAr(token);
    return t === category || names.includes(t);
  });
}

export function knownCategories(plugins) {
  const map = new Map();
  const seen = new Set();
  for (const handler of Object.values(plugins || {})) {
    if (!handler || seen.has(handler)) continue;
    seen.add(handler);
    const cat = handler.category || "عام";
    map.set(cat, (map.get(cat) || 0) + 1);
  }
  return map;
}

export function validateTokens(tokens, plugins) {
  const categories = knownCategories(plugins);
  const normCats = new Map([...categories.keys()].map((c) => [normAr(c), c]));
  const commands = new Map();
  for (const [key, handler] of Object.entries(plugins || {})) commands.set(normAr(key), { key, handler });
  const allow = [];
  const unknown = [];
  for (const token of tokens) {
    const n = normAr(token);
    if (normCats.has(n)) allow.push(normCats.get(n));
    else if (commands.has(n)) allow.push(commands.get(n).key);
    else unknown.push(token);
  }
  return { allow: [...new Set(allow)], unknown, categories };
}

export function getRestrictions() {
  return load();
}

export function setGroupRestriction(groupJid, allow, by = null) {
  const data = load();
  data.groups[groupJid] = { allow: [...allow], by, at: new Date().toISOString() };
  save(data);
}

export function clearGroupRestriction(groupJid) {
  const data = load();
  if (!data.groups[groupJid]) return false;
  delete data.groups[groupJid];
  save(data);
  return true;
}

function findUserKey(data, ids) {
  const wanted = new Set(uniqueDigits(ids));
  for (const [key, entry] of Object.entries(data.users)) {
    if ((entry.ids || []).some((d) => wanted.has(d))) return key;
  }
  return null;
}

export function setUserRestriction(ids, allow, by = null) {
  const data = load();
  const clean = uniqueDigits(ids);
  if (!clean.length) return false;
  const key = findUserKey(data, clean) || clean[0];
  const prev = data.users[key];
  data.users[key] = { ids: [...new Set([...(prev?.ids || []), ...clean])], allow: [...allow], by, at: new Date().toISOString() };
  save(data);
  return true;
}

export function clearUserRestriction(ids) {
  const data = load();
  const key = findUserKey(data, ids);
  if (!key) return false;
  delete data.users[key];
  save(data);
  return true;
}

export function getUserRestriction(ids) {
  const data = load();
  const key = findUserKey(data, ids);
  return key ? data.users[key] : null;
}

export function setGlobalRestriction(allow, by = null) {
  const data = load();
  data.global = { allow: [...allow], by, at: new Date().toISOString() };
  save(data);
}

export function clearGlobalRestriction() {
  const data = load();
  if (!data.global) return false;
  data.global = null;
  save(data);
  return true;
}

export function setOwnersRestriction(allow, by = null) {
  const data = load();
  data.owners = { allow: [...allow], by, at: new Date().toISOString() };
  save(data);
}

export function clearOwnersRestriction() {
  const data = load();
  if (!data.owners) return false;
  data.owners = null;
  save(data);
  return true;
}

export function clearAllRestrictions() {
  const data = load();
  const count = Object.keys(data.groups).length + Object.keys(data.users).length + (data.global ? 1 : 0) + (data.owners ? 1 : 0);
  save(emptyStore());
  return count;
}

export function checkRestriction({ chatId, senderIds = [], handler, command, level = 0 }) {
  // المطور ورقم البوت: مفيش حصر عليهم نهائيًا
  if (level >= DEV_LEVEL) return { blocked: false };
  const data = load();

  // الأونر: حصر الأونرز + حصر المستخدم بس (حصر الجروب/العام مش بيمسّه)
  if (level >= OWNER_LEVEL) {
    if (data.owners && !isAllowedBy(data.owners.allow, handler, command)) {
      return { blocked: true, scope: "owners", allow: data.owners.allow };
    }
    const ownerKey = findUserKey(data, senderIds);
    if (ownerKey && !isAllowedBy(data.users[ownerKey].allow, handler, command)) {
      return { blocked: true, scope: "user", allow: data.users[ownerKey].allow };
    }
    return { blocked: false };
  }

  if (data.global && !isAllowedBy(data.global.allow, handler, command)) {
    return { blocked: true, scope: "global", allow: data.global.allow };
  }
  const group = chatId ? data.groups[chatId] : null;
  if (group && !isAllowedBy(group.allow, handler, command)) {
    return { blocked: true, scope: "group", allow: group.allow };
  }
  const userKey = findUserKey(data, senderIds);
  if (userKey && !isAllowedBy(data.users[userKey].allow, handler, command)) {
    return { blocked: true, scope: "user", allow: data.users[userKey].allow };
  }
  return { blocked: false };
}

export default {
  digitsOf,
  uniqueDigits,
  splitTokens,
  isAllowedBy,
  knownCategories,
  validateTokens,
  getRestrictions,
  setGroupRestriction,
  clearGroupRestriction,
  setUserRestriction,
  clearUserRestriction,
  getUserRestriction,
  setGlobalRestriction,
  clearGlobalRestriction,
  setOwnersRestriction,
  clearOwnersRestriction,
  clearAllRestrictions,
  checkRestriction,
};
