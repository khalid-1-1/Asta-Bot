
import { resolvePublicPath } from "./lib/static-path.js";
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { URL } from "url";

import { loadConfig } from "./lib/config.js";
import { createGoogleOAuth, GoogleAuthError } from "./lib/google-oauth.js";
import { createAuthStore, AuthError } from "./lib/auth-store.js";
import {
    createSessionStore,
    parseCookies,
    sessionCookieName,
    buildSessionCookie,
    buildClearCookie,
} from "./lib/sessions.js";
import { createLoginLimiter, createActionRateLimiter } from "./lib/rate-limit.js";
import { readLogPage, LOG_CATEGORIES } from "./lib/logs-reader.js";

import { getDevAccessCodeService } from "../core/security/devAccessCode.js";
import { createKbStore, KbError, KB_CATEGORIES } from "./lib/kb-store.js";
import { PERM, ROLES, ASSIGNABLE_ROLES, roleHasPermission, roleLabel, isValidRole, isUserRole, canOwnBot, isDeveloperRole, isManagerRole, isResponsibleRole, assignableRolesFor, canManageTarget, canAssignRole } from "./lib/roles.js";
import { createProvisioner } from "./lib/provisioning.js";
import { createMyRoutes } from "./lib/my-routes.js";
import { createCommandsRoutes } from "./lib/commands-routes.js";
import { createReportsRoutes } from "./lib/reports-routes.js";
import { DEVELOPER_MODES, validateSettingsPatch } from "../core/account/accountSettings.js";

import * as settingsStore from "./lib/settings-store.js";
import * as auditLog from "./lib/audit-log.js";
import * as notifications from "./lib/notifications.js";
import * as alertsEngine from "./lib/alerts.js";
import * as scheduler from "./lib/scheduler.js";
import * as backup from "./lib/backup.js";

import * as recoveryLog from "./lib/recovery-log.js";

import { createSupervisorClient, SupervisorUnavailableError } from "./lib/supervisor-client.js";
import { resolveDataDir } from "./lib/data-dir.js";

import { createWorkerContext, createFanOutContext, toPublicAccountView } from "./lib/worker-context.js";
import { mapAccountError, mapAccountErrorForUser } from "./lib/error-map.js";
import { redactLogEntries } from "./lib/redact.js";
import { summarizePlugins, changePluginProtection } from "./lib/plugin-summary.js";
import { loadDevelopers, saveDevelopers } from "./lib/developers.js";
import { createIdentityStore, IdentityError, identityOptions, decodeAvatarPayload } from "./lib/bot-identity.js";
import { isPrimaryBotUser, isPrimaryBotAccountId, bindPrimaryBotUsers } from "./lib/primary-bot.js";
import { sanitizeErrorMessage } from "../core/account/errors.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = resolveDataDir();
const PROJECT_ROOT = path.join(__dirname, "..");

const defaultSupervisorClient = createSupervisorClient({ projectRoot: PROJECT_ROOT }) ;

let supervisorClient = defaultSupervisorClient;
let centralMode = false;

let saas = null;
let commandsRoutes = null;
let reportsRoutes = null;
let authStoreRef = null;
let googleAuth = null;
let identityStoreRef = null;
const fenceAuditAt = new Map();

function managerOverreach(res, actor, session, targetUsername, newRole) {
    const target = targetUsername != null && authStoreRef ? authStoreRef.getUser(String(targetUsername)) : null;
    if (newRole !== undefined && !ASSIGNABLE_ROLES.includes(newRole)) return false;
    if (target && !isManagerRole(actor.role) && (target.isPrimaryOwner || (target.username === actor.username && newRole === undefined))) return false;
    const selfChange = Boolean(target) && newRole !== undefined && target.username === actor.username;
    const badTarget = Boolean(target) && !canManageTarget(actor.role, target.role);
    const outOfScope = Boolean(target) && isManagerRole(actor.role) && !authStoreRef.inManagerScope(actor, target);
    const badRole = newRole !== undefined && !canAssignRole(actor.role, newRole);
    if (!selfChange && !badTarget && !outOfScope && !badRole) return false;
    auditLog.recordAudit({ action: "security_violation", result: "forbidden", admin: actor.username || session.username, target: `privilege_overreach:${targetUsername || "-"}` });
    sendError(res, 403, "You are not allowed to manage this account");
    return true;
}

async function managerAccountScope(actor, accountId) {
    if (!isManagerRole(actor.role)) return true;
    const account = await supervisorClient.getAccount(accountId).catch(() => null);
    if (!account || !account.ownerUserId) return false;
    const owner = authStoreRef.getUserById(account.ownerUserId);
    return authStoreRef.inManagerScope(actor, owner);
}

function toDeveloperAccountView(account) {
    if (!account) return account;
    const { ownerUserId, ...rest } = toPublicAccountView(account);
    const owner = ownerUserId && authStoreRef ? authStoreRef.getUserById(ownerUserId) : null;
    const identity = identityStoreRef ? identityStoreRef.peek(rest.accountId) : null;
    return {
        ...rest,
        owner: owner ? { username: owner.username, role: owner.role } : null,
        manager: owner && owner.managerId && authStoreRef ? { username: authStoreRef.getUserById(owner.managerId)?.username || null } : null,
        identity: identity ? { ...identity, avatarUrl: identity.hasAvatar ? `/api/identity/avatar/${encodeURIComponent(rest.accountId)}?v=${identity.avatarVersion}` : null } : null,
    };
}

// A Supervisor that is down, or an error it never classified, is a BACKEND
// failure - not a bad request. It used to fall back to 400, which made an
// outage look like the caller's mistake and let the UI keep showing the last
// good numbers as if they were current. 502/503 is what the pollers can see.
async function callSupervisor(res, fn) {
    try {
        return { ok: true, value: await fn() };
    } catch (e) {
        const mapped = mapAccountError(e, "The account service is not available right now - try again in a moment", 502);
        sendError(res, mapped.status, mapped.message);
        return { ok: false };
    }
}

function sendWorkerError(res, e, fallbackMessage, fallbackStatus = 500) {
    if (e && typeof e.code === "string" || e?.name === "SupervisorUnavailableError") {
        const mapped = mapAccountError(e, fallbackMessage, fallbackStatus);
        if (mapped.code !== "ERROR") return sendError(res, mapped.status, mapped.message);
    }
    return sendError(res, fallbackStatus, fallbackMessage);
}

const DEFAULT_ACCOUNT_ID = "default";

async function resolveAccount(req, res, context, { mutating = false } = {}) {
    if (!centralMode) return { accountId: null, ctx: context };
    const url = new URL(req.url, "http://internal");
    let accountId = url.searchParams.get("account");
    if (accountId !== null && !ACCOUNT_ID_PATTERN.test(accountId)) {
        sendError(res, 400, "Invalid account id");
        return null;
    }
    const listed = await callSupervisor(res, () => supervisorClient.listAccounts());
    if (!listed.ok) return null;
    let all = Array.isArray(listed.value) ? listed.value : [];
    const actor = req.astaActor;
    // Scope is enforced for EVERYONE who is not a developer (owner/admin).
    // It used to be manager-only, so a viewer (stats.view only, no
    // accounts.view) could read any account's status/stats/logs by adding
    // ?account=<id> to an account-scoped API. A manager sees their users'
    // accounts, everybody else sees only the accounts they own.
    if (actor && !isDeveloperRole(actor.role)) {
        const scoped = isManagerRole(actor.role)
            ? all.filter((a) => a.ownerUserId && authStoreRef.inManagerScope(actor, authStoreRef.getUserById(a.ownerUserId)))
            : all.filter((a) => a.ownerUserId && actor.userId && a.ownerUserId === actor.userId);
        if (accountId !== null && !scoped.some((a) => a.accountId === accountId)) {
            auditLog.recordAudit({ action: "security_violation", result: "forbidden", admin: actor.username, target: `account_out_of_scope:${accountId}` });
            sendError(res, 403, isManagerRole(actor.role) ? "This account is outside your management scope" : "This account is outside your scope");
            return null;
        }
        all = scoped;
    }
    const ids = all.map((a) => a.accountId).sort();
    const isUp = (id) => all.find((a) => a.accountId === id)?.worker?.status === "connected";
    if (!accountId) {
        if (ids.length === 0) { sendError(res, 404, "No accounts exist yet"); return null; }
        if (ids.length === 1) accountId = ids[0];
        else if (mutating) { sendError(res, 400, "account is required"); return null; }

        else accountId = (ids.includes(DEFAULT_ACCOUNT_ID) && isUp(DEFAULT_ACCOUNT_ID)) ? DEFAULT_ACCOUNT_ID : (ids.find(isUp) || (ids.includes(DEFAULT_ACCOUNT_ID) ? DEFAULT_ACCOUNT_ID : ids[0]));
    } else if (!ids.includes(accountId)) {
        sendError(res, 404, "Account not found");
        return null;
    }
    return { accountId, ctx: createWorkerContext(supervisorClient, accountId) };
}

const auditTarget = (target, what) => (target.accountId ? `${target.accountId}/${what ?? "*"}` : what ?? null);
const notePrefix = (target) => (target.accountId ? `[${target.accountId}] ` : "");

function schedulerContext(context) {
    return centralMode ? createFanOutContext(supervisorClient) : context;
}

async function snapshotAccountState(target) {
    if (!centralMode) return target.ctx;
    const [pluginState, stats] = await Promise.all([target.ctx.exportPluginState(), target.ctx.getStats()]);
    const snapshot = {
        accountId: target.accountId,
        exportPluginState: () => pluginState,
        getStats: () => stats,
        importPluginState: (map) => { snapshot.pendingPluginState = map; },
    };
    return snapshot;
}

async function loadPluginSummary(ctx) {
    if (typeof ctx.getPluginsSummary === "function") {
        const list = await ctx.getPluginsSummary();
        return (Array.isArray(list) ? list : []).map((p) => ({ ...p, lastError: p.lastError ? sanitizeErrorMessage(p.lastError) : null }));
    }
    return summarizePlugins(ctx.getPlugins(), { getPluginStateInfo: ctx.getPluginStateInfo ? ctx.getPluginStateInfo.bind(ctx) : undefined });
}

const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9_-]{3,64}$/;
export function matchAccountsRoute(pathname) {
    const parts = pathname.split("/").filter(Boolean);
    if (parts[0] !== "api" || parts[1] !== "accounts") return null;
    if (parts.length === 2) return { accountId: null, action: null };
    const accountId = decodeURIComponent(parts[2]);
    if (!ACCOUNT_ID_PATTERN.test(accountId)) return { invalid: true };
    if (parts.length === 3) return { accountId, action: null };
    if (parts.length === 4) return { accountId, action: parts[3] };
    return null;
}

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".svg": "image/svg+xml",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json; charset=utf-8",
};
const CACHEABLE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".ico"]);
const REVALIDATE_EXT = new Set([".js", ".css", ".html", ".txt", ".xml", ".webmanifest"]);

let httpServer = null;
let sessionStore = null;
let boundPort = null;
let cleanupHandlers = [];

const dashboardErrorTimestamps = [];
function recordDashboardError() {
    const now = Date.now();
    dashboardErrorTimestamps.push(now);
    const cutoff = now - 60 * 60 * 1000;
    while (dashboardErrorTimestamps.length && (dashboardErrorTimestamps[0] < cutoff || dashboardErrorTimestamps.length > 200)) {
        dashboardErrorTimestamps.shift();
    }
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
        "X-Content-Type-Options": "nosniff",
        ...extraHeaders,
    });
    res.end(payload);
}

