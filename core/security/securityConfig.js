/**
 * core/security/securityConfig.js
 * -----------------------------------------------------------------------
 * Settings of the protection system.
 *
 * One file PER ACCOUNT: <account data dir>/security.json. The data dir comes
 * from the running process (core/account/paths.js reads the env AccountContext
 * published), never from anything a chat user typed, so a user can only ever
 * reach the settings of the bot they actually run.
 *
 * Shape:
 *   defaults   - the account-wide settings
 *   groups     - optional per-group overrides of enabled/links/contacts/spam/repeat
 *
 * Everything is sanitized on read AND write: wrong types, out-of-range
 * numbers, junk domains and unknown keys fall back to safe values, so a
 * hand-edited file cannot disable a check by accident or crash the bot.
 *
 * Protection is OFF by default: installing this update changes nothing until
 * the bot's owner turns it on.
 */

import path from 'path';
import { createJsonStore } from '../jsonStore.js';
import { normalizeDomain } from './linkGuard.js';

export const SCHEMA_VERSION = 1;
export const MAX_LIST = 200;
export const MAX_TRUSTED = 100;

export const LINK_MODES = Object.freeze(['off', 'suspicious', 'all']);
export const CONTACT_MODES = Object.freeze(['off', 'block']);
export const SCOPES = Object.freeze(['active-groups', 'all-groups']);
export const EXEMPT_LEVELS = Object.freeze(['elite', 'owner', 'developer']);

export function defaultConfig() {
  return {
    version: SCHEMA_VERSION,
    enabled: false,
    scope: 'active-groups',
    notify: true,
    links: { mode: 'suspicious', blockInvites: false, allowDomains: [], blockDomains: [], threshold: 3 },
    contacts: { mode: 'off' },
    spam: { enabled: true, maxMessages: 8, windowSeconds: 10 },
    repeat: { enabled: true, maxRepeats: 4, windowSeconds: 60, minLength: 6 },
    commands: { enabled: true, maxPerWindow: 8, windowSeconds: 10, heavyNames: ['تحميل'], heavyMax: 2, heavyWindowSeconds: 60 },
    adminGuard: { enabled: true, massOps: true, massThreshold: 5, batchSize: 50, batchDelayMs: 1200, maxTargets: 1024, burstThreshold: 10 },
    punishments: { strikeWindowMinutes: 60, warnAt: 2, kickAt: 0 },
    exempt: { groupAdmins: true, minLevel: 'elite', trusted: [] },
    // enforceOn: apply the protection ALSO to these ranks (they are exempt by default).
    //   elite / owner / admins = true -> that rank is punished like a regular member.
    //   The developer and the "trusted" numbers are never affected.
    enforceOn: { elite: false, owner: false, admins: false },
    // lockChat: on ANY violation the bot's first action is to close the group chat
    // (admins-only messages), then it deletes / warns / kicks. reopen = open it again
    // when it is done (only if the bot is the one who closed it).
    lockChat: { enabled: true, reopen: true },
    groups: {},
  };
}

// ------------------------------------------------------------ sanitizers

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const oneOf = (v, list, d) => (list.includes(v) ? v : d);
function int(v, d, min, max) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!Number.isInteger(n)) return d;
  return Math.min(max, Math.max(min, n));
}

export function sanitizeDomainList(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const d = normalizeDomain(item);
    if (d && d.length <= 100 && !out.includes(d)) out.push(d);
    if (out.length >= MAX_LIST) break;
  }
  return out;
}

export function sanitizeTrusted(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const digits = String(item ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');
    if (digits.length >= 6 && digits.length <= 20 && !out.includes(digits)) out.push(digits);
    if (out.length >= MAX_TRUSTED) break;
  }
  return out;
}

function sanitizeNames(list, fallback) {
  if (!Array.isArray(list)) return fallback;
  const out = [];
  for (const n of list) {
    const s = String(n ?? '').trim().toLowerCase();
    if (s && s.length <= 32 && !/\s/.test(s) && !out.includes(s)) out.push(s);
    if (out.length >= 30) break;
  }
  return out;
}

