import fs from "node:fs";
import path from "node:path";
import { createJsonStore } from "../jsonStore.js";
import { isDateKey, isValidClock } from "./time.js";

export const METHODS = Object.freeze({
  0: "Shia Ithna-Ashari (Jafari)",
  1: "University of Islamic Sciences, Karachi",
  2: "Islamic Society of North America (ISNA)",
  3: "Muslim World League",
  4: "Umm Al-Qura University, Makkah",
  5: "Egyptian General Authority of Survey",
  7: "Institute of Geophysics, University of Tehran",
  8: "Gulf Region",
  9: "Kuwait",
  10: "Qatar",
  11: "Majlis Ugama Islam Singapura",
  12: "Union Organization Islamic de France",
  13: "Diyanet Isleri Baskanligi, Turkey",
  14: "Spiritual Administration of Muslims of Russia",
  15: "Moonsighting Committee Worldwide",
  16: "Dubai",
  17: "JAKIM, Malaysia",
  18: "Tunisia",
  19: "Algeria",
  20: "KEMENAG, Indonesia",
  21: "Morocco",
  22: "Comunidade Islamica de Lisboa",
  23: "Ministry of Awqaf, Jordan",
});

export const METHOD_NAMES_AR = Object.freeze({
  0: "الجعفري",
  1: "جامعة العلوم الإسلامية بكراتشي",
  2: "أمريكا الشمالية (ISNA)",
  3: "رابطة العالم الإسلامي",
  4: "أم القرى",
  5: "الهيئة المصرية العامة للمساحة",
  7: "جامعة طهران",
  8: "منطقة الخليج",
  9: "الكويت",
  10: "قطر",
  11: "سنغافورة",
  12: "اتحاد المنظمات الإسلامية بفرنسا",
  13: "رئاسة الشؤون الدينية التركية",
  14: "روسيا",
  15: "لجنة رؤية الهلال",
  16: "دبي",
  17: "ماليزيا (JAKIM)",
  18: "تونس",
  19: "الجزائر",
  20: "إندونيسيا (KEMENAG)",
  21: "المغرب",
  22: "لشبونة",
  23: "الأردن",
});

export const AI_PROVIDERS = Object.freeze(["deepseek", "groq", "openai", "custom"]);

export const DEFAULT_MOTIVATION_TIMES = Object.freeze(["10:00", "15:00", "20:00"]);
export const MOTIVATION_SLOTS = 3;

export function normalizeMotivationTimes(list) {
  if (!Array.isArray(list) || list.length !== MOTIVATION_SLOTS) return null;
  const clean = list.map((t) => String(t ?? "").trim());
  if (!clean.every((t) => isValidClock(t))) return null;
  if (new Set(clean).size !== clean.length) return null;
  return [...clean].sort();
}

export const DEFAULT_LOCATION = Object.freeze({
  name: "سندبسط - مركز زفتى - الغربية - مصر",
  latitude: 30.7144,
  longitude: 31.2392,
  timezone: "Africa/Cairo",
});

const envNumber = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

const envBool = (name, fallback) => {
  const raw = String(process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "on", "yes"].includes(raw)) return true;
  if (["0", "false", "off", "no"].includes(raw)) return false;
  return fallback;
};

const envGroup = (name) => {
  const raw = String(process.env[name] ?? "").trim();
  return /^\d+(-\d+)?@g\.us$/.test(raw) ? raw : null;
};