function sendError(res, statusCode, message) {

    if (statusCode >= 500) recordDashboardError();
    sendJson(res, statusCode, { ok: false, error: message });
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on("data", (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
                reject(new Error("Payload too large"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            if (chunks.length === 0) return resolve({});
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch (e) {
                reject(new Error("Invalid JSON body"));
            }
        });
        req.on("error", reject);
    });
}

function getSessionFromRequest(req) {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[sessionCookieName()];
    return { sid, session: sessionStore.get(sid) };
}

function isHttps(req) {

    return req.socket?.encrypted === true || req.headers["x-forwarded-proto"] === "https";
}

function requireAuth(req, res) {
    const { session } = getSessionFromRequest(req);
    if (!session) {
        sendError(res, 401, "Unauthorized");
        return null;
    }
    return session;
}

function requireActiveUser(req, res, authStore) {
    const { sid, session } = getSessionFromRequest(req);
    if (!session) {
        sendError(res, 401, "Unauthorized");
        return null;
    }
    const user = authStore.getUser(session.username);
    if (!user || user.disabled) {
        sessionStore.destroy(sid);
        sendError(res, 401, "Unauthorized");
        return null;
    }
    return { sid, session, user };
}

function requireCsrf(req, res, session) {
    const token = req.headers["x-csrf-token"];
    if (!token || token !== session.csrfToken) {
        sendError(res, 403, "Invalid CSRF token");
        return false;
    }
    return true;
}

function requirePermission(res, user, permission, session, actionLabel) {
    if (roleHasPermission(user.role, permission)) return true;
    auditLog.recordAudit({ action: "access_denied", result: "forbidden", admin: session.username, target: actionLabel || permission });
    sendError(res, 403, "Forbidden - your role does not have this permission");
    return false;
}

function clientIp(req) {

    const fwd = req.headers["x-forwarded-for"];
    if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0].trim();
    return req.socket.remoteAddress || "unknown";
}

function safeStaticPath(urlPath) {
    return resolvePublicPath(PUBLIC_DIR, urlPath);
}