function sanitizeLinks(raw, d) {
  const r = isObj(raw) ? raw : {};
  return {
    mode: oneOf(r.mode, LINK_MODES, d.mode),
    blockInvites: bool(r.blockInvites, d.blockInvites),
    allowDomains: 'allowDomains' in r ? sanitizeDomainList(r.allowDomains) : d.allowDomains,
    blockDomains: 'blockDomains' in r ? sanitizeDomainList(r.blockDomains) : d.blockDomains,
    threshold: int(r.threshold, d.threshold, 1, 10),
  };
}
function sanitizeContacts(raw, d) {
  const r = isObj(raw) ? raw : {};
  return { mode: oneOf(r.mode, CONTACT_MODES, d.mode) };
}
function sanitizeSpam(raw, d) {
  const r = isObj(raw) ? raw : {};
  return {
    enabled: bool(r.enabled, d.enabled),
    maxMessages: int(r.maxMessages, d.maxMessages, 2, 100),
    windowSeconds: int(r.windowSeconds, d.windowSeconds, 2, 600),
  };
}
function sanitizeRepeat(raw, d) {
  const r = isObj(raw) ? raw : {};
  return {
    enabled: bool(r.enabled, d.enabled),
    maxRepeats: int(r.maxRepeats, d.maxRepeats, 2, 50),
    windowSeconds: int(r.windowSeconds, d.windowSeconds, 5, 3600),
    minLength: int(r.minLength, d.minLength, 1, 100),
  };
}
function sanitizeCommands(raw, d) {
  const r = isObj(raw) ? raw : {};
  return {
    enabled: bool(r.enabled, d.enabled),
    maxPerWindow: int(r.maxPerWindow, d.maxPerWindow, 1, 100),
    windowSeconds: int(r.windowSeconds, d.windowSeconds, 2, 600),
    heavyNames: sanitizeNames(r.heavyNames, d.heavyNames),
    heavyMax: int(r.heavyMax, d.heavyMax, 1, 50),
    heavyWindowSeconds: int(r.heavyWindowSeconds, d.heavyWindowSeconds, 5, 3600),
  };
}
function sanitizeAdminGuard(raw, d) {
  const r = isObj(raw) ? raw : {};
  return {
    enabled: bool(r.enabled, d.enabled),
    massOps: bool(r.massOps, d.massOps),
    massThreshold: int(r.massThreshold, d.massThreshold, 1, 1024),
    batchSize: int(r.batchSize, d.batchSize, 1, 256),
    batchDelayMs: int(r.batchDelayMs, d.batchDelayMs, 0, 30_000),
    maxTargets: int(r.maxTargets, d.maxTargets, 1, 5000),
    burstThreshold: int(r.burstThreshold, d.burstThreshold, 2, 1000),
  };
}
function sanitizePunishments(raw, d) {
  const r = isObj(raw) ? raw : {};
  return {
    strikeWindowMinutes: int(r.strikeWindowMinutes, d.strikeWindowMinutes, 1, 1440),
    warnAt: int(r.warnAt, d.warnAt, 1, 20),
    kickAt: int(r.kickAt, d.kickAt, 0, 50), // 0 = never kick automatically
  };
}
function sanitizeExempt(raw, d) {
  const r = isObj(raw) ? raw : {};
  return {
    groupAdmins: bool(r.groupAdmins, d.groupAdmins),
    minLevel: oneOf(r.minLevel, EXEMPT_LEVELS, d.minLevel),
    trusted: 'trusted' in r ? sanitizeTrusted(r.trusted) : d.trusted,
  };
}

function sanitizeEnforceOn(raw, d) {
  const r = isObj(raw) ? raw : {};
  return {
    elite: bool(r.elite, d.elite),
    owner: bool(r.owner, d.owner),
    admins: bool(r.admins, d.admins),
  };
}
function sanitizeLockChat(raw, d) {
  const r = isObj(raw) ? raw : {};
  return { enabled: bool(r.enabled, d.enabled), reopen: bool(r.reopen, d.reopen) };
}

