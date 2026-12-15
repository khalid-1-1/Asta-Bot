import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { isProtectedPlugin } from './protectedCommands.js';

export const LEVELS = Object.freeze(['public', 'elite', 'owner', 'developer']);
export const SCOPES = Object.freeze(['both', 'group', 'private']);
export const OVERRIDE_FIELDS = Object.freeze(['names', 'category', 'description', 'usage', 'level', 'scope', 'cooldownMs', 'hidden']);
export const BULK_FIELDS = Object.freeze(['level', 'scope', 'category', 'hidden', 'cooldownMs']);

export const MAX_NAMES = 8;
export const MAX_HISTORY = 100;
export const BACKUPS_KEPT = 20;
export const MAX_IMPORT_BYTES = 500_000;
const NAME_RE = /^[^\s\p{C}]{1,32}$/u;
const CATEGORY_MAX = 40;
const TEXT_MAX = 400;
const COOLDOWN_MAX = 3_600_000;
const FILE_VERSION = 1;

export const emptyOverrides = () => ({ version: FILE_VERSION, updatedAt: null, updatedBy: null, plugins: {}, categories: {}, history: [] });

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const cleanText = (v) => String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '').trim();

function parseNames(value) {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,،\n]/) : null;
    if (!list) return { error: 'names must be a list' };
    const out = [];
    for (const raw of list) {
        if (typeof raw !== 'string') return { error: 'every name must be text' };
        const n = raw.trim();
        if (!n) continue;
        if (!NAME_RE.test(n)) return { error: `"${n.slice(0, 20)}" is not a valid name (1-32 visible characters, no spaces)` };
        if (!out.some((x) => x.toLowerCase() === n.toLowerCase())) out.push(n);
    }
    if (out.length < 1) return { error: 'a command needs at least one name' };
    if (out.length > MAX_NAMES) return { error: `at most ${MAX_NAMES} names (name + aliases)` };
    return { value: out };
}

/** Validates ONE field value. Returns { value } or { error }. `null` is handled by the caller (= reset). */
export function validateField(field, value) {
    switch (field) {
        case 'names': return parseNames(value);
        case 'category': {
            if (typeof value !== 'string') return { error: 'category must be text' };
            const v = cleanText(value);
            if (!v || v.length > CATEGORY_MAX) return { error: `category must be 1-${CATEGORY_MAX} characters` };
            return { value: v };
        }
        case 'description':
        case 'usage': {
            if (typeof value !== 'string') return { error: `${field} must be text` };
            const v = cleanText(value);
            if (v.length > TEXT_MAX) return { error: `${field} must be at most ${TEXT_MAX} characters` };
            return { value: v };
        }
        case 'level': return LEVELS.includes(value) ? { value } : { error: `level must be one of: ${LEVELS.join(', ')}` };
        case 'scope': return SCOPES.includes(value) ? { value } : { error: `scope must be one of: ${SCOPES.join(', ')}` };
        case 'cooldownMs': {
            const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
            if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > COOLDOWN_MAX) return { error: `cooldownMs must be a whole number between 0 and ${COOLDOWN_MAX}` };
            return { value: n };
        }
        case 'hidden': return typeof value === 'boolean' ? { value } : { error: 'hidden must be true or false' };
        default: return { error: 'unknown field' };
    }
}

/**
 * Validates a patch { field: value | null }. `null` = reset that field to what the plugin file says.
 * @returns {{ ok: true, set: object, unset: string[] } | { ok: false, errors: Record<string,string> }}
 */
export function validatePatch(patch, { allowed = OVERRIDE_FIELDS } = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, errors: { _: 'changes must be an object' } };
    const errors = {}, set = {}, unset = [];
    for (const [field, value] of Object.entries(patch)) {
        if (!allowed.includes(field)) { errors[field] = 'unknown or not editable here'; continue; }
        if (value === null) { unset.push(field); continue; }
        const r = validateField(field, value);
        if (r.error) errors[field] = r.error; else set[field] = r.value;
    }
    if (Object.keys(errors).length) return { ok: false, errors };
    if (!Object.keys(set).length && !unset.length) return { ok: false, errors: { _: 'nothing to change' } };
    return { ok: true, set, unset };
}