function servePage(res, filename) {
    const filePath = path.join(PUBLIC_DIR, filename);
    fs.readFile(filePath, (err, data) => {
        if (err) return sendError(res, 404, "Not found");

        res.writeHead(200, { "Content-Type": MIME[".html"], "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "Cache-Control": "no-store" });
        res.end(data);
    });
}

function serveStatic(res, filePath) {
    fs.readFile(filePath, (err, data) => {
        if (err) return sendError(res, 404, "Not found");
        const ext = path.extname(filePath);
        const headers = { "Content-Type": MIME[ext] || "application/octet-stream", "X-Content-Type-Options": "nosniff" };
        if (CACHEABLE_EXT.has(ext)) headers["Cache-Control"] = "public, max-age=86400";
        else if (REVALIDATE_EXT.has(ext)) headers["Cache-Control"] = "no-cache";
        res.writeHead(200, headers);
        res.end(data);
    });
}

async function handleApi(req, res, pathname, context, config, limiter, authStore, registerLimiter, actionLimiter) {

    if (pathname === "/auth/google/status" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, enabled: Boolean(googleAuth && googleAuth.enabled) });
    }

    if (pathname === "/auth/google/start" && req.method === "GET") {
        if (!googleAuth || !googleAuth.enabled) return sendError(res, 404, "Not found");
        const state = googleAuth.issueState();
        return redirectWith(res, googleAuth.buildAuthUrl(state), {
            "Set-Cookie": googleAuth.buildStateCookie(state, { secure: isHttps(req) }),
        });
    }

    if (pathname === "/auth/google/callback" && req.method === "GET") {
        if (!googleAuth || !googleAuth.enabled) return sendError(res, 404, "Not found");
        const url = new URL(req.url, "http://internal");
        const ip = clientIp(req);
        const secure = isHttps(req);
        const refuse = (code) => redirectWith(res, `/login?google=${encodeURIComponent(code)}`, {
            "Set-Cookie": googleAuth.buildClearStateCookie({ secure }),
        });

        if (!limiter.check(ip, "google-signin").allowed) {
            auditLog.recordAudit({ action: "dashboard_login", result: "failed", admin: null, target: "google:rate_limited" });
            return refuse("blocked");
        }
        if (url.searchParams.get("error")) {
            limiter.recordFailure(ip, "google-signin");
            auditLog.recordAudit({ action: "dashboard_login", result: "failed", admin: null, target: "google:denied" });
            return refuse("denied");
        }
        const state = url.searchParams.get("state") || "";
        const cookies = parseCookies(req.headers.cookie);
        const stateCookie = cookies[googleAuth.stateCookieName];
        if (!googleAuth.stateMatches(stateCookie, state) || !googleAuth.consumeState(state)) {
            limiter.recordFailure(ip, "google-signin");
            auditLog.recordAudit({ action: "dashboard_login", result: "failed", admin: null, target: "google:state" });
            return refuse("state");
        }

        let result;
        try {
            result = await googleAuth.signIn({ code: url.searchParams.get("code") || "", authStore });
        } catch (e) {
            const reason = e instanceof GoogleAuthError ? e.code : "failed";
            const shown = reason === "not_allowed" ? "not_allowed" : reason === "no_account" ? "no_account" : "failed";
            if (shown === "failed") limiter.recordFailure(ip, "google-signin");
            auditLog.recordAudit({ action: "dashboard_login", result: "failed", admin: null, target: `google:${reason}` });
            return refuse(shown);
        }

        const user = result.user;
        limiter.recordSuccess(ip, "google-signin");
        authStore.recordLogin(user.username, ip);
        auditLog.recordAudit({ action: "dashboard_login", result: "success", admin: user.username, target: `google:${result.email}` });
        const sid = sessionStore.create(user.username, { ip, userAgent: req.headers["user-agent"] || null });
        return redirectWith(res, isUserRole(user.role) ? "/my" : "/", {
            "Set-Cookie": [buildSessionCookie(sid, { secure }), googleAuth.buildClearStateCookie({ secure })],
        });
    }

    if (pathname === "/api/auth/register" && req.method === "POST") {
        if (!config.registrationEnabled) return sendError(res, 403, "Registration is currently closed");
        if (!centralMode || !saas) return sendError(res, 503, "Registration is not available right now");
        const ip = clientIp(req);
        const limitCheck = registerLimiter.check(ip, "register");
        const quota = saas.registerQuota.check(ip);
        if (!limitCheck.allowed || !quota.allowed) {
            return sendError(res, 429, "Too many attempts. Try again later.");
        }
        let body;
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        try {
            const { user, accountId } = await saas.provisioner.registerUser({ username: body?.username, password: body?.password });
            registerLimiter.recordSuccess(ip, "register");
            authStore.recordLogin(user.username, ip);
            auditLog.recordAudit({ action: "user_registered", result: "success", admin: user.username, target: "self-registration" });
            auditLog.recordAudit({ action: "account_provisioned", result: "success", admin: user.username, target: accountId });
            notifications.notifyAdminAction(`مستخدم جديد سجّل بنفسه: ${user.username}.`);

            const sid = sessionStore.create(user.username, { ip, userAgent: req.headers["user-agent"] || null });
            const newSession = sessionStore.get(sid);
            return sendJson(res, 200, {
                ok: true,
                username: user.username,
                role: user.role,
                roleLabel: roleLabel(user.role),
                csrfToken: newSession.csrfToken,
                redirect: "/my/whatsapp",
            }, {
                "Set-Cookie": buildSessionCookie(sid, { secure: isHttps(req) }),
            });
        } catch (e) {
            registerLimiter.recordFailure(ip, "register");
            auditLog.recordAudit({ action: "user_registered", result: "failed", admin: typeof body?.username === "string" ? body.username.slice(0, 64) : null, target: "self-registration" });
            if (e instanceof AuthError) return sendError(res, e.code === "duplicate_username" ? 409 : 400, e.message);

            const mapped = mapAccountErrorForUser(e, "Failed to create account", 500);
            return sendError(res, mapped.status, mapped.message);
        }
    }

    if (pathname === "/api/auth/login" && req.method === "POST") {
        let body;
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        const { username, password } = body || {};
        const ip = clientIp(req);

        const limitCheck = limiter.check(ip, String(username || ""));
        if (!limitCheck.allowed) {
            return sendError(res, 429, "Too many attempts. Try again later.");
        }
        if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
            limiter.recordFailure(ip, String(username || ""));
            auditLog.recordAudit({ action: "dashboard_login", result: "failed", admin: username || null, target: "missing_credentials" });
            return sendError(res, 400, "Username and password are required");
        }

        const matchedUser = authStore.verify(username, password);
        if (!matchedUser) {
            limiter.recordFailure(ip, username);
            auditLog.recordAudit({ action: "dashboard_login", result: "failed", admin: username, target: null });
            return sendError(res, 401, "Invalid username or password");
        }
        limiter.recordSuccess(ip, username);
        authStore.recordLogin(matchedUser.username, ip);
        auditLog.recordAudit({ action: "dashboard_login", result: "success", admin: matchedUser.username, target: `role:${matchedUser.role}` });

        const sid = sessionStore.create(matchedUser.username, { ip, userAgent: req.headers["user-agent"] || null });
        const session = sessionStore.get(sid);
        return sendJson(res, 200, {
            ok: true,
            username: matchedUser.username,
            role: matchedUser.role,
            roleLabel: roleLabel(matchedUser.role),
            isPrimaryOwner: matchedUser.isPrimaryOwner,
            permissions: Object.values(PERM).filter((p) => roleHasPermission(matchedUser.role, p)),
            canOwnBot: canOwnBot(matchedUser.role),
            home: isUserRole(matchedUser.role) ? "/my" : "/",
            csrfToken: session.csrfToken,
        }, {
            "Set-Cookie": buildSessionCookie(sid, { secure: isHttps(req) }),
        });
    }

    if (pathname === "/api/auth/logout" && req.method === "POST") {
        const { sid, session: currentSession } = getSessionFromRequest(req);
        if (sid) sessionStore.destroy(sid);
        if (currentSession) auditLog.recordAudit({ action: "dashboard_logout", result: "success", admin: currentSession.username });
        return sendJson(res, 200, { ok: true }, { "Set-Cookie": buildClearCookie({ secure: isHttps(req) }) });
    }

    if (pathname === "/api/auth/me" && req.method === "GET") {
        const auth = requireActiveUser(req, res, authStore);
        if (!auth) return;
        const { session, user } = auth;
        return sendJson(res, 200, {
            ok: true,
            username: session.username,
            csrfToken: session.csrfToken,
            role: user.role,
            roleLabel: roleLabel(user.role),
            isPrimaryOwner: user.isPrimaryOwner,
            permissions: Object.values(PERM).filter((p) => roleHasPermission(user.role, p)),
            canOwnBot: canOwnBot(user.role),
            home: isUserRole(user.role) ? "/my" : "/",
            lastLoginAt: user.lastLoginAt,
            mustChangePassword: Boolean(user.mustChangePassword),
        });
    }

    if (pathname === "/system/health" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, status: "alive" });
    }

    if (pathname === "/system/ready" && req.method === "GET") {
        const result = await callSupervisor(res, () => supervisorClient.listAccounts());
        if (!result.ok) return;

        return sendJson(res, 200, { ok: true, status: "ready" });
    }

    if (reportsRoutes && pathname === "/api/public/report") {
        const handled = await reportsRoutes.handlePublic(req, res, pathname);
        if (handled) return;
    }

    const authCtx = requireActiveUser(req, res, authStore);
    if (!authCtx) return;
    const { sid: currentSid, session, user: currentUser } = authCtx;
    req.astaActor = currentUser;

    if (currentUser.mustChangePassword && pathname !== "/api/account/change-password") {
        return sendError(res, 403, "Password change required");
    }

    if (pathname === "/api/kb" || pathname.startsWith("/api/kb/")) {
        if (currentUser.role === ROLES.PENDING) return sendError(res, 403, "Forbidden");
        const kb = createKbStore(DATA_DIR);
        const canEdit = roleHasPermission(currentUser.role, PERM.KB_MANAGE);
        if (pathname === "/api/kb" && req.method === "GET") return sendJson(res, 200, { items: kb.list(), categories: KB_CATEGORIES, canEdit });
        if (req.method !== "POST") return sendError(res, 405, "Method not allowed");
        if (!requirePermission(res, currentUser, PERM.KB_MANAGE, session, `POST ${pathname}`)) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        try {
            if (pathname === "/api/kb") {
                const item = kb.add(session.username, body);
                auditLog.recordAudit({ action: "kb_add", result: "success", admin: session.username, target: item.id });
                return sendJson(res, 200, { ok: true, item });
            }
            if (pathname === "/api/kb/update") {
                const item = kb.update(session.username, String(body.id || ""), body);
                auditLog.recordAudit({ action: "kb_update", result: "success", admin: session.username, target: item.id });
                return sendJson(res, 200, { ok: true, item });
            }
            if (pathname === "/api/kb/delete") {
                kb.remove(String(body.id || ""));
                auditLog.recordAudit({ action: "kb_delete", result: "success", admin: session.username, target: String(body.id || "") });
                return sendJson(res, 200, { ok: true });
            }
        } catch (e) {
            if (e instanceof KbError) return sendError(res, e.code === "not_found" ? 404 : 400, e.message);
            return sendError(res, 500, "Failed to save");
        }
        return sendError(res, 404, "Not found");
    }

    if (isUserRole(currentUser.role)) {
        if (pathname.startsWith("/api/my/")) {
            if (!saas) return sendError(res, 503, "Service unavailable");
            const handled = await saas.handleMy(req, res, pathname, { session, user: currentUser });
            if (handled) return;
        } else if (!pathname.startsWith("/api/account/")) {
            const last = fenceAuditAt.get(session.username) || 0;
            if (Date.now() - last > 5000) {
                fenceAuditAt.set(session.username, Date.now());
                auditLog.recordAudit({ action: "access_denied", result: "forbidden", admin: session.username, target: `user_fence ${req.method} ${pathname.slice(0, 120)}` });
            }
            return sendError(res, 403, "Forbidden");
        }
    } else if (pathname.startsWith("/api/my/")) {
        if (!canOwnBot(currentUser.role)) return sendError(res, 403, "Forbidden");
        if (!saas) return sendError(res, 503, "Service unavailable");
        const handled = await saas.handleMy(req, res, pathname, { session, user: currentUser });
        if (handled) return;
        return sendError(res, 404, "Not found");
    }

    if (pathname === "/api/developers") {
        if (currentUser.role === ROLES.PENDING) return sendError(res, 403, "Forbidden");
        if (req.method === "GET") {
            return sendJson(res, 200, { ok: true, developers: loadDevelopers(DATA_DIR), canEdit: isDeveloperRole(currentUser.role) });
        }
        if (req.method === "PUT") {
            if (!isDeveloperRole(currentUser.role)) return sendError(res, 403, "Only the developer can edit this list");
            if (!requireCsrf(req, res, session)) return;
            let body = {};
            try {
                body = await readJsonBody(req);
            } catch (e) {
                return sendError(res, 400, "Invalid request body");
            }
            const saved = saveDevelopers(body.developers, DATA_DIR, session.username);
            auditLog.recordAudit({ action: "developers_update", result: saved.ok ? "success" : "failed", admin: session.username, target: "developers" });
            if (!saved.ok) return sendError(res, 400, saved.error);
            return sendJson(res, 200, { ok: true, developers: saved.developers, canEdit: true });
        }
        return sendError(res, 405, "Method not allowed");
    }

    if (pathname === "/api/dev/security-code" || pathname === "/api/dev/security-code/rotate" || pathname === "/api/dev/security-code/mode") {
        if (!isResponsibleRole(currentUser.role) || currentUser.disabled) {
            auditLog.recordAudit({ action: "dev_code_access", result: "forbidden", admin: session.username, target: "security-code" });
            return sendError(res, 403, "Forbidden");
        }
        const codes = getDevAccessCodeService();
        if (pathname === "/api/dev/security-code" && req.method === "GET") {
            res.setHeader("Cache-Control", "no-store");
            const v = codes.view();
            auditLog.recordAudit({ action: "dev_code_view", result: "success", admin: session.username, target: "security-code" });
            return sendJson(res, 200, { ok: true, ...v, canRotate: Boolean(currentUser.isPrimaryOwner || currentUser.role === ROLES.OWNER) });
        }
        if (pathname === "/api/dev/security-code/rotate" && req.method === "POST") {
            if (!(currentUser.isPrimaryOwner || currentUser.role === ROLES.OWNER)) return sendError(res, 403, "Only the primary developer can renew the code");
            if (!requireCsrf(req, res, session)) return;
            codes.rotate();
            res.setHeader("Cache-Control", "no-store");
            auditLog.recordAudit({ action: "dev_code_rotate", result: "success", admin: session.username, target: "security-code" });
            return sendJson(res, 200, { ok: true, ...codes.view(), canRotate: true });
        }
        if (pathname === "/api/dev/security-code/mode" && req.method === "POST") {
            if (!requireCsrf(req, res, session)) return;
            let body = {};
            try {
                body = await readJsonBody(req);
            } catch (e) {
                return sendError(res, 400, "Invalid request body");
            }
            const out = codes.setOneTime(body.oneTime === true);
            auditLog.recordAudit({ action: "dev_code_mode", result: "success", admin: session.username, target: out.oneTime ? "one_time" : "daily" });
            res.setHeader("Cache-Control", "no-store");
            return sendJson(res, 200, { ok: true, ...codes.view(), canRotate: true });
        }
        return sendError(res, 405, "Method not allowed");
    }

    if (pathname.startsWith("/api/reports")) {
        if (!reportsRoutes) return sendError(res, 503, "Reports are not available");
        const handled = await reportsRoutes.handleAdmin(req, res, pathname, { session, user: currentUser });
        if (handled) return;
    }

    if (pathname === "/api/status" && req.method === "GET") {

        if (centralMode && !requirePermission(res, currentUser, PERM.STATS_VIEW, session, "GET /api/status")) return;
        const target = await resolveAccount(req, res, context);
        if (!target) return;
        try {
            const status = await target.ctx.getBotStatus();
            return sendJson(res, 200, { ok: true, status });
        } catch (e) {

            if (centralMode && ["ACCOUNT_OFFLINE", "WORKER_EXITED", "WORKER_TIMEOUT"].includes(e?.code)) {
                const mapped = mapAccountError(e);
                return sendJson(res, 200, { ok: true, status: { accountId: target.accountId, online: false, uptimeSeconds: 0, reason: mapped.message } });
            }
            return sendWorkerError(res, e, "Failed to read bot status");
        }
    }

    const avatarMatch = pathname.match(/^\/api\/identity\/avatar\/([A-Za-z0-9_-]{3,64})$/);
    if (avatarMatch && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.ACCOUNTS_VIEW, session, "GET /api/identity/avatar")) return;
        let found = null;
        try { found = identityStoreRef ? identityStoreRef.readAvatar(avatarMatch[1]) : null; } catch (e) { found = null; }
        if (!found) return sendError(res, 404, "No image");
        const etag = `"${found.version}"`;
        if (req.headers["if-none-match"] === etag) {
            res.writeHead(304, { ETag: etag, "Cache-Control": "private, no-cache" });
            return res.end();
        }
        res.writeHead(200, {
            "Content-Type": found.mime,
            "Content-Length": found.buffer.length,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Cache-Control": "private, no-cache",
            ETag: etag,
        });
        return res.end(found.buffer);
    }

    const accountsRoute = matchAccountsRoute(pathname);
    if (accountsRoute) {
        if (accountsRoute.invalid) return sendError(res, 400, "Invalid account id");

        if (req.method !== "GET") {
            const rl = actionLimiter.check(currentUser.username);
            if (!rl.allowed) {
                return sendError(res, 429, "Too many account actions - please wait a moment and try again.");
            }
        }

        if (isManagerRole(currentUser.role) && accountsRoute.accountId) {
            if (!(await managerAccountScope(currentUser, accountsRoute.accountId))) {
                auditLog.recordAudit({ action: "security_violation", result: "forbidden", admin: session.username, target: `account_out_of_scope:${accountsRoute.accountId}` });
                return sendError(res, 403, "This account is outside your management scope");
            }
        }
        if (isManagerRole(currentUser.role) && !accountsRoute.accountId && req.method !== "GET") {
            auditLog.recordAudit({ action: "access_denied", result: "forbidden", admin: session.username, target: "POST /api/accounts" });
            return sendError(res, 403, "Forbidden - your role does not have this permission");
        }

        if (accountsRoute.accountId && ["identity", "identity-avatar", "identity-reset"].includes(accountsRoute.action)) {
            if (!identityStoreRef) return sendError(res, 503, "Service unavailable");
            const identityId = accountsRoute.accountId;
            const found = await callSupervisor(res, () => supervisorClient.getAccount(identityId));
            if (!found.ok) return;
            if (!found.value) return sendError(res, 404, "Account not found");
            // The primary bot's identity is edited by its owners from "بوتي الشخصي" (/api/my/identity), not here.
            if (isPrimaryBotAccountId(identityId) && req.method !== "GET") {
                auditLog.recordAudit({ action: "access_denied", result: "forbidden", admin: session.username, target: `primary_bot_identity ${req.method}` });
                return sendError(res, 403, "The primary bot identity is edited from My Personal Bot");
            }
            const systemAccount = !found.value.ownerUserId;
            const viewOf = () => {
                const v = identityStoreRef.peek(identityId);
                return { ...v, avatarUrl: v.hasAvatar ? `/api/identity/avatar/${encodeURIComponent(identityId)}?v=${v.avatarVersion}` : null };
            };
            const identityError = (e, fallback) => {
                if (e instanceof IdentityError) {
                    const status = e.code === "bad_account" ? 404 : 400;
                    if (e.fields) {
                        const detail = Object.entries(e.fields).map(([k, v]) => `${k}: ${v}`).join("; ");
                        return sendJson(res, status, { ok: false, error: detail ? `${e.message} (${detail})` : e.message, fields: e.fields });
                    }
                    return sendError(res, status, e.message);
                }
                return sendError(res, 500, fallback);
            };
            const needed = req.method === "GET" ? PERM.ACCOUNTS_VIEW : systemAccount ? PERM.IDENTITY_DEFAULT_MANAGE : PERM.ACCOUNTS_MANAGE;
            if (!requirePermission(res, currentUser, needed, session, `${req.method} /api/accounts/:id/${accountsRoute.action}`)) return;
            if (accountsRoute.action === "identity" && req.method === "GET") {
                return sendJson(res, 200, { ok: true, identity: viewOf(), options: identityOptions(), systemAccount });
            }
            if (req.method === "GET") return sendError(res, 405, "Method not allowed");
            if (!requireCsrf(req, res, session)) return;
            let body = {};
            try { body = await readJsonBody(req, accountsRoute.action === "identity-avatar" ? 820 * 1024 : undefined); } catch (e) { return sendError(res, e && e.message === "Payload too large" ? 413 : 400, e && e.message === "Payload too large" ? "The image is too large" : "Invalid request body"); }
            if (accountsRoute.action === "identity" && (req.method === "PUT" || req.method === "POST")) {
                try {
                    identityStoreRef.update(identityId, body);
                    auditLog.recordAudit({ action: "identity_update", result: "success", admin: session.username, target: identityId });
                    return sendJson(res, 200, { ok: true, identity: viewOf() });
                } catch (e) {
                    auditLog.recordAudit({ action: "identity_update", result: "failed", admin: session.username, target: identityId });
                    return identityError(e, "Failed to save the bot identity");
                }
            }
            if (accountsRoute.action === "identity-avatar" && (req.method === "PUT" || req.method === "POST")) {
                try {
                    identityStoreRef.setAvatar(identityId, decodeAvatarPayload(body && body.data));
                    auditLog.recordAudit({ action: "identity_avatar_set", result: "success", admin: session.username, target: identityId });
                    return sendJson(res, 200, { ok: true, identity: viewOf() });
                } catch (e) {
                    auditLog.recordAudit({ action: "identity_avatar_set", result: "failed", admin: session.username, target: identityId });
                    return identityError(e, "Failed to save the image");
                }
            }
            if (accountsRoute.action === "identity-avatar" && req.method === "DELETE") {
                try {
                    identityStoreRef.removeAvatar(identityId);
                    auditLog.recordAudit({ action: "identity_avatar_remove", result: "success", admin: session.username, target: identityId });
                    return sendJson(res, 200, { ok: true, identity: viewOf() });
                } catch (e) {
                    return identityError(e, "Failed to remove the image");
                }
            }
            if (accountsRoute.action === "identity-reset" && req.method === "POST") {
                try {
                    identityStoreRef.reset(identityId);
                    auditLog.recordAudit({ action: "identity_reset", result: "success", admin: session.username, target: identityId });
                    return sendJson(res, 200, { ok: true, identity: viewOf() });
                } catch (e) {
                    return identityError(e, "Failed to reset the identity");
                }
            }
            return sendError(res, 405, "Method not allowed");
        }

        if (!accountsRoute.accountId && req.method === "GET") {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_VIEW, session, "GET /api/accounts")) return;
            const result = await callSupervisor(res, () => supervisorClient.listAccounts());
            if (result.ok) {
                let list = result.value || [];
                if (isManagerRole(currentUser.role)) list = list.filter((a) => a.ownerUserId && authStore.inManagerScope(currentUser, authStore.getUserById(a.ownerUserId)));
                sendJson(res, 200, { ok: true, accounts: list.map(toDeveloperAccountView) });
            }
            return;
        }

        if (!accountsRoute.accountId && req.method === "POST") {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_MANAGE, session, "POST /api/accounts")) return;
            if (!requireCsrf(req, res, session)) return;
            let body = {};
            try { body = await readJsonBody(req); } catch (e) { return sendError(res, 400, "Invalid request body"); }
            const requestedId = typeof body.accountId === "string" && body.accountId.trim() ? body.accountId.trim() : undefined;
            const result = await callSupervisor(res, () => supervisorClient.createAccount(requestedId));
            if (result.ok) {
                auditLog.recordAudit({ action: "account_create", result: "success", admin: session.username, target: result.value.accountId });
                notifications.notifyAdminAction(`تم إنشاء حساب جديد (${result.value.accountId}) بواسطة ${session.username}.`);
                sendJson(res, 201, { ok: true, account: toDeveloperAccountView(result.value) });
            }
            return;
        }

        if (accountsRoute.accountId && !accountsRoute.action && req.method === "GET") {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_VIEW, session, "GET /api/accounts/:id")) return;
            const result = await callSupervisor(res, () => supervisorClient.getAccount(accountsRoute.accountId));
            if (!result.ok) return;
            if (!result.value) return sendError(res, 404, "Account not found");
            return sendJson(res, 200, { ok: true, account: toDeveloperAccountView(result.value) });
        }

        if (accountsRoute.accountId && accountsRoute.action === "settings" && req.method === "GET") {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_VIEW, session, "GET /api/accounts/:id/settings")) return;
            const result = await callSupervisor(res, () => supervisorClient.getSettings(accountsRoute.accountId));
            if (result.ok) sendJson(res, 200, { ok: true, settings: result.value, options: { modes: DEVELOPER_MODES } });
            return;
        }

        if (accountsRoute.accountId && accountsRoute.action === "settings" && (req.method === "PUT" || req.method === "POST")) {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_MANAGE, session, "PUT /api/accounts/:id/settings")) return;
            if (!requireCsrf(req, res, session)) return;
            let body = {};
            try { body = await readJsonBody(req); } catch (e) { return sendError(res, 400, "Invalid request body"); }
            const v = validateSettingsPatch(body, { role: "developer" });
            if (!v.ok) return sendJson(res, 400, { ok: false, error: "Invalid settings", fields: v.errors });
            const result = await callSupervisor(res, () => supervisorClient.updateSettings(accountsRoute.accountId, v.patch, "developer"));
            if (result.ok) {
                auditLog.recordAudit({ action: "account_settings_update", result: "success", admin: session.username, target: `${accountsRoute.accountId}/${Object.keys(v.patch).join(",")}` });
                sendJson(res, 200, { ok: true, ...result.value });
            }
            return;
        }

        if (accountsRoute.accountId && accountsRoute.action === "logs" && req.method === "GET") {
            if (!requirePermission(res, currentUser, PERM.LOGS_VIEW, session, "GET /api/accounts/:id/logs")) return;
            const found = await callSupervisor(res, () => supervisorClient.getAccount(accountsRoute.accountId));
            if (!found.ok) return;
            if (!found.value) return sendError(res, 404, "Account not found");
            const url = new URL(req.url, "http://internal");
            const beforeParam = url.searchParams.get("before");
            try {
                const page = readLogPage(await createWorkerContext(supervisorClient, accountsRoute.accountId).getHistoryPath(), {
                    beforeOffset: beforeParam ? Number.parseInt(beforeParam, 10) : undefined,
                    category: url.searchParams.get("category") || undefined,
                    search: url.searchParams.get("search") || undefined,
                    limit: config.logsPageSize,
                });
                return sendJson(res, 200, { ok: true, accountId: accountsRoute.accountId, ...page, entries: redactLogEntries(page.entries), categories: LOG_CATEGORIES });
            } catch (e) {
                return sendWorkerError(res, e, "Failed to read logs");
            }
        }

        if (accountsRoute.accountId && accountsRoute.action === "status" && req.method === "GET") {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_VIEW, session, "GET /api/accounts/:id/status")) return;
            const result = await callSupervisor(res, () => supervisorClient.getAccount(accountsRoute.accountId));
            if (!result.ok) return;
            if (!result.value) return sendError(res, 404, "Account not found");
            return sendJson(res, 200, { ok: true, status: result.value.worker?.status || result.value.status, pairing: result.value.worker?.pairing || null });
        }

        if (accountsRoute.accountId && accountsRoute.action === "qr" && req.method === "GET") {
            // A pairing code (and the masked phone number beside it) lets the
            // caller link their own WhatsApp to this account, so read-only
            // accounts.view is not enough - it needs accounts.manage.
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_MANAGE, session, "GET /api/accounts/:id/qr")) return;
            const result = await callSupervisor(res, () => supervisorClient.getAccount(accountsRoute.accountId));
            if (!result.ok) return;
            if (!result.value) return sendError(res, 404, "Account not found");
            const pairing = result.value.worker?.pairing || { state: "idle", phoneNumberMasked: null, code: null, error: null };
            return sendJson(res, 200, { ok: true, pairing });
        }

        if (accountsRoute.accountId && accountsRoute.action === "pair" && req.method === "POST") {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_MANAGE, session, "POST /api/accounts/:id/pair")) return;
            if (!requireCsrf(req, res, session)) return;
            let body = {};
            try { body = await readJsonBody(req); } catch (e) { return sendError(res, 400, "Invalid request body"); }
            const phoneNumber = typeof body.phoneNumber === "string" ? body.phoneNumber.trim() : null;
            if (!phoneNumber) return sendError(res, 400, "phoneNumber is required");
            const code = typeof body.code === "string" && body.code.trim() ? body.code.trim() : undefined;
            const result = await callSupervisor(res, () => supervisorClient.pairAccount(accountsRoute.accountId, phoneNumber, code, {
                actorKind: "dashboard",
                actorId: currentUser?.userId || null,
                isDeveloper: Boolean(currentUser && !currentUser.disabled && isResponsibleRole(currentUser.role)),
                securityCode: typeof body.securityCode === "string" ? body.securityCode.slice(0, 40) : undefined,
            }));
            if (result.ok) {

                auditLog.recordAudit({ action: "account_pair_requested", result: "success", admin: session.username, target: accountsRoute.accountId });
                sendJson(res, 200, { ok: true });
            }
            return;
        }

        if (accountsRoute.accountId && accountsRoute.action === "start" && req.method === "POST") {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_MANAGE, session, "POST /api/accounts/:id/start")) return;
            if (!requireCsrf(req, res, session)) return;
            const result = await callSupervisor(res, () => supervisorClient.startAccount(accountsRoute.accountId));
            if (result.ok) {
                auditLog.recordAudit({ action: "account_start", result: "success", admin: session.username, target: accountsRoute.accountId });
                notifications.notifyAdminAction(`تم تشغيل الحساب ${accountsRoute.accountId} بواسطة ${session.username}.`);
                sendJson(res, 200, { ok: true, account: result.value });
            }
            return;
        }

        if (accountsRoute.accountId && accountsRoute.action === "stop" && req.method === "POST") {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_MANAGE, session, "POST /api/accounts/:id/stop")) return;
            if (!requireCsrf(req, res, session)) return;
            const result = await callSupervisor(res, () => supervisorClient.stopAccount(accountsRoute.accountId));
            if (result.ok) {
                auditLog.recordAudit({ action: "account_stop", result: "success", admin: session.username, target: accountsRoute.accountId });
                notifications.notifyAdminAction(`تم إيقاف الحساب ${accountsRoute.accountId} بواسطة ${session.username}.`);
                sendJson(res, 200, { ok: true });
            }
            return;
        }

        if (accountsRoute.accountId && accountsRoute.action === "clear-session" && req.method === "POST") {
            if (!currentUser.isPrimaryOwner) {
                auditLog.recordAudit({ action: "access_denied", result: "forbidden", admin: session.username, target: `clear_session ${accountsRoute.accountId}` });
                return sendError(res, 403, "Forbidden");
            }
            if (!requireCsrf(req, res, session)) return;
            const result = await callSupervisor(res, () => supervisorClient.clearSession(accountsRoute.accountId));
            if (result.ok) {
                auditLog.recordAudit({ action: "account_clear_session", result: "success", admin: session.username, target: accountsRoute.accountId });
                sendJson(res, 200, { ok: true, account: result.value });
            }
            return;
        }

        if (accountsRoute.accountId && accountsRoute.action === "restart" && req.method === "POST") {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_MANAGE, session, "POST /api/accounts/:id/restart")) return;
            if (!requireCsrf(req, res, session)) return;
            const result = await callSupervisor(res, () => supervisorClient.restartAccount(accountsRoute.accountId));
            if (result.ok) {
                auditLog.recordAudit({ action: "account_restart", result: "success", admin: session.username, target: accountsRoute.accountId });
                notifications.notifyAdminAction(`تم إعادة تشغيل الحساب ${accountsRoute.accountId} بواسطة ${session.username}.`);
                sendJson(res, 200, { ok: true, account: result.value });
            }
            return;
        }

        if (accountsRoute.accountId && !accountsRoute.action && req.method === "DELETE") {
            if (!requirePermission(res, currentUser, PERM.ACCOUNTS_MANAGE, session, "DELETE /api/accounts/:id")) return;
            if (!requireCsrf(req, res, session)) return;
            const before = await supervisorClient.getAccount(accountsRoute.accountId).catch(() => null);
            if (isManagerRole(currentUser.role) && before && !before.ownerUserId) {

                auditLog.recordAudit({ action: "security_violation", result: "forbidden", admin: session.username, target: "manager_overreach" });
                return sendError(res, 403, "A manager cannot delete the system account");
            }
            const result = await callSupervisor(res, () => supervisorClient.deleteAccount(accountsRoute.accountId));
            if (result.ok) {

                if (before?.ownerUserId) {
                    const ownerUser = authStore.getUserById(before.ownerUserId);
                    if (ownerUser && ownerUser.accountId === accountsRoute.accountId) authStore.unlinkAccount(before.ownerUserId);
                }
                if (identityStoreRef) identityStoreRef.remove(accountsRoute.accountId);
                auditLog.recordAudit({ action: "account_delete", result: "success", admin: session.username, target: accountsRoute.accountId });
                notifications.notifyAdminAction(`تم حذف الحساب ${accountsRoute.accountId} بواسطة ${session.username}.`);
                sendJson(res, 200, { ok: true });
            }
            return;
        }

        return sendError(res, 404, "Not found");
    }

    if (pathname === "/api/stats" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.STATS_VIEW, session, "GET /api/stats")) return;
        const target = await resolveAccount(req, res, context);
        if (!target) return;
        try {
            return sendJson(res, 200, { ok: true, accountId: target.accountId, stats: await target.ctx.getStats() });
        } catch (e) {
            return sendWorkerError(res, e, "Failed to read statistics");
        }
    }

    if (pathname.startsWith("/api/commands")) {
        if (!commandsRoutes) return sendError(res, 503, "Command control needs the central dashboard");
        const handled = await commandsRoutes(req, res, pathname, { session, user: currentUser });
        if (handled) return;
    }

    if (pathname === "/api/plugins" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.PLUGINS_VIEW, session, "GET /api/plugins")) return;
        const target = await resolveAccount(req, res, context);
        if (!target) return;
        try {
            const plugins = await loadPluginSummary(target.ctx);
            const lastReload = target.ctx.getLastPluginReload ? await target.ctx.getLastPluginReload() : null;
            return sendJson(res, 200, { ok: true, accountId: target.accountId, plugins, lastReload });
        } catch (e) {
            return sendWorkerError(res, e, "Failed to list plugins");
        }
    }

    if (pathname === "/api/plugins/enable" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.PLUGINS_MANAGE, session, "POST /api/plugins/enable")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        const command = typeof body.plugin === "string" ? body.plugin.toLowerCase().trim() : null;
        if (!command) return sendError(res, 400, "plugin is required");

        const target = await resolveAccount(req, res, context, { mutating: true });
        if (!target) return;
        let result;
        try {
            result = target.ctx.setPluginEnabled ? await target.ctx.setPluginEnabled(command, true, session.username, isDeveloperRole(currentUser.role)) : { ok: false, reason: "not_supported" };
        } catch (e) {
            auditLog.recordAudit({ action: "plugin_enable", result: "failed", admin: session.username, target: auditTarget(target, command) });
            return sendWorkerError(res, e, "Failed to update the plugin state");
        }
        auditLog.recordAudit({ action: "plugin_enable", result: result.ok ? "success" : "failed", admin: session.username, target: auditTarget(target, command) });
        if (result.ok) notifications.notifyAdminAction(`${notePrefix(target)}تم تفعيل البلوجن الخاص بالأمر "${command}" بواسطة ${session.username}.`);
        return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === "/api/plugins/disable" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.PLUGINS_MANAGE, session, "POST /api/plugins/disable")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        const command = typeof body.plugin === "string" ? body.plugin.toLowerCase().trim() : null;
        if (!command) return sendError(res, 400, "plugin is required");

        const target = await resolveAccount(req, res, context, { mutating: true });
        if (!target) return;
        let result;
        try {
            result = target.ctx.setPluginEnabled ? await target.ctx.setPluginEnabled(command, false, session.username, isDeveloperRole(currentUser.role)) : { ok: false, reason: "not_supported" };
        } catch (e) {
            auditLog.recordAudit({ action: "plugin_disable", result: "failed", admin: session.username, target: auditTarget(target, command) });
            return sendWorkerError(res, e, "Failed to update the plugin state");
        }
        auditLog.recordAudit({ action: "plugin_disable", result: result.ok ? "success" : "failed", admin: session.username, target: auditTarget(target, command) });
        if (result.ok) notifications.notifyAdminAction(`${notePrefix(target)}تم تعطيل البلوجن الخاص بالأمر "${command}" بواسطة ${session.username}.`);
        return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === "/api/plugins/protection" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.PLUGINS_MANAGE, session, "POST /api/plugins/protection")) return;
        if (!requireCsrf(req, res, session)) return;
        if (!isDeveloperRole(currentUser.role)) return sendError(res, 403, "Only the developer can change plugin protection");
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        const command = typeof body.plugin === "string" ? body.plugin.toLowerCase().trim() : null;
        if (!command) return sendError(res, 400, "plugin is required");
        if (typeof body.protected !== "boolean") return sendError(res, 400, "protected must be true or false");

        const target = await resolveAccount(req, res, context, { mutating: true });
        if (!target) return;
        let plugins;
        try {
            plugins = await loadPluginSummary(target.ctx);
        } catch (e) {
            return sendWorkerError(res, e, "Failed to list plugins");
        }
        const change = changePluginProtection(plugins, command, body.protected, session.username);
        if (change.status === 404) return sendError(res, 404, "Plugin not found");
        const result = change.body;
        auditLog.recordAudit({ action: body.protected ? "plugin_protect" : "plugin_unprotect", result: result.ok ? "success" : "failed", admin: session.username, target: auditTarget(target, command) });
        if (result.ok) notifications.notifyAdminAction(`${notePrefix(target)}تم ${body.protected ? "تفعيل الحماية على" : "إلغاء الحماية عن"} البلوجن الخاص بالأمر "${command}" بواسطة ${session.username}.`);
        return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === "/api/plugins/reload" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.PLUGINS_MANAGE, session, "POST /api/plugins/reload")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        const targetCommand = typeof body.plugin === "string" ? body.plugin.toLowerCase().trim() : null;

        const target = await resolveAccount(req, res, context, { mutating: true });
        if (!target) return;
        try {

            await target.ctx.reloadAllPlugins();
            auditLog.recordAudit({ action: "plugin_reload", result: "success", admin: session.username, target: auditTarget(target, targetCommand || "all") });

            if (targetCommand) {
                const found = typeof target.ctx.hasPluginCommand === "function"
                    ? Boolean(await target.ctx.hasPluginCommand(targetCommand))
                    : Object.prototype.hasOwnProperty.call(target.ctx.getPlugins(), targetCommand);
                return sendJson(res, 200, {
                    ok: true,
                    message: found
                        ? `Reload successful. Command "${targetCommand}" is loaded.`
                        : `Reload completed, but "${targetCommand}" was not found afterward.`,
                    reloaded: found,
                });
            }
            return sendJson(res, 200, { ok: true, message: "All plugins reloaded successfully." });
        } catch (err) {
            auditLog.recordAudit({ action: "plugin_reload", result: "failed", admin: session.username, target: auditTarget(target, targetCommand || "all") });

            if (err?.code && err.code !== "WORKER_ERROR") return sendWorkerError(res, err, "Reload failed");
            return sendJson(res, 200, {
                ok: false,
                message: `Reload failed: ${sanitizeErrorMessage(err?.message) || "unknown error"}`,
            });
        }
    }

    if (pathname === "/api/logs" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.LOGS_VIEW, session, "GET /api/logs")) return;
        const url = new URL(req.url, "http://internal");
        const category = url.searchParams.get("category") || undefined;
        const search = url.searchParams.get("search") || undefined;
        const beforeParam = url.searchParams.get("before");
        const dateFrom = url.searchParams.get("dateFrom");
        const dateTo = url.searchParams.get("dateTo");

        const target = await resolveAccount(req, res, context);
        if (!target) return;
        try {
            const page = readLogPage(await target.ctx.getHistoryPath(), {
                beforeOffset: beforeParam ? Number.parseInt(beforeParam, 10) : undefined,
                category,
                search,
                dateFrom: dateFrom ? Date.parse(dateFrom) : undefined,
                dateTo: dateTo ? Date.parse(dateTo) : undefined,
                limit: config.logsPageSize,
            });

            return sendJson(res, 200, { ok: true, accountId: target.accountId, ...page, entries: redactLogEntries(page.entries), categories: LOG_CATEGORIES });
        } catch (e) {
            return sendWorkerError(res, e, "Failed to read logs");
        }
    }

    if (pathname === "/api/health" && req.method === "GET") {
        // Account-scoped like /api/status; it used to have no permission check
        // at all, so any signed-in session could read a bot's health.
        if (!requirePermission(res, currentUser, PERM.STATS_VIEW, session, "GET /api/health")) return;
        const target = await resolveAccount(req, res, context);
        if (!target) return;
        try {
            return sendJson(res, 200, { ok: true, accountId: target.accountId, health: target.ctx.getHealth ? await target.ctx.getHealth() : null });
        } catch (e) {
            return sendWorkerError(res, e, "Failed to read health");
        }
    }

    if (pathname === "/api/watchdog" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.LOGS_VIEW, session, "GET /api/watchdog")) return;
        const target = await resolveAccount(req, res, context);
        if (!target) return;
        try {
            return sendJson(res, 200, { ok: true, accountId: target.accountId, watchdog: target.ctx.getWatchdogReport ? await target.ctx.getWatchdogReport() : null });
        } catch (e) {
            return sendWorkerError(res, e, "Failed to read watchdog report");
        }
    }

    if (pathname === "/api/recovery" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.LOGS_VIEW, session, "GET /api/recovery")) return;
        const url = new URL(req.url, "http://internal");
        const beforeParam = url.searchParams.get("before");
        try {
            const page = recoveryLog.readRecoveryPage({
                beforeOffset: beforeParam ? Number.parseInt(beforeParam, 10) : undefined,
                limit: 100,
            });

            const accountFilter = url.searchParams.get("account");
            if (accountFilter) {
                if (!ACCOUNT_ID_PATTERN.test(accountFilter)) return sendError(res, 400, "Invalid account id");
                page.entries = (page.entries || []).filter((e) => e.accountId === accountFilter);
            }
            return sendJson(res, 200, { ok: true, ...page });
        } catch (e) {
            return sendError(res, 500, "Failed to read recovery history");
        }
    }

    if (pathname === "/api/system/restart" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.BOT_CONTROL, session, "POST /api/system/restart")) return;
        if (!requireCsrf(req, res, session)) return;
        const target = await resolveAccount(req, res, context, { mutating: true });
        if (!target) return;
        if (typeof target.ctx.restartBot !== "function") {
            return sendError(res, 501, "Restart is not available for this bot instance");
        }
        auditLog.recordAudit({ action: "bot_restart", result: "requested", admin: session.username, target: target.accountId });

        sendJson(res, 200, { ok: true, accountId: target.accountId, message: "Restart requested." });
        Promise.resolve()
            .then(() => target.ctx.restartBot(session.username))
            .catch((e) => console.warn(`[dashboard] restart of ${target.accountId || "bot"} failed: ${sanitizeErrorMessage(e?.message)}`));
        return;
    }

    if (pathname === "/api/stats/advanced" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.STATS_VIEW, session, "GET /api/stats/advanced")) return;
        const target = await resolveAccount(req, res, context);
        if (!target) return;
        try {
            return sendJson(res, 200, { ok: true, accountId: target.accountId, stats: target.ctx.getAdvancedStats ? await target.ctx.getAdvancedStats() : null });
        } catch (e) {
            return sendWorkerError(res, e, "Failed to read advanced statistics");
        }
    }

    if (pathname === "/api/alerts" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.ALERTS_VIEW, session, "GET /api/alerts")) return;
        const target = await resolveAccount(req, res, context);
        if (!target) return;
        try {
            const inputs = (target.ctx.getAlertInputs ? await target.ctx.getAlertInputs() : null) || {};
            inputs.dashboardErrorTimestamps = [...dashboardErrorTimestamps];
            return sendJson(res, 200, { ok: true, accountId: target.accountId, alerts: alertsEngine.evaluate(inputs) });
        } catch (e) {
            return sendWorkerError(res, e, "Failed to evaluate alerts");
        }
    }

    if (pathname === "/api/config" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.SETTINGS_VIEW, session, "GET /api/config")) return;
        try {
            return sendJson(res, 200, { ok: true, values: settingsStore.getSettings(), schema: settingsStore.getSchema() });
        } catch (e) {
            return sendError(res, 500, "Failed to read configuration");
        }
    }

    if (pathname === "/api/config" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.SETTINGS_MANAGE, session, "POST /api/config")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        const { applied, errors } = settingsStore.updateSettings(body);
        auditLog.recordAudit({
            action: "config_change",
            result: Object.keys(errors).length ? "partial" : "success",
            admin: session.username,
            target: Object.keys(applied).join(",") || null,
        });
        if (Object.keys(applied).length) notifications.notifyAdminAction(`تم تعديل إعدادات: ${Object.keys(applied).join(", ")} بواسطة ${session.username}.`);
        return sendJson(res, 200, { ok: Object.keys(errors).length === 0, applied, errors, values: settingsStore.getSettings() });
    }

    if (pathname === "/api/audit" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.AUDIT_VIEW, session, "GET /api/audit")) return;
        const url = new URL(req.url, "http://internal");
        const beforeParam = url.searchParams.get("before");
        const filterKeys = ["q", "action", "result", "admin", "target", "from", "to"];
        if (filterKeys.some((k) => url.searchParams.get(k))) {
            const filters = Object.fromEntries(filterKeys.map((k) => [k, url.searchParams.get(k) || undefined]));
            return sendJson(res, 200, { ok: true, entries: auditLog.searchAudit({ ...filters, limit: 500 }), nextOffset: null, done: true });
        }
        try {
            const page = auditLog.readAuditPage({
                beforeOffset: beforeParam ? Number.parseInt(beforeParam, 10) : undefined,
                limit: 100,
            });
            return sendJson(res, 200, { ok: true, ...page });
        } catch (e) {
            return sendError(res, 500, "Failed to read audit log");
        }
    }

    if (pathname === "/api/audit/export" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.AUDIT_EXPORT, session, "GET /api/audit/export")) return;
        const url = new URL(req.url, "http://internal");
        const filters = Object.fromEntries(["q", "action", "result", "admin", "target", "from", "to"].map((k) => [k, url.searchParams.get(k) || undefined]));
        const entries = auditLog.searchAudit({ ...filters, limit: 5000 });
        auditLog.recordAudit({ action: "audit_export", result: "success", admin: session.username, target: `${entries.length} rows` });
        const asJson = url.searchParams.get("format") === "json";
        const body = asJson ? JSON.stringify(entries, null, 2) : auditLog.auditToCsv(entries);
        res.writeHead(200, {
            "Content-Type": asJson ? "application/json; charset=utf-8" : "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="audit-log.${asJson ? "json" : "csv"}"`,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        });
        return res.end(body);
    }

    if (pathname === "/api/scheduler/tasks" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.SCHEDULER_MANAGE, session, "GET /api/scheduler/tasks")) return;
        try {
            return sendJson(res, 200, { ok: true, tasks: scheduler.listTasks(), allowedActions: scheduler.getAllowedActionTypes() });
        } catch (e) {
            return sendError(res, 500, "Failed to list tasks");
        }
    }

    if (pathname === "/api/scheduler/tasks" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.SCHEDULER_MANAGE, session, "POST /api/scheduler/tasks")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        const result = scheduler.createTask(body || {});
        auditLog.recordAudit({ action: "scheduler_create", result: result.ok ? "success" : "failed", admin: session.username, target: result.task?.id || body?.name || null });
        return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === "/api/scheduler/tasks/update" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.SCHEDULER_MANAGE, session, "POST /api/scheduler/tasks/update")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (!body.id) return sendError(res, 400, "id is required");
        const result = scheduler.updateTask(body.id, body);
        auditLog.recordAudit({ action: "scheduler_update", result: result.ok ? "success" : "failed", admin: session.username, target: body.id });
        return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === "/api/scheduler/tasks/delete" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.SCHEDULER_MANAGE, session, "POST /api/scheduler/tasks/delete")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (!body.id) return sendError(res, 400, "id is required");
        const result = scheduler.deleteTask(body.id);
        auditLog.recordAudit({ action: "scheduler_delete", result: result.ok ? "success" : "failed", admin: session.username, target: body.id });
        return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === "/api/scheduler/tasks/run" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.SCHEDULER_MANAGE, session, "POST /api/scheduler/tasks/run")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (!body.id) return sendError(res, 400, "id is required");
        try {

            const result = await scheduler.runTask(body.id, schedulerContext(context));
            auditLog.recordAudit({ action: "scheduler_run", result: result.ok ? "success" : "failed", admin: session.username, target: body.id });
            return sendJson(res, result.ok ? 200 : 400, result);
        } catch (e) {
            return sendError(res, 500, "Failed to run task");
        }
    }

    if (pathname === "/api/backups" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.BACKUPS_MANAGE, session, "GET /api/backups")) return;
        try {
            return sendJson(res, 200, { ok: true, backups: backup.listBackups() });
        } catch (e) {
            return sendError(res, 500, "Failed to list backups");
        }
    }

    if (pathname === "/api/backups" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.BACKUPS_MANAGE, session, "POST /api/backups")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        const target = await resolveAccount(req, res, context, { mutating: true });
        if (!target) return;
        let snapshot;
        try {
            snapshot = await snapshotAccountState(target);
        } catch (e) {
            return sendWorkerError(res, e, "Failed to read the account state for the backup");
        }
        const result = backup.createBackup(snapshot, body?.name);
        auditLog.recordAudit({ action: "backup_create", result: result.ok ? "success" : "failed", admin: session.username, target: auditTarget(target, result.manifest?.id || null) });
        notifications.notifyBackupResult(result.ok ? `${notePrefix(target)}تم إنشاء نسخة احتياطية بواسطة ${session.username}.` : `${notePrefix(target)}فشل إنشاء نسخة احتياطية: ${result.reason}`, result.ok);
        return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === "/api/backups/delete" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.BACKUPS_MANAGE, session, "POST /api/backups/delete")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (!body.id) return sendError(res, 400, "id is required");
        const result = backup.deleteBackup(body.id);
        auditLog.recordAudit({ action: "backup_delete", result: result.ok ? "success" : "failed", admin: session.username, target: body.id });
        return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === "/api/backups/restore" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.BACKUPS_MANAGE, session, "POST /api/backups/restore")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (!body.id) return sendError(res, 400, "id is required");
        const target = await resolveAccount(req, res, context, { mutating: true });
        if (!target) return;
        try {

            const owner = centralMode ? backup.getBackupAccountId(body.id) : null;
            if (owner && owner !== target.accountId) {
                auditLog.recordAudit({ action: "backup_restore", result: "failed", admin: session.username, target: auditTarget(target, body.id) });
                return sendError(res, 400, "This backup belongs to a different account");
            }
            const snapshot = await snapshotAccountState(target);
            const result = backup.restoreBackup(body.id, snapshot);
            if (result.ok && snapshot.pendingPluginState !== undefined) {

                try {
                    await target.ctx.importPluginState(snapshot.pendingPluginState);
                } catch (e) {
                    result.ok = false;
                    result.reason = "restore_failed_partway";
                    result.error = sanitizeErrorMessage(e?.message);
                }
            }
            auditLog.recordAudit({ action: "backup_restore", result: result.ok ? "success" : "failed", admin: session.username, target: auditTarget(target, body.id) });
            notifications.notifyBackupResult(result.ok ? `${notePrefix(target)}تم استرجاع النسخة الاحتياطية ${body.id} بواسطة ${session.username}.` : `${notePrefix(target)}فشل الاسترجاع: ${result.reason}`, result.ok);
            return sendJson(res, result.ok ? 200 : 400, result);
        } catch (e) {
            return sendWorkerError(res, e, "Failed to restore backup");
        }
    }

    if (pathname === "/api/users" && req.method === "GET") {
        if (!requirePermission(res, currentUser, PERM.USERS_MANAGE, session, "GET /api/users")) return;
        try {
            const all = authStore.listUsers();
            const byId = new Map(all.map((u) => [u.userId, u]));
            let visible = all;
            if (isManagerRole(currentUser.role)) visible = authStore.listManagedBy(currentUser);
            else if (currentUser.role === ROLES.ADMIN) visible = all.filter((u) => u.role !== ROLES.OWNER || u.username === currentUser.username);
            const users = visible.map((u) => ({ ...u, roleLabel: roleLabel(u.role), managerName: u.managerId ? byId.get(u.managerId)?.username || null : null }));
            return sendJson(res, 200, { ok: true, users, assignableRoles: assignableRolesFor(currentUser.role) });
        } catch (e) {
            return sendError(res, 500, "Failed to list users");
        }
    }

    if (pathname === "/api/users" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.USERS_MANAGE, session, "POST /api/users")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (isManagerRole(currentUser.role) && body.role === undefined) body.role = ROLES.USER;
        if (managerOverreach(res, currentUser, session, null, body.role)) return;
        let managerId = null;
        if (isManagerRole(currentUser.role)) managerId = currentUser.userId;
        else if (typeof body.managerUsername === "string" && body.managerUsername) {
            if (!roleHasPermission(currentUser.role, PERM.MANAGERS_ASSIGN)) return sendError(res, 403, "Forbidden - your role does not have this permission");
            managerId = authStore.getUser(body.managerUsername)?.userId || null;
            if (!managerId) return sendError(res, 400, "Manager not found.");
        }
        try {
            const created = authStore.createUser({
                username: body.username,
                password: body.password,
                role: body.role,
                createdBy: session.username,
                managerId,
            });

            if (created.role === ROLES.USER) {
                try {
                    await saas.provisioner.ensureProvisioned(created);
                } catch (pe) {
                    authStore.removeUserById(created.userId);
                    auditLog.recordAudit({ action: "user_created", result: "failed", admin: session.username, target: body.username || null });
                    const mapped = mapAccountError(pe, "Failed to create the user's bot account", 500);
                    return sendError(res, mapped.status === 400 ? 500 : mapped.status, mapped.status === 400 ? "Failed to create the user's bot account" : mapped.message);
                }
            }
            auditLog.recordAudit({ action: "user_created", result: "success", admin: session.username, target: `${created.username} (${created.role})` });
            notifications.notifyAdminAction(`تم إنشاء مستخدم جديد للـ Dashboard: ${created.username} (${roleLabel(created.role)}) بواسطة ${session.username}.`);
            return sendJson(res, 200, { ok: true, user: { ...(authStore.getUser(created.username) || created), roleLabel: roleLabel(created.role) } });
        } catch (e) {
            auditLog.recordAudit({ action: "user_created", result: "failed", admin: session.username, target: body.username || null });
            if (e instanceof AuthError) return sendError(res, 400, e.message);
            return sendError(res, 500, "Failed to create user");
        }
    }

    if (pathname === "/api/users/role" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.USERS_MANAGE, session, "POST /api/users/role")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (managerOverreach(res, currentUser, session, body.username, body.role)) return;
        try {
            let updated = authStore.changeRole(body.username, body.role);

            if (updated.role === ROLES.USER && updated.provisioning !== "complete") {
                try {
                    updated = (await saas.provisioner.ensureProvisioned(updated)).user;
                } catch (pe) {
                    auditLog.recordAudit({ action: "role_changed", result: "failed", admin: session.username, target: `${body.username} -> ${body.role} (provisioning)` });
                    const mapped = mapAccountError(pe, "Role saved, but the bot account could not be created yet", 503);
                    return sendError(res, mapped.status === 400 ? 503 : mapped.status, mapped.status === 400 ? "Role saved, but the bot account could not be created yet" : mapped.message);
                }
            }
            auditLog.recordAudit({ action: "role_changed", result: "success", admin: session.username, target: `${body.username} -> ${body.role}` });
            notifications.notifyAdminAction(`تم تغيير صلاحية ${body.username} إلى ${roleLabel(body.role)} بواسطة ${session.username}.`);
            return sendJson(res, 200, { ok: true, user: { ...updated, roleLabel: roleLabel(updated.role) } });
        } catch (e) {
            auditLog.recordAudit({ action: "role_changed", result: "failed", admin: session.username, target: body.username || null });
            if (e instanceof AuthError) return sendError(res, e.code === "not_found" ? 404 : 400, e.message);
            return sendError(res, 500, "Failed to change role");
        }
    }

    if (pathname === "/api/users/manager" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.MANAGERS_ASSIGN, session, "POST /api/users/manager")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        const before = authStore.getUser(String(body.username || ""));
        try {
            const updated = authStore.setManager(String(body.username || ""), body.manager ? String(body.manager) : null, session.username);
            auditLog.recordAudit({ action: "manager_assigned", result: "success", admin: session.username, target: `${updated.username}: ${before?.managerId || "-"} -> ${updated.managerId || "-"}` });
            return sendJson(res, 200, { ok: true, user: { ...updated, roleLabel: roleLabel(updated.role) } });
        } catch (e) {
            auditLog.recordAudit({ action: "manager_assigned", result: "failed", admin: session.username, target: String(body.username || "") });
            if (e instanceof AuthError) return sendError(res, e.code === "not_found" ? 404 : 400, e.message);
            return sendError(res, 500, "Failed to assign manager");
        }
    }

    if (pathname === "/api/users/disable" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.USERS_MANAGE, session, "POST /api/users/disable")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (managerOverreach(res, currentUser, session, body.username)) return;
        try {
            const updated = authStore.setDisabled(body.username, Boolean(body.disabled), session.username);

            if (updated.disabled) sessionStore.destroyAllForUser(updated.username);
            auditLog.recordAudit({ action: updated.disabled ? "user_disabled" : "user_enabled", result: "success", admin: session.username, target: body.username });
            notifications.notifyAdminAction(`تم ${updated.disabled ? "تعطيل" : "تفعيل"} المستخدم ${body.username} بواسطة ${session.username}.`);
            return sendJson(res, 200, { ok: true, user: { ...updated, roleLabel: roleLabel(updated.role) } });
        } catch (e) {
            auditLog.recordAudit({ action: "user_disabled", result: "failed", admin: session.username, target: body.username || null });
            if (e instanceof AuthError) return sendError(res, e.code === "not_found" ? 404 : 400, e.message);
            return sendError(res, 500, "Failed to update user");
        }
    }

    if (pathname === "/api/users/delete" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.USERS_MANAGE, session, "POST /api/users/delete")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (managerOverreach(res, currentUser, session, body.username)) return;
        try {
            const target = authStore.getUser(body.username);
            if (target && target.role === ROLES.USER) {

                if (target.username === session.username) throw new AuthError("You cannot delete your own account.", "cannot_self_delete");
                await saas.provisioner.deprovisionUser(target);
            } else {
                authStore.deleteUser(body.username, session.username);
            }
            sessionStore.destroyAllForUser(body.username);
            auditLog.recordAudit({ action: "user_deleted", result: "success", admin: session.username, target: body.username });
            notifications.notifyAdminAction(`تم حذف المستخدم ${body.username} بواسطة ${session.username}.`);
            return sendJson(res, 200, { ok: true });
        } catch (e) {
            auditLog.recordAudit({ action: "user_deleted", result: "failed", admin: session.username, target: body.username || null });
            if (e instanceof AuthError) return sendError(res, e.code === "not_found" ? 404 : 400, e.message);
            return sendError(res, 500, "Failed to delete user");
        }
    }

    if (pathname === "/api/users/reset-password" && req.method === "POST") {
        if (!requirePermission(res, currentUser, PERM.USERS_MANAGE, session, "POST /api/users/reset-password")) return;
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (managerOverreach(res, currentUser, session, body.username)) return;
        if (body.username === currentUser.username) {
            auditLog.recordAudit({ action: "password_reset", result: "forbidden", admin: session.username, target: body.username });
            return sendError(res, 403, "Use the change-password option for your own account");
        }
        try {
            authStore.resetPassword(body.username, body.newPassword, { temporary: true });

            sessionStore.destroyAllForUser(body.username);
            auditLog.recordAudit({ action: "password_reset", result: "success", admin: session.username, target: body.username });
            return sendJson(res, 200, { ok: true });
        } catch (e) {
            auditLog.recordAudit({ action: "password_reset", result: "failed", admin: session.username, target: body.username || null });
            if (e instanceof AuthError) return sendError(res, e.code === "not_found" ? 404 : 400, e.message);
            return sendError(res, 500, "Failed to reset password");
        }
    }

    if (pathname === "/api/account/sessions" && req.method === "GET") {
        try {
            return sendJson(res, 200, { ok: true, sessions: sessionStore.listForUser(session.username, currentSid) });
        } catch (e) {
            return sendError(res, 500, "Failed to list sessions");
        }
    }

    if (pathname === "/api/account/sessions/revoke" && req.method === "POST") {
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (!body.id) return sendError(res, 400, "id is required");
        const revoked = sessionStore.revokeByPublicId(session.username, body.id);
        auditLog.recordAudit({ action: "session_revoked", result: revoked ? "success" : "failed", admin: session.username, target: body.id });
        return sendJson(res, revoked ? 200 : 404, { ok: revoked });
    }

    if (pathname === "/api/account/change-username" && req.method === "POST") {
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        if (isPrimaryBotUser(currentUser)) return sendError(res, 403, "This account's username is linked to the main bot and cannot be changed");
        try {
            const updated = authStore.changeOwnUsername(session.username, body.password, body.newUsername);
            sessionStore.renameUser(session.username, updated.username);
            auditLog.recordAudit({ action: "username_change", result: "success", admin: updated.username, target: session.username });
            return sendJson(res, 200, { ok: true, username: updated.username });
        } catch (e) {
            auditLog.recordAudit({ action: "username_change", result: "failed", admin: session.username, target: null });
            if (e instanceof AuthError) return sendError(res, e.code === "duplicate_username" ? 409 : 400, e.message);
            return sendError(res, 500, "Failed to change username");
        }
    }

    if (pathname === "/api/account/change-password" && req.method === "POST") {
        if (!requireCsrf(req, res, session)) return;
        let body = {};
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return sendError(res, 400, "Invalid request body");
        }
        try {
            authStore.changeOwnPassword(session.username, body.currentPassword, body.newPassword);

            const revokedCount = sessionStore.destroyAllForUser(session.username, currentSid);
            auditLog.recordAudit({ action: "password_change", result: "success", admin: session.username, target: revokedCount ? `${revokedCount} other session(s) revoked` : null });
            return sendJson(res, 200, { ok: true, otherSessionsRevoked: revokedCount });
        } catch (e) {
            auditLog.recordAudit({ action: "password_change", result: "failed", admin: session.username, target: null });
            if (e instanceof AuthError) return sendError(res, 400, e.message);
            return sendError(res, 500, "Failed to change password");
        }
    }

    if (pathname === "/api/account/activity" && req.method === "GET") {
        const SECURITY_ACTIONS = new Set(["dashboard_login", "dashboard_logout", "password_change", "password_reset", "session_revoked"]);
        try {
            const page = auditLog.readAuditPage({ limit: 500 });
            const events = page.entries.filter((e) => e.admin === session.username && SECURITY_ACTIONS.has(e.action)).slice(0, 50);
            return sendJson(res, 200, { ok: true, events });
        } catch (e) {
            return sendError(res, 500, "Failed to read account activity");
        }
    }

    if (pathname === "/api/notifications" && req.method === "GET") {
        const url = new URL(req.url, "http://internal");
        const since = url.searchParams.get("since");
        try {
            const result = since ? notifications.listSince(since) : notifications.listRecent(50);
            return sendJson(res, 200, { ok: true, ...result });
        } catch (e) {
            return sendError(res, 500, "Failed to read notifications");
        }
    }

    return sendError(res, 404, "Not found");
}

