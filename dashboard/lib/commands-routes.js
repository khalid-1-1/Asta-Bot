

import * as co from '../../core/commandOverrides.js';
import { PROTECTED_COMMANDS } from '../../core/protectedCommands.js';

class HttpError extends Error {
    constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

const MAX_BULK = 300;

export function createCommandsRoutes(deps) {
    const { sendJson, sendError, readJsonBody, requireCsrf, requirePermission, getSupervisor, auditLog, actionLimiter, mapAccountError, PERM } = deps;
    const sup = () => getSupervisor();
    const audit = (action, result, session, target = null) => auditLog.recordAudit({ action, result, admin: session.username, target });

    async function readBody(req, res, limit) {
        try { return await readJsonBody(req, limit); } catch (e) { sendError(res, 400, 'Invalid request body'); return undefined; }
    }

    async function mutate(session, action, build) {
        const catalog = await sup().getCommandCatalog();
        const list = catalog.map((c) => ({ pluginId: c.pluginId, base: c.raw }));
        const byId = new Map(catalog.map((c) => [c.pluginId, c]));
        return sup().saveCommandOverrides(async (before) => {
            const after = JSON.parse(JSON.stringify(before));
            await build({ after, before, catalog, byId });
            const problems = co.checkState(list, before, after);
            if (problems.length) throw new HttpError(409, problems[0], { problems });
            const entry = co.commit(before, after, { by: session.username, action });
            if (!entry) throw new HttpError(400, 'Nothing changed');
            return { after, entry };
        });
    }

    function warningsFor(byId, id, patch, before) {
        const c = byId.get(id);
        const out = [];
        if (!c) return out;
        if (patch.set?.names && !c.protected) {
            const dropped = c.effective.names.filter((n) => !patch.set.names.some((x) => x.toLowerCase() === n.toLowerCase()));
            if (dropped.length) out.push(`The old name(s) no longer work: ${dropped.join(', ')}`);
        }
        if (c.protected && patch.set?.level && ['owner', 'developer'].includes(patch.set.level) && c.base.names.some((n) => PROTECTED_COMMANDS.includes(n.toLowerCase()))) {
            out.push('This is a protected recovery command: with this level, users can no longer use it from WhatsApp');
        }
        return out;
    }

    const respond = (res, result, warnings = []) => sendJson(res, 200, { ok: true, change: co.summarizeEntry(result.entry), warnings, applied: result.applied });

    function fail(res, e, session, action) {
        if (e instanceof HttpError) {
            audit(action, 'failed', session, e.message.slice(0, 80));
            return sendJson(res, e.status, { ok: false, error: e.message, ...e.extra });
        }
        audit(action, 'failed', session, 'error');
        const mapped = mapAccountError(e, 'Could not save the change', 500);
        return sendError(res, mapped.status, mapped.message);
    }

    return async function handleCommands(req, res, pathname, { session, user }) {
        if (!pathname.startsWith('/api/commands')) return false;
        const method = req.method;

        if (pathname === '/api/commands' && method === 'GET') {
            if (!requirePermission(res, user, PERM.PLUGINS_VIEW, session, 'GET /api/commands')) return true;
            try {
                const stored = await sup().getCommandOverrides();
                let catalog = null;
                try { catalog = await sup().getCommandCatalog(); } catch (e) { catalog = null; }
                const data = stored.overrides;
                sendJson(res, 200, {
                    ok: true,
                    needsRunningBot: catalog === null,
                    catalog: catalog ? catalog.map(({ raw, ...row }) => row) : null,
                    categories: data.categories,
                    orphans: catalog ? co.findOrphans(data, catalog.map((c) => c.pluginId)) : [],
                    history: [...(data.history || [])].reverse().slice(0, 30).map(co.summarizeEntry),
                    updatedAt: data.updatedAt, updatedBy: data.updatedBy, fileError: stored.error,
                    levels: co.LEVELS, scopes: co.SCOPES,
                    canEdit: Boolean(user && deps.roleHasPermission(user.role, PERM.COMMANDS_MANAGE)),
                    protectedCommands: PROTECTED_COMMANDS,
                });
            } catch (e) {
                const mapped = mapAccountError(e, 'Failed to read the command list', 503);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === '/api/commands/export' && method === 'GET') {
            if (!requirePermission(res, user, PERM.PLUGINS_VIEW, session, 'GET /api/commands/export')) return true;
            const { overrides } = await sup().getCommandOverrides();
            sendJson(res, 200, { ok: true, exportedAt: new Date().toISOString(), plugins: overrides.plugins, categories: overrides.categories });
            return true;
        }

        if (method !== 'POST') return sendError(res, 404, 'Not found'), true;
        const action = { '/api/commands/update': 'command_update', '/api/commands/reset': 'command_reset', '/api/commands/bulk': 'command_bulk', '/api/commands/category': 'command_category', '/api/commands/import': 'command_import', '/api/commands/undo': 'command_undo' }[pathname];
        if (!action) return sendError(res, 404, 'Not found'), true;
        if (!requirePermission(res, user, PERM.COMMANDS_MANAGE, session, `POST ${pathname}`)) return true;
        if (!requireCsrf(req, res, session)) return true;
        if (!actionLimiter.check(session.username).allowed) return sendError(res, 429, 'Too many actions - please wait a moment and try again.'), true;
        const body = await readBody(req, res, action === 'command_import' ? co.MAX_IMPORT_BYTES + 32 * 1024 : undefined);
        if (body === undefined) return true;
        let warnings = [];

        try {
            let result;
            if (action === 'command_update') {
                const patch = co.validatePatch(body?.changes);
                if (!patch.ok) return sendJson(res, 400, { ok: false, error: 'Invalid changes', fields: patch.errors }), true;
                result = await mutate(session, action, ({ after, byId }) => {
                    const c = byId.get(body?.pluginId);
                    if (!c) throw new HttpError(404, 'Command not found');
                    warnings = warningsFor(byId, c.pluginId, patch);
                    const merged = co.mergeOverride(after.plugins[c.pluginId], patch, c.raw);
                    if (merged) after.plugins[c.pluginId] = merged; else delete after.plugins[c.pluginId];
                });
                audit(action, 'success', session, `${body.pluginId}: ${[...Object.keys(patch.set), ...patch.unset].join(',')}`);
            } else if (action === 'command_reset') {
                const fields = Array.isArray(body?.fields) ? body.fields : null;
                if (fields && !fields.every((f) => co.OVERRIDE_FIELDS.includes(f))) return sendError(res, 400, 'Unknown field'), true;
                result = await mutate(session, action, ({ after, byId }) => {
                    const c = byId.get(body?.pluginId) || (after.plugins[body?.pluginId] ? { pluginId: body.pluginId } : null);
                    if (!c) throw new HttpError(404, 'Command not found');
                    if (!fields) delete after.plugins[c.pluginId];
                    else {
                        const next = { ...(after.plugins[c.pluginId] || {}) };
                        for (const f of fields) delete next[f];
                        if (Object.keys(next).length) after.plugins[c.pluginId] = next; else delete after.plugins[c.pluginId];
                    }
                });
                audit(action, 'success', session, `${body.pluginId}: ${fields ? fields.join(',') : 'all'}`);
            } else if (action === 'command_bulk') {
                const ids = Array.isArray(body?.pluginIds) ? [...new Set(body.pluginIds)] : [];
                if (!ids.length || ids.length > MAX_BULK || !ids.every((i) => typeof i === 'string')) return sendError(res, 400, `pluginIds must list 1-${MAX_BULK} commands`), true;
                const patch = co.validatePatch(body?.changes, { allowed: co.BULK_FIELDS });
                if (!patch.ok) return sendJson(res, 400, { ok: false, error: 'Invalid changes', fields: patch.errors }), true;
                result = await mutate(session, action, ({ after, byId }) => {
                    for (const id of ids) {
                        const c = byId.get(id);
                        if (!c) throw new HttpError(404, 'Command not found');
                        const merged = co.mergeOverride(after.plugins[id], patch, c.raw);
                        if (merged) after.plugins[id] = merged; else delete after.plugins[id];
                        for (const w of warningsFor(byId, id, patch)) if (!warnings.includes(w)) warnings.push(w);
                    }
                });
                audit(action, 'success', session, `${ids.length} commands: ${[...Object.keys(patch.set), ...patch.unset].join(',')}`);
            } else if (action === 'command_category') {
                if (typeof body?.from !== 'string' || !body.from) return sendError(res, 400, 'from is required'), true;
                const to = body?.to === null || body?.to === '' || body?.to === undefined ? null : co.validateField('category', body.to);
                if (to && to.error) return sendJson(res, 400, { ok: false, error: to.error, fields: { to: to.error } }), true;
                result = await mutate(session, action, ({ after, catalog }) => {
                    const known = new Set(catalog.map((c) => c.raw.category).filter(Boolean));
                    if (!known.has(body.from) && !after.categories[body.from]) throw new HttpError(404, 'Category not found');
                    if (to === null || to.value === body.from) delete after.categories[body.from]; else after.categories[body.from] = to.value;
                });
                audit(action, 'success', session, `category rename`);
            } else if (action === 'command_import') {
                const text = typeof body?.data === 'string' ? body.data : JSON.stringify(body?.data ?? null);
                const parsed = co.parseImport(text);
                if (!parsed.ok) return sendError(res, 400, parsed.error), true;
                const mode = body?.mode === 'merge' ? 'merge' : 'replace';
                result = await mutate(session, action, ({ after }) => {
                    if (mode === 'replace') { after.plugins = parsed.data.plugins; after.categories = parsed.data.categories; }
                    else { after.plugins = { ...after.plugins, ...parsed.data.plugins }; after.categories = { ...after.categories, ...parsed.data.categories }; }
                });
                if (parsed.dropped) warnings.push(`${parsed.dropped} invalid entr${parsed.dropped === 1 ? 'y was' : 'ies were'} ignored`);
                audit(action, 'success', session, `${mode}: ${Object.keys(parsed.data.plugins).length} commands`);
            } else {
                if (typeof body?.id !== 'string') return sendError(res, 400, 'id is required'), true;
                result = await mutate(session, action, ({ after }) => {
                    const reverted = co.revertEntry(after, body.id);
                    if (!reverted) throw new HttpError(404, 'That change is no longer in the history');
                    after.plugins = reverted.plugins; after.categories = reverted.categories;
                });
                audit(action, 'success', session, body.id);
            }
            respond(res, result, warnings);
        } catch (e) {
            fail(res, e, session, action);
        }
        return true;
    };
}

export default { createCommandsRoutes };
