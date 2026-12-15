

import {
    createReport, listReports, updateReport, deleteReport, getReport,
    listReportIds, findRecentOpenPasswordRequest, ReportError, REPORT_STATUSES,
} from "./reports-store.js";

const WATCH_INTERVAL_MS = 15_000;

export function createReportsRoutes(deps) {
    const {
        sendJson, sendError, readJsonBody, requireCsrf, requirePermission,
        auditLog, notifications, authStore, clientIp, createActionRateLimiter, PERM, dataDir,
    } = deps;

    const perIp = createActionRateLimiter({ windowMs: 30 * 60_000, maxActions: 5 });
    const global = createActionRateLimiter({ windowMs: 60 * 60_000, maxActions: 200 });
    const opts = { dataDir };

    const audit = (action, result, session, target = null) =>
        auditLog.recordAudit({ action, result, admin: session.username, target });

    async function readBody(req, res, limit) {
        try { return await readJsonBody(req, limit); } catch (e) { sendError(res, 400, "Invalid request body"); return undefined; }
    }

    function describeUser(username) {
        if (!username) return null;
        const u = authStore.getUser(username);
        if (!u) return { exists: false };
        return { exists: true, role: u.role, disabled: Boolean(u.disabled), isPrimaryOwner: Boolean(u.isPrimaryOwner), accountId: u.accountId || null };
    }

    function reportError(res, e, fallback) {
        if (e instanceof ReportError) return sendError(res, e.code === "inbox_full" ? 503 : 400, e.message);
        return sendError(res, 500, fallback);
    }

    async function handlePublic(req, res, pathname) {
        if (pathname !== "/api/public/report") return false;
        if (req.method !== "POST") { sendError(res, 405, "Method not allowed"); return true; }

        const ip = clientIp(req);
        if (!perIp.check(ip).allowed || !global.check("all").allowed) {
            sendError(res, 429, "Too many reports. Try again later.");
            return true;
        }
        const body = await readBody(req, res, 8 * 1024);
        if (body === undefined) return true;

        if (typeof body.website === "string" && body.website.trim()) {
            sendJson(res, 200, { ok: true });
            return true;
        }

        const type = body.type === "password" ? "password" : body.type === "bug" ? "bug" : null;
        if (!type) { sendError(res, 400, "Invalid report type."); return true; }

        try {
            if (type === "password" && typeof body.username === "string") {
                const dup = findRecentOpenPasswordRequest(body.username.trim(), 60 * 60_000, opts);
                if (dup) { sendJson(res, 200, { ok: true, id: dup.id }); return true; }
            }
            const report = createReport({
                type,
                source: "web",
                username: body.username,
                contact: body.contact,
                message: body.message,
                ip,
                userAgent: req.headers["user-agent"] || "",
            }, opts);
            sendJson(res, 200, { ok: true, id: report.id });
        } catch (e) {
            reportError(res, e, "Failed to send the report");
        }
        return true;
    }

    async function handleAdmin(req, res, pathname, { session, user }) {
        if (!pathname.startsWith("/api/reports")) return false;
        if (!requirePermission(res, user, PERM.USERS_MANAGE, session, `${req.method} ${pathname}`)) return true;

        if (pathname === "/api/reports" && req.method === "GET") {
            const q = new URL(req.url, "http://internal").searchParams;
            const status = REPORT_STATUSES.includes(q.get("status")) ? q.get("status") : undefined;
            const type = ["bug", "password", "other"].includes(q.get("type")) ? q.get("type") : undefined;
            const { reports, counts } = listReports({ status, type, q: q.get("q") || "", limit: q.get("limit") }, opts);
            sendJson(res, 200, {
                ok: true,
                counts,
                reports: reports.map((r) => (r.type === "password" ? { ...r, target: describeUser(r.username) } : r)),
            });
            return true;
        }

        if (pathname === "/api/reports/update" && req.method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            const body = await readBody(req, res);
            if (body === undefined) return true;
            try {
                const patch = {};
                if (body.status !== undefined) patch.status = body.status;
                if (body.note !== undefined) patch.note = body.note;
                const updated = updateReport(String(body.id || ""), patch, opts);
                if (!updated) { sendError(res, 404, "Report not found"); return true; }
                audit("report_update", "success", session, `${updated.id}${patch.status ? ` -> ${patch.status}` : ""}`);
                sendJson(res, 200, { ok: true, report: updated });
            } catch (e) {
                audit("report_update", "failed", session, String(body.id || "").slice(0, 40));
                reportError(res, e, "Failed to update the report");
            }
            return true;
        }

        if (pathname === "/api/reports/delete" && req.method === "POST") {
            if (!requireCsrf(req, res, session)) return true;
            const body = await readBody(req, res);
            if (body === undefined) return true;
            const id = String(body.id || "");
            if (!deleteReport(id, opts)) { audit("report_delete", "failed", session, id.slice(0, 40)); sendError(res, 404, "Report not found"); return true; }
            audit("report_delete", "success", session, id);
            sendJson(res, 200, { ok: true });
            return true;
        }

        return false;
    }

    const known = new Set(listReportIds(opts));
    const timer = setInterval(() => {
        try {
            for (const id of listReportIds(opts)) {
                if (known.has(id)) continue;
                known.add(id);
                const r = getReport(id, opts);
                if (!r) continue;
                const text = r.type === "password"
                    ? `🔑 طلب استعادة كلمة سر للمستخدم: ${r.username}`
                    : `📩 بلاغ جديد (${r.source === "whatsapp" ? "من البوت" : "من الداشبورد"}): ${r.message.slice(0, 60)}`;
                notifications.notifyAdminAction(text);
            }
        } catch (e) {  }
    }, WATCH_INTERVAL_MS);
    if (typeof timer.unref === "function") timer.unref();

    return { handlePublic, handleAdmin, stop: () => clearInterval(timer) };
}

export default { createReportsRoutes };
