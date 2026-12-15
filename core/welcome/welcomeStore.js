/**
 * core/welcome/welcomeStore.js
 * -----------------------------------------------------------------------
 * Data layer of the two SEPARATE features:
 *
 *   الترحيب   (welcome)    - the greeting card sent when a member joins
 *   الاستقبال (reception)  - the registration-form message sent when a
 *                            member joins (the "عبي الإستمارة" card; this is
 *                            what main.js already sent from welcomeGroups.json
 *                            and what plugins/النقابات/form.js toggled)
 *
 * They have independent on/off switches and independent texts; neither one
 * reads or writes the other's state.
 *
 * Storage (all inside THIS account's data dir, never a shared file):
 *   welcome.json            { "<group>@g.us": true }      welcome ON flags     (unchanged format)
 *   welcomeGroups.json      { "<group>@g.us": true }      reception ON flags   (unchanged format)
 *   welcome-messages.json   custom texts (new file, created on first edit):
 *       { version:1,
 *         welcome:   { default: string|null, groups: { "<group>@g.us": string } },
 *         reception: { default: string|null, groups: { ... } } }
 *
 * No migration is needed: the ON/OFF files keep their exact format (so an old
 * main.js or a rollback still understands them) and the new file only exists
 * once somebody customizes a text. Nothing is ever deleted.
 *
 * Message resolution for a group:  group text > account default text > built-in text.
 */

import path from 'path';
import { createJsonStore } from '../jsonStore.js';
import { DEFAULT_RECEPTION_TEMPLATE, DEFAULT_WELCOME_TEMPLATE } from './defaultTemplates.js';

export const KINDS = Object.freeze(['welcome', 'reception']);
export const VARIABLES = Object.freeze({
  user: 'منشن العضو (واتساب بيعرضه باسمه، مش بالرقم)',
  name: 'اسم العضو لو متاح، وإلا نفس المنشن',
  group: 'اسم الجروب',
  count: 'عدد الأعضاء الحالي في الجروب',
});
export const MAX_TEMPLATE_LENGTH = 1000;
export const MAX_GROUP_TEXTS = 500;

const FLAG_FILES = { welcome: 'welcome.json', reception: 'welcomeGroups.json' };
const MESSAGES_FILE = 'welcome-messages.json';
const BUILT_IN = { welcome: DEFAULT_WELCOME_TEMPLATE, reception: DEFAULT_RECEPTION_TEMPLATE };
const GROUP_JID = /^[\w.-]+@g\.us$/;

const isPlainObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

// -------------------------------------------------------------- templates

/** Strips control / direction-override characters but keeps line breaks. */
function cleanText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim();
}

/**
 * Validates an owner-written template.
 * @returns {{ok:true, text:string}|{ok:false, error:string}}
 */
export function validateTemplate(input) {
  const text = cleanText(input);
  if (!text) return { ok: false, error: 'النص فاضي.' };
  if (text.length > MAX_TEMPLATE_LENGTH) return { ok: false, error: `النص طويل (الحد ${MAX_TEMPLATE_LENGTH} حرف).` };
  const unknown = [...new Set([...text.matchAll(/\{([^{}\s]+)\}/g)].map((m) => m[1]).filter((v) => !(v in VARIABLES)))];
  if (unknown.length) {
    return { ok: false, error: `متغيرات غير معروفة: ${unknown.map((v) => `{${v}}`).join(' ')}\nالمتاح: ${Object.keys(VARIABLES).map((v) => `{${v}}`).join(' ')}` };
  }
  return { ok: true, text };
}

/** Single-pass substitution: a value that itself contains "{user}" is NOT expanded again. */
export function renderTemplate(template, values) {
  return String(template).replace(/\{(user|name|group|count)\}/g, (_, key) => String(values?.[key] ?? ''));
}

export function usesVariable(template, name) {
  return new RegExp(`\\{${name}\\}`).test(String(template));
}

// ------------------------------------------------------------------ stores

function sanitizeFlags(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = v;
  }
  return out;
}

function emptyMessages() {
  return { version: 1, welcome: { default: null, groups: {} }, reception: { default: null, groups: {} } };
}

function sanitizeMessages(raw) {
  const out = emptyMessages();
  if (!isPlainObject(raw)) return out;
  for (const kind of KINDS) {
    const section = raw[kind];
    if (!isPlainObject(section)) continue;
    if (typeof section.default === 'string') {
      const v = validateTemplate(section.default);
      if (v.ok) out[kind].default = v.text;
    }
    if (isPlainObject(section.groups)) {
      for (const [jid, text] of Object.entries(section.groups)) {
        if (!GROUP_JID.test(jid) || typeof text !== 'string') continue;
        const v = validateTemplate(text);
        if (v.ok && Object.keys(out[kind].groups).length < MAX_GROUP_TEXTS) out[kind].groups[jid] = v.text;
      }
    }
  }
  return out;
}

export function createWelcomeStore(dataDir) {
  if (!dataDir) throw new Error('createWelcomeStore: dataDir is required');
  const flagStores = {};
  for (const kind of KINDS) {
    flagStores[kind] = createJsonStore(path.join(dataDir, FLAG_FILES[kind]), { defaults: {}, sanitize: sanitizeFlags, label: FLAG_FILES[kind] });
  }
  const messages = createJsonStore(path.join(dataDir, MESSAGES_FILE), { defaults: emptyMessages(), sanitize: sanitizeMessages, label: MESSAGES_FILE });

  const assertKind = (kind) => { if (!KINDS.includes(kind)) throw new Error(`unknown kind: ${kind}`); };

  return {
    isEnabled(kind, groupJid) { assertKind(kind); return Boolean(flagStores[kind].read()[groupJid]); },

    /** Sets or toggles one feature for one group; the other feature is never touched. Returns the new state. */
    setEnabled(kind, groupJid, enabled) {
      assertKind(kind);
      let state = false;
      flagStores[kind].updateSync((d) => {
        state = enabled === undefined ? !d[groupJid] : Boolean(enabled);
        if (state) d[groupJid] = true; else delete d[groupJid];
      });
      return state;
    },

    /** The text that would be sent for this group, and where it comes from. */
    resolve(kind, groupJid) {
      assertKind(kind);
      const m = messages.read()[kind];
      if (groupJid && m.groups[groupJid]) return { text: m.groups[groupJid], source: 'group' };
      if (m.default) return { text: m.default, source: 'account' };
      return { text: BUILT_IN[kind], source: 'builtin' };
    },

    /** scope: a group jid (that group only) or null (the account default). Text must already be validated. */
    setText(kind, groupJid, text) {
      assertKind(kind);
      messages.updateSync((d) => {
        if (groupJid) d[kind].groups[groupJid] = text; else d[kind].default = text;
      });
    },

    /** Restores the built-in/account text: removes the custom one for that scope. */
    resetText(kind, groupJid) {
      assertKind(kind);
      messages.updateSync((d) => {
        if (groupJid) delete d[kind].groups[groupJid]; else d[kind].default = null;
      });
    },

    builtIn(kind) { assertKind(kind); return BUILT_IN[kind]; },
    files: { flags: FLAG_FILES, messages: MESSAGES_FILE },
  };
}

export default { createWelcomeStore, validateTemplate, renderTemplate, usesVariable, VARIABLES, KINDS };