const USER_PAGES = new Set(["/my", "/my/bot", "/my/identity", "/my/whatsapp", "/my/plugins", "/my/stats", "/my/settings", "/my/logs", "/my/account", "/my/report", "/my/help", "/my/developers"]);

function redirect(res, location) {
    res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
    res.end();
}

function redirectWith(res, location, headers = {}) {
    res.writeHead(302, { Location: location, "Cache-Control": "no-store", ...headers });
    res.end();
}

function routePage(req, res, pathname) {
    if (pathname === "/guide") return servePage(res, "guide.html");
    if (pathname === "/robots.txt") return serveStatic(res, path.join(PUBLIC_DIR, "robots.txt"));
    if (pathname === "/sitemap.xml") return serveStatic(res, path.join(PUBLIC_DIR, "sitemap.xml"));
    if (pathname === "/favicon.ico") return serveStatic(res, path.join(PUBLIC_DIR, "favicon.ico"));

    const pageMap = {
        "/": "index.html",
        "/login": "login.html",
        "/statistics": "statistics.html",
        "/plugins": "plugins.html",
        "/commands": "commands.html",
        "/logs": "logs.html",
        "/controls": "controls.html",

        "/alerts": "alerts.html",
        "/scheduler": "scheduler.html",
        "/settings": "settings.html",
        "/audit": "audit.html",
        "/backups": "backups.html",

        "/users": "users.html",
        "/account": "account.html",

        "/accounts": "accounts.html",
        "/health": "health.html",

        "/reports": "reports.html",
        "/kb": "kb.html",

        "/developers": "developers.html",
        "/dev-center": "devcenter.html",
    };

    let role = null;
    try {
        const { session } = getSessionFromRequest(req);
        const u = session && authStoreRef ? authStoreRef.getUser(session.username) : null;
        role = u && !u.disabled ? u.role : null;
    } catch (e) { role = null; }

    if (role && (USER_PAGES.has(pathname) || pageMap[pathname])) {
        const { session } = getSessionFromRequest(req);
        if (authStoreRef.getUser(session.username)?.mustChangePassword) return servePage(res, "change-password.html");
    }

    if (pathname === "/" && !role) return servePage(res, "landing.html");

    if (USER_PAGES.has(pathname)) {
        if (!role) return redirect(res, "/login");
        if (!canOwnBot(role)) return redirect(res, "/");
        return servePage(res, "my.html");
    }
    if (isUserRole(role) && pageMap[pathname] && pathname !== "/login") {
        return redirect(res, pathname === "/account" ? "/my/account" : "/my");
    }
    if (role && pathname === "/login") return redirect(res, isUserRole(role) ? "/my" : "/");
    if (pageMap[pathname]) return servePage(res, pageMap[pathname]);

    if (pathname.startsWith("/assets/")) {
        const rest = pathname.slice("/assets/".length);
        const filePath = safeStaticPath(rest);
        if (!filePath) return sendError(res, 400, "Invalid path");
        return serveStatic(res, filePath);
    }
    return sendError(res, 404, "Not found");
}