// ---------------------------------------------------------------------------
// Base metadata (what the plugin FILE says) and effective metadata (after overrides)
// ---------------------------------------------------------------------------

const norm = (s) => String(s).trim().toLowerCase();

/** The level a set of legacy flags means (the same order handlers/permissions.js canExecute() evaluates them). */
export function deriveLevel(m) {
    if (m.dev === 'on') return 'developer';
    const rl = m.requiredLevel ? String(m.requiredLevel).trim().toLowerCase().replace(/[-\s]/g, '') : '';
    if (rl === 'developer') return 'developer';
    if (rl === 'owner') return 'owner';
    if (rl === 'elite') return 'elite';
    if (rl === 'user' || rl === 'public') return 'public';
    if (m.elite === 'on') return 'elite';
    return 'public';
}

export const deriveScope = (m) => (m.group === true ? 'group' : m.prv === true ? 'private' : 'both');

/** Snapshot of the metadata a handler was loaded with. */
export function snapshotBase(handler, names) {
    return {
        names: [...names],
        category: handler.category ?? null,
        description: handler.description ?? null,
        usage: handler.usage ?? null,
        requiredLevel: handler.requiredLevel ?? null,
        dev: handler.dev ?? null, elite: handler.elite ?? null, lock: handler.lock ?? null,
        group: handler.group ?? null, prv: handler.prv ?? null,
        cooldown: typeof handler.cooldown === 'number' ? handler.cooldown : null,
        hidden: handler.hidden === true,
    };
}

/** The final metadata of one command for a given override + category map. */
export function computeEffective(base, ov = null, categories = {}, { pluginId = '' } = {}) {
    const o = ov || {};
    let names = o.names ? [...o.names] : [...base.names];
    // Protected commands can never lose their original names (even if a hand-edited file says so).
    if (pluginId && isProtectedPlugin(pluginId, base.names)) {
        for (const orig of base.names) if (!names.some((n) => norm(n) === norm(orig))) names.push(orig);
    }
    const flags = { requiredLevel: base.requiredLevel, dev: base.dev, elite: base.elite, lock: base.lock };
    if (o.level) {
        flags.requiredLevel = o.level === 'public' ? 'user' : o.level;
        flags.dev = o.level === 'developer' ? 'on' : 'off';
        flags.elite = 'off';
        flags.lock = 'off'; // an explicit level replaces the old "lock" behaviour
    }
    const scopeFlags = o.scope ? { group: o.scope === 'group', prv: o.scope === 'private' } : { group: base.group, prv: base.prv };
    return {
        names,
        category: o.category ?? categories[base.category] ?? base.category,
        description: 'description' in o ? o.description : base.description,
        usage: 'usage' in o ? o.usage : base.usage,
        ...flags, ...scopeFlags,
        cooldown: 'cooldownMs' in o ? o.cooldownMs : base.cooldown,
        hidden: 'hidden' in o ? o.hidden : base.hidden,
    };
}

/** The plain, display-friendly description of a metadata set. */
export function describe(m) {
    return {
        names: m.names, category: m.category ?? null, description: m.description ?? '', usage: m.usage ?? '',
        level: deriveLevel(m), scope: deriveScope(m),
        cooldownMs: typeof m.cooldown === 'number' ? m.cooldown : null,
        hidden: m.hidden === true, locked: m.lock === 'on',
    };
}

const setOrDelete = (obj, key, value) => { if (value === null || value === undefined) delete obj[key]; else obj[key] = value; };

/**
 * Applies the overrides to a freshly loaded handler (called by handlers/plugins.js).
 * Idempotent: it always starts from the handler's ORIGINAL metadata (kept in
 * handler.__base), so applying a changed override set again is safe.
 * @returns {string[]} the names this handler must be registered under
 */