function sanitizeGroupOverride(raw) {
  const r = isObj(raw) ? raw : {};
  const d = defaultConfig();
  const out = {};
  if ('enabled' in r) out.enabled = bool(r.enabled, true);
  if (isObj(r.links)) out.links = sanitizeLinksPartial(r.links);
  if (isObj(r.contacts)) out.contacts = { mode: oneOf(r.contacts.mode, CONTACT_MODES, d.contacts.mode) };
  if (isObj(r.spam)) out.spam = pickPartial(r.spam, sanitizeSpam(r.spam, d.spam), ['enabled', 'maxMessages', 'windowSeconds']);
  if (isObj(r.repeat)) out.repeat = pickPartial(r.repeat, sanitizeRepeat(r.repeat, d.repeat), ['enabled', 'maxRepeats', 'windowSeconds', 'minLength']);
  return out;
}

/** Keeps only the keys the override actually set, with their sanitized values. */
function pickPartial(raw, sanitized, keys) {
  const out = {};
  for (const k of keys) if (k in raw) out[k] = sanitized[k];
  return out;
}
function sanitizeLinksPartial(raw) {
  return pickPartial(raw, sanitizeLinks(raw, defaultConfig().links), ['mode', 'blockInvites', 'allowDomains', 'blockDomains', 'threshold']);
}

export function sanitizeConfig(raw) {
  const d = defaultConfig();
  const r = isObj(raw) ? raw : {};
  const groups = {};
  if (isObj(r.groups)) {
    for (const [jid, ov] of Object.entries(r.groups)) {
      if (/^[\w.-]+@g\.us$/.test(jid) && Object.keys(groups).length < 500) groups[jid] = sanitizeGroupOverride(ov);
    }
  }
  return {
    version: SCHEMA_VERSION,
    enabled: bool(r.enabled, d.enabled),
    scope: oneOf(r.scope, SCOPES, d.scope),
    notify: bool(r.notify, d.notify),
    links: sanitizeLinks(r.links, d.links),
    contacts: sanitizeContacts(r.contacts, d.contacts),
    spam: sanitizeSpam(r.spam, d.spam),
    repeat: sanitizeRepeat(r.repeat, d.repeat),
    commands: sanitizeCommands(r.commands, d.commands),
    adminGuard: sanitizeAdminGuard(r.adminGuard, d.adminGuard),
    punishments: sanitizePunishments(r.punishments, d.punishments),
    exempt: sanitizeExempt(r.exempt, d.exempt),
    enforceOn: sanitizeEnforceOn(r.enforceOn, d.enforceOn),
    lockChat: sanitizeLockChat(r.lockChat, d.lockChat),
    groups,
  };
}

/** Account defaults overlaid with one group's overrides (arrays are replaced, never merged). */
export function resolveSettings(config, groupJid) {
  const base = config || defaultConfig();
  const ov = (groupJid && base.groups?.[groupJid]) || {};
  return {
    ...base,
    enabled: base.enabled && ov.enabled !== false,
    links: { ...base.links, ...(ov.links || {}) },
    contacts: { ...base.contacts, ...(ov.contacts || {}) },
    spam: { ...base.spam, ...(ov.spam || {}) },
    repeat: { ...base.repeat, ...(ov.repeat || {}) },
  };
}

export const SECURITY_FILE = 'security.json';

export function createSecurityStore(dataDir) {
  if (!dataDir) throw new Error('createSecurityStore: dataDir is required');
  return createJsonStore(path.join(dataDir, SECURITY_FILE), {
    defaults: defaultConfig(),
    sanitize: sanitizeConfig,
    label: SECURITY_FILE,
  });
}

export default { defaultConfig, sanitizeConfig, resolveSettings, createSecurityStore };