export function startDashboard(context, options = {}) {
    const config = loadConfig();
    if (!config.enabled) {
        console.log("[Dashboard] Disabled via configuration (DASHBOARD_ENABLED=false). Skipping startup.");
        return null;
    }

    if (httpServer) {
        console.warn("[Dashboard] Already running - ignoring a second startDashboard() call.");
        return httpServer;
    }
    if (options.supervisor) {
        supervisorClient = options.supervisor;
        centralMode = true;
        context = null;
    } else {
        supervisorClient = defaultSupervisorClient;
        centralMode = false;
    }

    fs.mkdirSync(DATA_DIR, { recursive: true });
    const authStore = createAuthStore(DATA_DIR);

    const wantedAccounts = [{ username: config.bootstrapUsername, password: config.bootstrapPassword, isPrimaryOwner: true }];
    if (config.bootstrapUsername2) {
        wantedAccounts.push({ username: config.bootstrapUsername2, password: config.bootstrapPassword2, role: ROLES.ADMIN });
    }
    const bootstrap = authStore.ensureAccounts(wantedAccounts);
    if (bootstrap.createdAccounts.length) {
        console.log("========================================================");
        console.log(" [Dashboard] Admin account(s) created.");
        for (const acc of bootstrap.createdAccounts) {
            console.log(` [Dashboard] Username: ${acc.username} (${roleLabel(acc.role)})`);
            if (acc.generatedPassword) {
                console.log(` [Dashboard] Password: ${acc.generatedPassword}  (shown once, not stored in plain text)`);
            } else {
                console.log(` [Dashboard] Password: <as configured via environment variable>`);
            }
        }
        console.log("========================================================");
    }

    sessionStore = createSessionStore(config.sessionTtlMs);
    googleAuth = createGoogleOAuth(config.googleOAuth);
    if (googleAuth.enabled) {
        console.log(`[Dashboard] Google sign-in is enabled for ${config.googleOAuth.allowedEmails.length} allowlisted email(s).`);
    }
    const limiter = createLoginLimiter({
        maxAttempts: config.maxLoginAttempts,
        lockoutMs: config.lockoutMs,
    });

    const registerLimiter = createLoginLimiter({ maxAttempts: config.registerMaxFailures, lockoutMs: 15 * 60 * 1000 });

    const actionLimiter = createActionRateLimiter({
        windowMs: Number.parseInt(process.env.DASHBOARD_ACTION_RATE_WINDOW_MS, 10) || 60_000,
        maxActions: Number.parseInt(process.env.DASHBOARD_ACTION_RATE_MAX, 10) || 20,
    });

    authStoreRef = authStore;
    try { bindPrimaryBotUsers(authStore); } catch (e) { console.error("[dashboard] primary bot binding failed:", e?.message || e); }
    identityStoreRef = createIdentityStore(DATA_DIR);
    saas = null;
    commandsRoutes = null;
    if (centralMode) {

        const supervisorProxy = {
            ensureOwnerAccount: (ownerUserId) => supervisorClient.ensureOwnerAccount(ownerUserId),
            listAccounts: () => supervisorClient.listAccounts(),
            deleteAccount: (accountId) => supervisorClient.deleteAccount(accountId),
        };
        const AUDITED_PROVISIONING_EVENTS = new Set(["account.provisioning.failed", "account.provisioning.rollback_failed", "user.registration.rolled_back", "user.registration.rollback_incomplete"]);
        const provisioner = createProvisioner({
            authStore,
            supervisor: supervisorProxy,

            onEvent: (event, detail) => {
                if (AUDITED_PROVISIONING_EVENTS.has(event)) {
                    auditLog.recordAudit({ action: event.replace(/\./g, "_"), result: "failed", admin: null, target: detail?.accountId || detail?.userId || null });
                }
            },
        });
        const fixedWindow = (envMs, envMax, defMs, defMax) => createActionRateLimiter({
            windowMs: Number.parseInt(process.env[envMs], 10) || defMs,
            maxActions: Number.parseInt(process.env[envMax], 10) || defMax,
        });
        const pairLimiter = fixedWindow("DASHBOARD_PAIR_RATE_WINDOW_MS", "DASHBOARD_PAIR_RATE_MAX", 10 * 60_000, 5);
        const settingsLimiter = fixedWindow("DASHBOARD_SETTINGS_RATE_WINDOW_MS", "DASHBOARD_SETTINGS_RATE_MAX", 60_000, 15);
        const deleteLimiter = fixedWindow("DASHBOARD_DELETE_RATE_WINDOW_MS", "DASHBOARD_DELETE_RATE_MAX", 10 * 60_000, 5);
        saas = {
            provisioner,
            registerQuota: createActionRateLimiter({ windowMs: 60 * 60_000, maxActions: config.registerMaxPerHour }),
            handleMy: createMyRoutes({
                sendJson, sendError, readJsonBody, requireCsrf,
                getSupervisor: () => supervisorClient,
                mapAccountError: mapAccountErrorForUser, auditLog, notifications, authStore, sessionStore, provisioner,
                actionLimiter, pairLimiter, settingsLimiter, deleteLimiter,
                readLogPage, redactLogEntries, LOG_CATEGORIES, logsPageSize: config.logsPageSize,
                buildClearCookie, isHttps,
                getDevelopers: () => loadDevelopers(DATA_DIR),
                identityStore: identityStoreRef,
            }),
        };
    }

    if (centralMode) {
        commandsRoutes = createCommandsRoutes({
            sendJson, sendError, readJsonBody, requireCsrf, requirePermission, roleHasPermission,
            getSupervisor: () => supervisorClient, auditLog, actionLimiter, mapAccountError, PERM,
        });
    }

    if (reportsRoutes && typeof reportsRoutes.stop === "function") reportsRoutes.stop();
    reportsRoutes = createReportsRoutes({
        sendJson, sendError, readJsonBody, requireCsrf, requirePermission,
        auditLog, notifications, authStore, clientIp, createActionRateLimiter, PERM, dataDir: DATA_DIR,
    });

    httpServer = http.createServer((req, res) => {
        let pathname;
        try {
            pathname = new URL(req.url, "http://internal").pathname;
        } catch (e) {
            return sendError(res, 400, "Bad request");
        }

        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "SAMEORIGIN");
        res.setHeader("Referrer-Policy", "same-origin");

        if (config.allowedOrigins.length > 0) {
            const origin = req.headers.origin;
            if (origin && config.allowedOrigins.includes(origin)) {
                res.setHeader("Access-Control-Allow-Origin", origin);
                res.setHeader("Access-Control-Allow-Credentials", "true");
                res.setHeader("Vary", "Origin");
                res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-CSRF-Token");
                res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
            }
            if (req.method === "OPTIONS") {
                res.writeHead(204);
                return res.end();
            }
        }

        const onError = (err) => {
            console.error("[Dashboard] Unhandled request error:", err?.message || err);
            if (!res.headersSent) sendError(res, 500, "Internal error");
        };

        try {
            if (pathname.startsWith("/api/") || pathname.startsWith("/system/") || pathname.startsWith("/auth/google/")) {

                handleApi(req, res, pathname, context, config, limiter, authStore, registerLimiter, actionLimiter).catch(onError);
            } else {
                routePage(req, res, pathname);
            }
        } catch (err) {
            onError(err);
        }
    });

    boundPort = null;
    const fallbackAllowed = !config.portExplicit && !(centralMode && process.env.NODE_ENV === "production");
    let attemptsLeft = fallbackAllowed ? 25 : 0;

    function tryListen(port) {
        const onListenError = (err) => {
            httpServer.removeListener("error", onListenError);
            if (err && err.code === "EADDRINUSE" && attemptsLeft > 0) {
                attemptsLeft -= 1;
                const nextPort = port + 1;
                console.warn(`[Dashboard] Port ${port} is already in use (likely another account's Dashboard) - trying ${nextPort} instead. Set DASHBOARD_PORT to pin a specific port per account if you'd rather control this yourself.`);

                setImmediate(() => tryListen(nextPort));
                return;
            }
            console.error(`[Dashboard] Failed to start (${err?.message || err}). Bot continues running without it.`);
            if (typeof options.onListenError === "function") { try { options.onListenError(err); } catch (e) {  } }
        };
        httpServer.once("error", onListenError);
        httpServer.listen(port, config.host, () => {
            httpServer.removeListener("error", onListenError);
            boundPort = port;
            console.log(`[Dashboard] Listening on http://${config.host}:${port}${centralMode ? " (central - all accounts)" : ""}`);
            if (config.publicUrl) {
                console.log(`[Dashboard] Public URL configured: ${config.publicUrl} (point your Cloudflare Tunnel / reverse proxy at the local address above)`);
            }
            if (centralMode && port !== config.port) {
                console.warn(`[Dashboard] NOTE: DASHBOARD_PORT ${config.port} was busy so the central Dashboard is on ${port}. Point your reverse proxy at ${port}, or pin DASHBOARD_PORT.`);
            }

            httpServer?.on("error", (err) => {
                console.error(`[Dashboard] Server error: ${sanitizeErrorMessage(err?.message)}`);
                if (typeof options.onServerError === "function") { try { options.onServerError(err); } catch (e) {  } }
            });
            if (typeof options.onListening === "function") { try { options.onListening(port); } catch (e) {  } }
        });
    }
    tryListen(config.port);

    scheduler.startScheduler(schedulerContext(context));

    cleanupHandlers = [() => sessionStore.stop(), () => scheduler.stopScheduler()];

    return httpServer;
}

export function isDashboardRunning() {
    return httpServer !== null;
}

export function getDashboardPort() {
    return boundPort;
}

export function stopDashboard() {
    return new Promise((resolve) => {
        for (const fn of cleanupHandlers) {
            try {
                fn();
            } catch (e) {

            }
        }
        cleanupHandlers = [];
        supervisorClient = defaultSupervisorClient;
        centralMode = false;
        if (!httpServer) return resolve();
        const closing = httpServer;
        closing.close(() => {
            if (httpServer === closing) { httpServer = null; boundPort = null; }
            resolve();
        });

        try { closing.closeIdleConnections?.(); closing.closeAllConnections?.(); } catch (e) {  }

        setTimeout(resolve, 2000).unref?.();
    });
                                                        }