export function applyToHandler(handler, baseNames, data) {
    if (!handler.__base) Object.defineProperty(handler, '__base', { value: snapshotBase(handler, baseNames), enumerable: false, writable: true });
    const base = handler.__base;
    const eff = computeEffective(base, data?.plugins?.[handler.pluginId] || null, data?.categories || {}, { pluginId: handler.pluginId });
    handler.command = eff.names;
    setOrDelete(handler, 'category', eff.category);
    setOrDelete(handler, 'description', eff.description);
    setOrDelete(handler, 'usage', eff.usage);
    setOrDelete(handler, 'requiredLevel', eff.requiredLevel);
    setOrDelete(handler, 'dev', eff.dev);
    setOrDelete(handler, 'elite', eff.elite);
    setOrDelete(handler, 'lock', eff.lock);
    setOrDelete(handler, 'group', eff.group);
    setOrDelete(handler, 'prv', eff.prv);
    setOrDelete(handler, 'cooldown', eff.cooldown);
    if (eff.hidden) handler.hidden = true; else if (base.hidden) handler.hidden = false; else delete handler.hidden;
    return eff.names;
}

const folderOf = (pluginId) => (String(pluginId).includes('/') ? String(pluginId).split('/')[0] : '');

/** One row per plugin for the Dashboard: what the file says, what it is now, and the override. */
export function buildCatalog(handlers, data) {
    return handlers.map((h) => {
        const base = h.__base || snapshotBase(h, Array.isArray(h.command) ? h.command : [h.command].filter(Boolean));
        const ov = data?.plugins?.[h.pluginId] || null;
        const effective = describe({ ...base, ...computeEffectiveFlat(h) });
        return {
            pluginId: h.pluginId, folder: folderOf(h.pluginId),
            raw: base, base: describe(base), effective, override: ov,
            modified: Boolean(ov && Object.keys(ov).length) || Boolean(base.category !== null && data?.categories?.[base.category]),
            protected: isProtectedPlugin(h.pluginId, [...base.names, ...effective.names]),
        };
    }).sort((a, b) => a.pluginId.localeCompare(b.pluginId));
}

/** What the handler currently holds (after applyToHandler). */
function computeEffectiveFlat(h) {
    return {
        names: Array.isArray(h.command) ? h.command : [h.command].filter(Boolean),
        category: h.category ?? null, description: h.description ?? null, usage: h.usage ?? null,
        requiredLevel: h.requiredLevel ?? null, dev: h.dev ?? null, elite: h.elite ?? null, lock: h.lock ?? null,
        group: h.group ?? null, prv: h.prv ?? null, cooldown: typeof h.cooldown === 'number' ? h.cooldown : null, hidden: h.hidden === true,
    };
}

// ---------------------------------------------------------------------------
// Editing overrides
// ---------------------------------------------------------------------------

/** True if `value` (for `field`) is exactly what the plugin file already says - then no override is needed. */
function equalsBase(field, value, base) {
    switch (field) {
        case 'names': return value.length === base.names.length && value.every((n, i) => n === base.names[i]);
        case 'category': return value === base.category;
        case 'description': return value === (base.description ?? '');
        case 'usage': return value === (base.usage ?? '');
        case 'level': return deriveLevel(base) === value && base.lock !== 'on' && !(base.dev === 'on' && value !== 'developer');
        case 'scope': return deriveScope(base) === value;
        case 'cooldownMs': return value === base.cooldown;
        case 'hidden': return value === (base.hidden === true);
        default: return false;
    }
}

/** Applies a validated patch to one plugin's override; returns the new override, or null if nothing is left. */
export function mergeOverride(existing, patch, base) {
    const next = { ...(existing || {}) };
    for (const f of patch.unset || []) delete next[f];
    for (const [f, v] of Object.entries(patch.set || {})) {
        if (base && equalsBase(f, v, base)) delete next[f]; else next[f] = v;
    }
    return Object.keys(next).length ? next : null;
}

/** Every effective name (lower-cased) -> list of plugin ids that use it, for the whole catalog under `data`. */
export function effectiveNameOwners(baseList, data) {
    const owners = new Map();
    for (const { pluginId, base } of baseList) {
        const eff = computeEffective(base, data.plugins?.[pluginId] || null, data.categories || {}, { pluginId });
        for (const n of eff.names) { const k = norm(n); if (!owners.has(k)) owners.set(k, []); if (!owners.get(k).includes(pluginId)) owners.get(k).push(pluginId); }
    }
    return owners;
}