export function inRange(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

export function envDefaults() {
  const lat = envNumber("FAJR_LATITUDE", DEFAULT_LOCATION.latitude);
  const lon = envNumber("FAJR_LONGITUDE", DEFAULT_LOCATION.longitude);
  const useEnvCoords = inRange(lat, lon);
  const method = envNumber("FAJR_CALC_METHOD", 5);
  const provider = String(process.env.FAJR_AI_PROVIDER || "deepseek").trim().toLowerCase();
  return {
    enabled: false,
    campaignGroup: envGroup("FAJR_CAMPAIGN_GROUP"),
    adminGroup: envGroup("FAJR_ADMIN_GROUP"),
    location: {
      name: String(process.env.FAJR_LOCATION_NAME || DEFAULT_LOCATION.name).trim().slice(0, 120) || DEFAULT_LOCATION.name,
      latitude: useEnvCoords ? lat : DEFAULT_LOCATION.latitude,
      longitude: useEnvCoords ? lon : DEFAULT_LOCATION.longitude,
      timezone: "Africa/Cairo",
    },
    method: Object.prototype.hasOwnProperty.call(METHODS, method) ? method : 5,
    autoWeekly: envBool("FAJR_AUTO_WEEKLY", true),
    autoMonthly: envBool("FAJR_AUTO_MONTHLY", true),
    ai: {
      enabled: envBool("FAJR_AI_ENABLED", true),
      groupMessages: envBool("FAJR_AI_GROUP_MESSAGES", true),
      provider: AI_PROVIDERS.includes(provider) ? provider : "deepseek",
      model: String(process.env.FAJR_AI_MODEL || "").trim().slice(0, 80),
      motivation: {
        enabled: envBool("FAJR_AI_MOTIVATION", true),
        times: normalizeMotivationTimes(String(process.env.FAJR_AI_MOTIVATION_TIMES || "").split(",").map((t) => t.trim())) || [...DEFAULT_MOTIVATION_TIMES],
        replyLimit: Math.min(50, Math.max(0, Math.trunc(envNumber("FAJR_AI_REPLY_DAILY_LIMIT", 12)))),
      },
    },
  };
}

function mergeSettings(base, over) {
  const out = JSON.parse(JSON.stringify(base));
  if (!over || typeof over !== "object") return out;
  for (const key of ["enabled", "autoWeekly", "autoMonthly"]) {
    if (typeof over[key] === "boolean") out[key] = over[key];
  }
  for (const key of ["campaignGroup", "adminGroup"]) {
    if (!Object.prototype.hasOwnProperty.call(over, key)) continue;
    if (over[key] === null || /^\d+(-\d+)?@g\.us$/.test(String(over[key]))) out[key] = over[key];
  }
  if (over.location && typeof over.location === "object") {
    const lat = Number(over.location.latitude);
    const lon = Number(over.location.longitude);
    if (inRange(lat, lon)) {
      out.location.latitude = lat;
      out.location.longitude = lon;
    }
    if (typeof over.location.name === "string" && over.location.name.trim()) {
      out.location.name = over.location.name.trim().slice(0, 120);
    }
  }
  if (Object.prototype.hasOwnProperty.call(METHODS, over.method)) out.method = Number(over.method);
  if (over.ai && typeof over.ai === "object") {
    if (typeof over.ai.enabled === "boolean") out.ai.enabled = over.ai.enabled;
    if (typeof over.ai.groupMessages === "boolean") out.ai.groupMessages = over.ai.groupMessages;
    if (AI_PROVIDERS.includes(over.ai.provider)) out.ai.provider = over.ai.provider;
    if (typeof over.ai.model === "string") out.ai.model = over.ai.model.trim().slice(0, 80);
    const m = over.ai.motivation;
    if (m && typeof m === "object") {
      if (typeof m.enabled === "boolean") out.ai.motivation.enabled = m.enabled;
      const times = normalizeMotivationTimes(m.times);
      if (times) out.ai.motivation.times = times;
      if (Number.isInteger(m.replyLimit) && m.replyLimit >= 0 && m.replyLimit <= 50) out.ai.motivation.replyLimit = m.replyLimit;
    }
  }
  return out;
}

function sanitizeSettingsFile(raw) {
  const base = raw && typeof raw === "object" ? raw : {};
  const overrides = base.overrides && typeof base.overrides === "object" ? base.overrides : {};
  const meta = base.meta && typeof base.meta === "object" ? base.meta : {};
  return {
    overrides: JSON.parse(JSON.stringify(overrides)),
    meta: {
      enabledAt: Number.isFinite(meta.enabledAt) ? meta.enabledAt : null,
      enabledBy: typeof meta.enabledBy === "string" ? meta.enabledBy : null,
      updatedAt: Number.isFinite(meta.updatedAt) ? meta.updatedAt : null,
    },
  };
}

function sanitizeParticipants(raw) {
  const base = raw && typeof raw === "object" ? raw : {};
  const members = base.members && typeof base.members === "object" ? base.members : {};
  const index = base.index && typeof base.index === "object" ? base.index : {};
  return { seq: Number.isInteger(base.seq) && base.seq >= 0 ? base.seq : 0, members, index };
}

function sanitizeRegistrations(raw) {
  const base = raw && typeof raw === "object" ? raw : {};
  const days = base.days && typeof base.days === "object" ? base.days : {};
  const clean = {};
  for (const [date, rows] of Object.entries(days)) {
    if (!isDateKey(date) || !rows || typeof rows !== "object") continue;
    clean[date] = rows;
  }
  return { days: clean };
}

function sanitizeTimes(raw) {
  const base = raw && typeof raw === "object" ? raw : {};
  const days = base.days && typeof base.days === "object" ? base.days : {};
  const clean = {};
  for (const [date, row] of Object.entries(days)) {
    if (!isDateKey(date) || !row || !isValidClock(row.fajr) || !isValidClock(row.sunrise)) continue;
    clean[date] = row;
  }
  return { days: clean };
}

function sanitizeState(raw) {
  const base = raw && typeof raw === "object" ? raw : {};
  return {
    days: base.days && typeof base.days === "object" ? base.days : {},
    aiLines: base.aiLines && typeof base.aiLines === "object" ? base.aiLines : {},
    aiJobs: base.aiJobs && typeof base.aiJobs === "object" ? base.aiJobs : {},
    notices: base.notices && typeof base.notices === "object" ? base.notices : {},
    motivation: sanitizeMotivation(base.motivation),
  };
}

export function sanitizeMotivation(raw) {
  const m = raw && typeof raw === "object" ? raw : {};
  const list = (v, max) => (Array.isArray(v) ? v.slice(-max) : []);
  return {
    jobs: m.jobs && typeof m.jobs === "object" ? m.jobs : {},
    sentIds: list(m.sentIds, 40).filter((x) => typeof x === "string"),
    history: list(m.history, 60),
    errors: list(m.errors, 40),
    replies: m.replies && typeof m.replies === "object" ? m.replies : {},
    handled: list(m.handled, 300).filter((x) => typeof x === "string"),
    failures: Number.isInteger(m.failures) && m.failures >= 0 ? m.failures : 0,
    halted: m.halted && typeof m.halted === "object" ? m.halted : null,
    lastSuccessAt: Number.isFinite(m.lastSuccessAt) ? m.lastSuccessAt : null,
    lastErrorAt: Number.isFinite(m.lastErrorAt) ? m.lastErrorAt : null,
  };
}

function sanitizeEntries(raw) {
  const base = raw && typeof raw === "object" ? raw : {};
  return { entries: Array.isArray(base.entries) ? base.entries : [] };
}

export function createFajrStores(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = (name) => path.join(dir, name);
  const settingsStore = createJsonStore(file("settings.json"), {
    defaults: { overrides: {}, meta: {} },
    sanitize: sanitizeSettingsFile,
    label: "fajr-settings",
  });
  const participants = createJsonStore(file("participants.json"), {
    defaults: { seq: 0, members: {}, index: {} },
    sanitize: sanitizeParticipants,
    label: "fajr-participants",
  });
  const registrations = createJsonStore(file("registrations.json"), {
    defaults: { days: {} },
    sanitize: sanitizeRegistrations,
    label: "fajr-registrations",
  });
  const times = createJsonStore(file("prayer-times.json"), {
    defaults: { days: {} },
    sanitize: sanitizeTimes,
    label: "fajr-times",
  });
  const state = createJsonStore(file("state.json"), {
    defaults: { days: {}, aiLines: {}, aiJobs: {}, notices: {}, motivation: sanitizeMotivation(null) },
    sanitize: sanitizeState,
    label: "fajr-state",
  });
  const reports = createJsonStore(file("reports.json"), {
    defaults: { entries: [] },
    sanitize: sanitizeEntries,
    label: "fajr-reports",
  });
  const adminLog = createJsonStore(file("admin-log.json"), {
    defaults: { entries: [] },
    sanitize: sanitizeEntries,
    label: "fajr-admin-log",
  });
  const aiLog = createJsonStore(file("ai-log.json"), {
    defaults: { entries: [] },
    sanitize: sanitizeEntries,
    label: "fajr-ai-log",
  });

  function getSettings() {
    const file = settingsStore.read();
    const merged = mergeSettings(envDefaults(), file.overrides);
    return { ...merged, enabledAt: file.meta.enabledAt, enabledBy: file.meta.enabledBy, updatedAt: file.meta.updatedAt };
  }

  function updateSettings(patch, { now = Date.now(), actor = null } = {}) {
    settingsStore.updateSync((draft) => {
      const o = draft.overrides;
      for (const key of ["enabled", "autoWeekly", "autoMonthly"]) {
        if (typeof patch[key] === "boolean") o[key] = patch[key];
      }
      for (const key of ["campaignGroup", "adminGroup"]) {
        if (Object.prototype.hasOwnProperty.call(patch, key)) o[key] = patch[key];
      }
      if (patch.location) o.location = { ...(o.location || {}), ...patch.location };
      if (Object.prototype.hasOwnProperty.call(patch, "method")) o.method = patch.method;
      if (patch.ai) {
        const { motivation, ...rest } = patch.ai;
        o.ai = { ...(o.ai || {}), ...rest };
        if (motivation) o.ai.motivation = { ...(o.ai.motivation || {}), ...motivation };
      }
      if (patch.enabled === true) {
        draft.meta.enabledAt = now;
        draft.meta.enabledBy = actor;
      }
      draft.meta.updatedAt = now;
    });
    return getSettings();
  }

  function resetSettings() {
    settingsStore.updateSync(() => ({ overrides: {}, meta: {} }));
    return getSettings();
  }

  function appendEntry(store, entry, max) {
    store.updateSync((draft) => {
      draft.entries.push(entry);
      if (draft.entries.length > max) draft.entries.splice(0, draft.entries.length - max);
    });
  }

  function backupTo(label) {
    const target = path.join(dir, "backups", label);
    fs.mkdirSync(target, { recursive: true });
    for (const name of fs.readdirSync(dir)) {
      const from = path.join(dir, name);
      if (fs.statSync(from).isFile() && name.endsWith(".json")) fs.copyFileSync(from, path.join(target, name));
    }
    return target;
  }

  return {
    dir,
    settingsStore,
    participants,
    registrations,
    times,
    state,
    reports,
    adminLog,
    aiLog,
    getSettings,
    updateSettings,
    resetSettings,
    appendAdminLog: (entry) => appendEntry(adminLog, entry, 500),
    appendAiLog: (entry) => appendEntry(aiLog, entry, 300),
    backupTo,
  };
}

export default { createFajrStores, DEFAULT_MOTIVATION_TIMES, normalizeMotivationTimes, sanitizeMotivation, METHODS, METHOD_NAMES_AR, AI_PROVIDERS, DEFAULT_LOCATION, envDefaults, inRange };
