

import { USER_MODES, MAX_PREFIX_LENGTH, validateSettingsPatch } from "../../core/account/accountSettings.js";
import { toPublicAccountView, createWorkerContext } from "./worker-context.js";
import { createReport, ReportError } from "./reports-store.js";
import { createActionRateLimiter } from "./rate-limit.js";
import { IdentityError, identityOptions, decodeAvatarPayload } from "./bot-identity.js";
import { isPrimaryBotUser, bindPrimaryBotUser, isPrimaryBotAccountId, PRIMARY_ACCOUNT_ID } from "./primary-bot.js";
import { isResponsibleRole } from "./roles.js";

const reportLimiter = createActionRateLimiter({ windowMs: 10 * 60_000, maxActions: 5 });
const avatarLimiter = createActionRateLimiter({ windowMs: 10 * 60_000, maxActions: 12 });
const AVATAR_BODY_LIMIT = 820 * 1024;

const PHONE_RE = /^[0-9]{8,15}$/;

export function createMyRoutes(deps) {
    const {
        sendJson, sendError, readJsonBody, requireCsrf, getSupervisor, mapAccountError,
        auditLog, notifications, authStore, sessionStore, provisioner,
        actionLimiter, pairLimiter, settingsLimiter, deleteLimiter,
        readLogPage, redactLogEntries, LOG_CATEGORIES, logsPageSize,
        buildClearCookie, isHttps, getDevelopers, identityStore,
    } = deps;

    const audit = (action, result, session, target = null) =>
        auditLog.recordAudit({ action, result, admin: session.username, target });

    function toUserBotView(account) {
        const pub = toPublicAccountView(account);
        const w = pub.worker;
        return {
            running: pub.summary.processStatus === "running" || pub.summary.processStatus === "starting",
            processStatus: pub.summary.processStatus,
            connectionStatus: pub.summary.connectionStatus,
            health: pub.summary.health,
            linked: Boolean(pub.lastConnectedAt) || pub.summary.connectionStatus === "connected",
            pairing: w?.pairing ? { state: w.pairing.state, phoneNumberMasked: w.pairing.phoneNumberMasked || null, code: w.pairing.code || null, error: w.pairing.error ? "Pairing failed - please try again" : null } : { state: "idle", phoneNumberMasked: null, code: null, error: null },
            lastConnectedAt: pub.lastConnectedAt || null,
            createdAt: pub.createdAt || null,
            restartCount: w?.restartCount || 0,
        };
    }

    const identityView = (accountId) => {
        const view = identityStore ? identityStore.peek(accountId) : null;
        if (!view) return null;
        return { ...view, avatarUrl: view.hasAvatar ? `/api/my/identity/avatar?v=${view.avatarVersion}` : null };
    };

    const sendIdentityError = (res, e, fallback) => {
        if (e instanceof IdentityError) {
            const status = e.code === "invalid" ? 400 : e.code === "bad_account" ? 404 : 400;
            if (e.fields) return sendJson(res, status, { ok: false, error: e.message, fields: e.fields });
            return sendError(res, status, e.message);
        }
        return sendError(res, 500, fallback);
    };

    const scrub = (o) => {
        if (!o || typeof o !== "object" || Array.isArray(o)) return o;
        const { accountId, ...rest } = o;
        return rest;
    };

    const toUserPlugin = (p) => ({
        command: p.command,
        aliases: p.aliases || [],
        category: p.category || null,
        description: p.description || null,
        requiredLevel: p.requiredLevel || null,
        status: p.status || null,
        disabled: Boolean(p.disabled),
        hasErrors: Number(p.errorCount) > 0,

        protected: Boolean(p.protected),
    });

    const summarizePluginList = (list) => ({
        total: list.length,
        active: list.filter((p) => !p.disabled).length,
        disabled: list.filter((p) => p.disabled).length,
        protected: list.filter((p) => p.protected).length,
    });

    async function getOwnedAccount(res, session, user) {
        const sup = getSupervisor();
        // Primary-bot users (Khalid_1 / Khalid_2) own the main bot as their personal bot.
        let current = bindPrimaryBotUser(authStore, user);
        const primaryOwner = isPrimaryBotUser(current) && current.accountId === PRIMARY_ACCOUNT_ID;
        if (!primaryOwner && (!current.accountId || current.provisioning !== "complete")) {
            try {
                current = (await provisioner.ensureProvisioned(current)).user;
            } catch (e) {
                const mapped = mapAccountError(e, "We are still setting up your bot - please try again in a moment", 503);
                sendError(res, mapped.status === 400 ? 503 : mapped.status, mapped.status === 400 ? "We are still setting up your bot - please try again in a moment" : mapped.message);
                return null;
            }
        }
        let account;
        try {
            account = await sup.getAccount(current.accountId);
        } catch (e) {
            const mapped = mapAccountError(e, "The service is temporarily unavailable", 503);
            sendError(res, mapped.status, mapped.message);
            return null;
        }
        if (!account) {
            sendError(res, 404, "Your bot was not found");
            return null;
        }

        if (!primaryOwner && account.ownerUserId !== current.userId) {
            audit("security_violation", "forbidden", session, "ownership_mismatch");
            sendError(res, 403, "Forbidden");
            return null;
        }
        return { accountId: current.accountId, account, user: current };
    }

    function guard(res, limiter, key, message) {
        const rl = limiter.check(key);
        if (rl.allowed) return true;
        sendError(res, 429, message || "Too many requests - please wait a moment and try again.");
        return false;
    }

    async function readBody(req, res) {
        try {
            return await readJsonBody(req);
        } catch (e) {
            sendError(res, 400, "Invalid request body");
            return undefined;
        }
    }

    const isRunning = (account) => {
        const w = account.worker;
        return Boolean(w && w.pid != null && !["offline", "failed", "stopping"].includes(w.status));
    };

    return async function handleMy(req, res, pathname, { session, user }) {
        if (!pathname.startsWith("/api/my/")) return false;
        const method = req.method;
        const sup = getSupervisor();

        if (pathname === "/api/my/report" && method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, reportLimiter, session.username, "Too many reports - please wait a few minutes.")) return true;
            const body = await readBody(req, res);
            if (body === undefined) return true;
            try {
                const report = createReport({
                    type: body.type === "other" ? "other" : "bug",
                    source: "web-user",
                    message: body.message,
                    contact: body.contact,
                    username: user.username,
                    accountId: user.accountId || "",
                    userAgent: req.headers["user-agent"] || "",
                });
                sendJson(res, 200, { ok: true, id: report.id });
            } catch (e) {
                if (e instanceof ReportError) sendError(res, e.code === "inbox_full" ? 503 : 400, e.message);
                else sendError(res, 500, "Failed to send the report");
            }
            return true;
        }

        if (pathname === "/api/my/developers" && method === "GET") {
            const developers = typeof getDevelopers === "function" ? getDevelopers() : [];
            sendJson(res, 200, { ok: true, developers });
            return true;
        }

        if (pathname === "/api/my/overview" && method === "GET") {
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            sendJson(res, 200, {
                ok: true,

                profile: { username: owned.user.username, createdAt: owned.user.createdAt || null, accountName: owned.accountId },
                bot: toUserBotView(owned.account),
                settings: await sup.getSettings(owned.accountId).catch(() => null),
                identity: identityView(owned.accountId),
            });
            return true;
        }

        if (pathname === "/api/my/identity" && method === "GET") {
            if (!identityStore) return sendError(res, 503, "Service unavailable"), true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            sendJson(res, 200, { ok: true, identity: identityView(owned.accountId), options: identityOptions() });
            return true;
        }

        if (pathname === "/api/my/identity" && (method === "PUT" || method === "POST")) {
            if (!identityStore) return sendError(res, 503, "Service unavailable"), true;
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, settingsLimiter, session.username, "Too many changes - please wait a moment.")) return true;
            const body = await readBody(req, res);
            if (body === undefined) return true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {
                identityStore.update(owned.accountId, body);
                audit("identity_update", "success", session, "own");
                sendJson(res, 200, { ok: true, identity: identityView(owned.accountId) });
            } catch (e) {
                audit("identity_update", "failed", session, "own");
                sendIdentityError(res, e, "Failed to save the bot identity");
            }
            return true;
        }

        if (pathname === "/api/my/identity/avatar" && method === "GET") {
            if (!identityStore) return sendError(res, 503, "Service unavailable"), true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            let found = null;
            try { found = identityStore.readAvatar(owned.accountId); } catch (e) { found = null; }
            if (!found) return sendError(res, 404, "No image"), true;
            const etag = `"${found.version}"`;
            if (req.headers["if-none-match"] === etag) {
                res.writeHead(304, { ETag: etag, "Cache-Control": "private, no-cache" });
                res.end();
                return true;
            }
            res.writeHead(200, {
                "Content-Type": found.mime,
                "Content-Length": found.buffer.length,
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'none'; sandbox",
                "Cache-Control": "private, no-cache",
                ETag: etag,
            });
            res.end(found.buffer);
            return true;
        }

        if (pathname === "/api/my/identity/avatar" && (method === "POST" || method === "PUT")) {
            if (!identityStore) return sendError(res, 503, "Service unavailable"), true;
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, avatarLimiter, session.username, "Too many uploads - please wait a few minutes.")) return true;
            let body;
            try {
                body = await readJsonBody(req, AVATAR_BODY_LIMIT);
            } catch (e) {
                return sendError(res, e && e.message === "Payload too large" ? 413 : 400, e && e.message === "Payload too large" ? "The image is too large" : "Invalid request body"), true;
            }
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {
                const buffer = decodeAvatarPayload(body && body.data);
                identityStore.setAvatar(owned.accountId, buffer);
                audit("identity_avatar_set", "success", session, "own");
                sendJson(res, 200, { ok: true, identity: identityView(owned.accountId) });
            } catch (e) {
                audit("identity_avatar_set", "failed", session, "own");
                sendIdentityError(res, e, "Failed to save the image");
            }
            return true;
        }

        if (pathname === "/api/my/identity/avatar" && method === "DELETE") {
            if (!identityStore) return sendError(res, 503, "Service unavailable"), true;
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, settingsLimiter, session.username, "Too many changes - please wait a moment.")) return true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {
                identityStore.removeAvatar(owned.accountId);
                audit("identity_avatar_remove", "success", session, "own");
                sendJson(res, 200, { ok: true, identity: identityView(owned.accountId) });
            } catch (e) {
                audit("identity_avatar_remove", "failed", session, "own");
                sendIdentityError(res, e, "Failed to remove the image");
            }
            return true;
        }

        if (pathname === "/api/my/identity/reset" && method === "POST") {
            if (!identityStore) return sendError(res, 503, "Service unavailable"), true;
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, settingsLimiter, session.username, "Too many changes - please wait a moment.")) return true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {
                identityStore.reset(owned.accountId);
                audit("identity_reset", "success", session, "own");
                sendJson(res, 200, { ok: true, identity: identityView(owned.accountId) });
            } catch (e) {
                audit("identity_reset", "failed", session, "own");
                sendIdentityError(res, e, "Failed to reset the bot identity");
            }
            return true;
        }

        const controlMatch = pathname.match(/^\/api\/my\/bot\/(start|stop|restart)$/);
        if (controlMatch && method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, actionLimiter, session.username, "Too many actions - please wait a moment and try again.")) return true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            const action = controlMatch[1];
            try {
                const fn = { start: "startAccount", stop: "stopAccount", restart: "restartAccount" }[action];
                await sup[fn](owned.accountId);
                audit(`account_${action}`, "success", session, "own");
                const fresh = await sup.getAccount(owned.accountId);
                sendJson(res, 200, { ok: true, bot: toUserBotView(fresh) });
            } catch (e) {
                audit(`account_${action}`, "failed", session, "own");
                const mapped = mapAccountError(e, "Account operation failed", 400);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/whatsapp" && method === "GET") {
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            sendJson(res, 200, { ok: true, bot: toUserBotView(owned.account) });
            return true;
        }

        if (pathname === "/api/my/whatsapp/connect" && method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, actionLimiter, session.username)) return true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {
                if (!isRunning(owned.account)) await sup.startAccount(owned.accountId);
                audit("whatsapp_connect", "success", session, "own");
                sendJson(res, 200, { ok: true, bot: toUserBotView(await sup.getAccount(owned.accountId)) });
            } catch (e) {
                audit("whatsapp_connect", "failed", session, "own");
                const mapped = mapAccountError(e, "Could not start your bot", 400);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/whatsapp/pair" && method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, pairLimiter, session.username, "Too many pairing attempts - please wait a few minutes.")) return true;
            const body = await readBody(req, res);
            if (body === undefined) return true;
            const digits = typeof body?.phoneNumber === "string" ? body.phoneNumber.replace(/[\s\-()+]/g, "") : "";
            if (!PHONE_RE.test(digits)) return sendError(res, 400, "Enter your full phone number with the country code (digits only)"), true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {

                const authz = {
                    actorKind: "dashboard",
                    actorId: user?.userId || null,
                    isDeveloper: Boolean(user && !user.disabled && isResponsibleRole(user.role)),
                    securityCode: typeof body?.securityCode === "string" ? body.securityCode.slice(0, 40) : undefined,
                };
                await sup.pairAccount(owned.accountId, digits, undefined, authz);

                audit("account_pair_requested", "success", session, "own");
                sendJson(res, 200, { ok: true });
            } catch (e) {
                audit("account_pair_requested", "failed", session, "own");
                const mapped = mapAccountError(e, "Could not start pairing", 400);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/whatsapp/disconnect" && method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, actionLimiter, session.username)) return true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {
                const fresh = await sup.disconnectAccount(owned.accountId);
                audit("whatsapp_disconnect", "success", session, "own");
                sendJson(res, 200, { ok: true, bot: toUserBotView(fresh) });
            } catch (e) {
                audit("whatsapp_disconnect", "failed", session, "own");
                const mapped = mapAccountError(e, "Could not disconnect WhatsApp", 400);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/whatsapp/clear-session" && method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, actionLimiter, session.username)) return true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {
                const fresh = await sup.clearSession(owned.accountId);
                audit("whatsapp_clear_session", "success", session, "own");
                sendJson(res, 200, { ok: true, bot: toUserBotView(fresh) });
            } catch (e) {
                audit("whatsapp_clear_session", "failed", session, "own");
                const mapped = mapAccountError(e, "Could not clear the connection files", 400);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/settings" && method === "GET") {
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {
                sendJson(res, 200, { ok: true, settings: await sup.getSettings(owned.accountId), options: { modes: USER_MODES, maxPrefixLength: MAX_PREFIX_LENGTH } });
            } catch (e) {
                const mapped = mapAccountError(e, "Failed to read settings", 503);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/settings" && (method === "PUT" || method === "POST")) {
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, settingsLimiter, session.username, "Too many settings changes - please wait a moment.")) return true;
            const body = await readBody(req, res);
            if (body === undefined) return true;

            const v = validateSettingsPatch(body, { role: "user" });
            if (!v.ok) {
                audit("settings_update", "failed", session, "invalid");
                return sendJson(res, 400, { ok: false, error: "Invalid settings", fields: v.errors }), true;
            }
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {
                const result = await sup.updateSettings(owned.accountId, v.patch, "user");
                audit("settings_update", "success", session, Object.keys(v.patch).join(","));
                if ("prefix" in v.patch) audit("prefix_change", "success", session, "own");
                sendJson(res, 200, { ok: true, ...result });
            } catch (e) {
                audit("settings_update", "failed", session, "own");
                const mapped = mapAccountError(e, "Failed to save settings", 400);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/logs" && method === "GET") {
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            const url = new URL(req.url, "http://internal");
            const beforeParam = url.searchParams.get("before");
            try {
                const page = readLogPage(await sup.getAccountHistoryPath(owned.accountId), {
                    beforeOffset: beforeParam ? Number.parseInt(beforeParam, 10) : undefined,
                    category: url.searchParams.get("category") || undefined,
                    search: url.searchParams.get("search") || undefined,
                    limit: logsPageSize,
                });
                sendJson(res, 200, { ok: true, ...page, entries: redactLogEntries(page.entries), categories: LOG_CATEGORIES });
            } catch (e) {
                const mapped = mapAccountError(e, "Failed to read logs", 500);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/account/delete" && method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, deleteLimiter, session.username, "Too many attempts - please wait a few minutes.")) return true;
            const body = await readBody(req, res);
            if (body === undefined) return true;
            if (typeof body?.password !== "string" || !authStore.verify(session.username, body.password)) {
                audit("account_delete_self", "failed", session, "wrong_password");
                return sendError(res, 403, "Password is incorrect"), true;
            }
            try {
                const ownAccountId = user.accountId;
                await provisioner.deprovisionUser(user);
                if (identityStore && ownAccountId && !isPrimaryBotAccountId(ownAccountId)) identityStore.remove(ownAccountId);
                sessionStore.destroyAllForUser(session.username);
                audit("account_delete_self", "success", session, "own");
                notifications.notifyAdminAction(`قام مستخدم بحذف حسابه: ${session.username}.`);
                sendJson(res, 200, { ok: true }, { "Set-Cookie": buildClearCookie({ secure: isHttps(req) }) });
            } catch (e) {
                audit("account_delete_self", "failed", session, "own");
                const mapped = mapAccountError(e, "Failed to delete your account", 500);
                sendError(res, mapped.status === 400 ? 500 : mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/stats" && method === "GET") {
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            const bot = toUserBotView(owned.account);
            if (!bot.running) return sendJson(res, 200, { ok: true, running: false, bot, stats: null, advanced: null, health: null, plugins: null }), true;
            const ctx = createWorkerContext(sup, owned.accountId);
            try {
                const [stats, advanced, health, plugins] = await Promise.all([
                    ctx.getStats(), ctx.getAdvancedStats(), ctx.getHealth(), ctx.getPluginsSummary(),
                ]);
                sendJson(res, 200, { ok: true, running: true, bot, stats: scrub(stats), advanced: scrub(advanced), health: scrub(health), plugins: summarizePluginList((plugins || []).map(toUserPlugin)) });
            } catch (e) {
                const mapped = mapAccountError(e, "Your bot did not answer - try again in a moment", 503);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/plugins" && method === "GET") {
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            if (!toUserBotView(owned.account).running) return sendJson(res, 200, { ok: true, running: false, plugins: [], summary: summarizePluginList([]) }), true;
            const ctx = createWorkerContext(sup, owned.accountId);
            try {
                const list = ((await ctx.getPluginsSummary()) || []).map(toUserPlugin);
                const lastReload = ctx.getLastPluginReload ? await ctx.getLastPluginReload().catch(() => null) : null;
                sendJson(res, 200, { ok: true, running: true, plugins: list, summary: summarizePluginList(list), lastReloadAt: lastReload?.at || lastReload?.timestamp || null });
            } catch (e) {
                const mapped = mapAccountError(e, "Your bot did not answer - try again in a moment", 503);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        if (pathname === "/api/my/plugins/toggle" && method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, actionLimiter, session.username)) return true;
            const body = await readBody(req, res);
            if (body === undefined) return true;
            const command = typeof body?.command === "string" ? body.command.toLowerCase().trim() : "";
            if (!command || command.length > 64 || typeof body?.enabled !== "boolean") return sendError(res, 400, "command and enabled are required"), true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            const ctx = createWorkerContext(sup, owned.accountId);
            const action = body.enabled ? "plugin_enable" : "plugin_disable";
            try {
                if (!(await ctx.hasPluginCommand(command))) return sendError(res, 404, "Command not found"), true;

                const result = await ctx.setPluginEnabled(command, body.enabled, session.username, false);
                audit(action, result.ok ? "success" : "failed", session, `own:${command}`);
                if (result.ok) return sendJson(res, 200, { ok: true, command, disabled: !body.enabled }), true;
                if (result.reason === "protected_plugin") return sendError(res, 403, "This command is protected - only the developer can change it"), true;
                return sendError(res, 400, "Could not change this command"), true;
            } catch (e) {
                audit(action, "failed", session, `own:${command}`);
                const mapped = mapAccountError(e, "Your bot did not answer - try again in a moment", 503);
                sendError(res, mapped.status, mapped.message);
                return true;
            }
        }

        if (pathname === "/api/my/plugins/reload" && method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            if (!guard(res, actionLimiter, session.username)) return true;
            const owned = await getOwnedAccount(res, session, user);
            if (!owned) return true;
            try {
                await createWorkerContext(sup, owned.accountId).reloadAllPlugins();
                audit("plugins_reload", "success", session, "own");
                sendJson(res, 200, { ok: true });
            } catch (e) {
                audit("plugins_reload", "failed", session, "own");
                const mapped = mapAccountError(e, "Could not reload your plugins", 503);
                sendError(res, mapped.status, mapped.message);
            }
            return true;
        }

        return sendError(res, 404, "Not found"), true;
    };
}

export default { createMyRoutes };