/**
 * Whole-state check after ANY edit: the NEW duplicates it introduced (a name/alias used by two
 * different commands) and the protected commands that lost an original name. Pre-existing
 * duplicates in the plugin files themselves are not blamed on the edit.
 * @param {Array<{pluginId:string, base:object}>} baseList
 */
export function checkState(baseList, before, after) {
    const dupsBefore = new Set([...effectiveNameOwners(baseList, before)].filter(([, ids]) => ids.length > 1).map(([n]) => n));
    const conflicts = [];
    for (const [name, ids] of effectiveNameOwners(baseList, after)) {
        if (ids.length > 1 && !dupsBefore.has(name)) conflicts.push({ name, plugins: ids });
    }
    const problems = [];
    for (const c of conflicts) problems.push(`"${c.name}" would be used by more than one command (${c.plugins.join(' / ')})`);
    for (const { pluginId, base } of baseList) {
        const o = after.plugins?.[pluginId]?.names;
        if (o && isProtectedPlugin(pluginId, base.names) && !base.names.every((n) => o.some((x) => norm(x) === norm(n)))) {
            problems.push(`${pluginId} is protected: its original name(s) (${base.names.join(', ')}) must stay as a name or alias`);
        }
    }
    return problems;
}

/** Ids that have an override but no plugin file any more (the file was removed/renamed). */
export const findOrphans = (data, catalogIds) => Object.keys(data.plugins || {}).filter((id) => !catalogIds.includes(id));

// ---------------------------------------------------------------------------
// Normalizing stored / imported data
// ---------------------------------------------------------------------------

function normalizeOverrideEntry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    for (const f of OVERRIDE_FIELDS) {
        if (!(f in raw) || raw[f] === null) continue;
        const r = validateField(f, raw[f]);
        if (!r.error) out[f] = r.value;
    }
    return Object.keys(out).length ? out : null;
}

const validId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 200 && !/[\u0000-\u001F]/.test(id) && !id.includes('..');

/** Coerces anything (a hand-edited or corrupt file, an import) into a valid overrides object; invalid parts are dropped. */
export function normalizeData(raw) {
    const out = emptyOverrides();
    if (!raw || typeof raw !== 'object') return out;
    if (typeof raw.updatedAt === 'string') out.updatedAt = raw.updatedAt;
    if (typeof raw.updatedBy === 'string') out.updatedBy = raw.updatedBy.slice(0, 64);
    for (const [id, entry] of Object.entries(raw.plugins && typeof raw.plugins === 'object' ? raw.plugins : {})) {
        if (!validId(id)) continue;
        const e = normalizeOverrideEntry(entry);
        if (e) out.plugins[id] = e;
    }
    for (const [from, to] of Object.entries(raw.categories && typeof raw.categories === 'object' ? raw.categories : {})) {
        if (!validId(from) || typeof to !== 'string') continue;
        const r = validateField('category', to);
        if (!r.error) out.categories[from] = r.value;
    }
    if (Array.isArray(raw.history)) out.history = raw.history.filter((h) => h && typeof h.id === 'string' && Array.isArray(h.changes)).slice(-MAX_HISTORY);
    return out;
}

/** Validates an imported document (size/shape); returns { ok, data } - never throws. */
export function parseImport(text) {
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_IMPORT_BYTES) return { ok: false, error: 'the file is too large or not text' };
    let raw;
    try { raw = JSON.parse(text); } catch (e) { return { ok: false, error: 'the file is not valid JSON' }; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (!raw.plugins && !raw.categories)) return { ok: false, error: 'this is not a command-overrides file' };
    const data = normalizeData({ plugins: raw.plugins, categories: raw.categories });
    return { ok: true, data, dropped: (Object.keys(raw.plugins || {}).length - Object.keys(data.plugins).length) + (Object.keys(raw.categories || {}).length - Object.keys(data.categories).length) };
}

// ---------------------------------------------------------------------------
// History + undo
// ---------------------------------------------------------------------------

const clone = (v) => (v === null || v === undefined ? null : JSON.parse(JSON.stringify(v)));
const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Computes the changes between two override sets (per plugin and per category), so a history entry
 * can be written and later undone.
 */
export function diffData(before, after) {
    const changes = [];
    for (const id of new Set([...Object.keys(before.plugins || {}), ...Object.keys(after.plugins || {})])) {
        const b = before.plugins?.[id] ?? null, a = after.plugins?.[id] ?? null;
        if (!sameJson(a, b)) changes.push({ type: 'plugin', id, before: clone(b), after: clone(a) });
    }
    for (const name of new Set([...Object.keys(before.categories || {}), ...Object.keys(after.categories || {})])) {
        const b = before.categories?.[name] ?? null, a = after.categories?.[name] ?? null;
        if (a !== b) changes.push({ type: 'category', id: name, before: b, after: a });
    }
    return changes;
}

/** Records one history entry (if anything changed) and stamps who/when. Returns the entry or null. */
export function commit(before, after, { by, action }) {
    const changes = diffData(before, after);
    after.updatedAt = new Date().toISOString();
    after.updatedBy = by || null;
    if (!changes.length) return null;
    const entry = { id: `h_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`, at: after.updatedAt, by: by || null, action, changes };
    after.history = [...(before.history || []), entry].slice(-MAX_HISTORY);
    return entry;
}

/** Returns a copy of `data` with the given history entry reverted (or null if it does not exist). */
export function revertEntry(data, entryId) {
    const entry = (data.history || []).find((h) => h.id === entryId);
    if (!entry) return null;
    const next = clone(data);
    for (const c of entry.changes) {
        if (c.type === 'plugin') { if (c.before === null) delete next.plugins[c.id]; else next.plugins[c.id] = clone(c.before); }
        else if (c.type === 'category') { if (c.before === null) delete next.categories[c.id]; else next.categories[c.id] = c.before; }
    }
    return next;
}

/** A short, human summary of a history entry (no long texts). */
export function summarizeEntry(entry) {
    const fields = new Set();
    for (const c of entry.changes) {
        if (c.type === 'category') { fields.add('category-rename'); continue; }
        for (const f of OVERRIDE_FIELDS) if (!sameJson(c.before?.[f], c.after?.[f])) fields.add(f);
    }
    return { id: entry.id, at: entry.at, by: entry.by, action: entry.action, targets: entry.changes.map((c) => c.id).slice(0, 5), targetCount: entry.changes.length, fields: [...fields] };
}

// ---------------------------------------------------------------------------
// Storage (database/command-overrides.json) - atomic write, rotating backups
// ---------------------------------------------------------------------------

export const overridesPath = (root) => path.join(root, 'database', 'command-overrides.json');

/** Reads the overrides; a missing file is empty overrides; a corrupt one is reported and treated as empty. */
export function readOverrides(root) {
    const file = overridesPath(root);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { overrides: emptyOverrides(), error: null }; }
    try { return { overrides: normalizeData(JSON.parse(text)), error: null }; }
    catch (e) { return { overrides: emptyOverrides(), error: 'command-overrides.json is not valid JSON - ignored' }; }
}

/** Copies the current file to database/backups/ (keeps the newest BACKUPS_KEPT). */
export function backupOverrides(root) {
    const file = overridesPath(root);
    if (!fs.existsSync(file)) return null;
    const dir = path.join(root, 'database', 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `command-overrides-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(2).toString('hex')}.json`);
    fs.copyFileSync(file, dest);
    const old = fs.readdirSync(dir).filter((f) => /^command-overrides-.*\.json$/.test(f)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - BACKUPS_KEPT))) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* ignore */ } }
    return dest;
}

/** Atomic write (temp file + rename): a crash can never leave a half-written file. */
export function writeOverrides(root, data) {
    const file = overridesPath(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

export default {
    LEVELS, SCOPES, OVERRIDE_FIELDS, BULK_FIELDS, emptyOverrides, validateField, validatePatch, deriveLevel, deriveScope, snapshotBase, computeEffective,
    describe, applyToHandler, buildCatalog, mergeOverride, effectiveNameOwners, checkState, findOrphans, normalizeData, parseImport, diffData, commit,
    revertEntry, summarizeEntry, overridesPath, readOverrides, backupOverrides, writeOverrides,
};
