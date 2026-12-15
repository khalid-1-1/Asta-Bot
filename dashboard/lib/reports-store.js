

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { resolveDataDir } from "./data-dir.js";

export const REPORT_TYPES = Object.freeze(["bug", "password", "other"]);
export const REPORT_STATUSES = Object.freeze(["open", "in_progress", "resolved", "closed"]);
export const REPORT_SOURCES = Object.freeze(["web", "web-user", "whatsapp"]);

const MAX_REPORTS = 1000;
const LIMITS = Object.freeze({ message: 1500, contact: 120, username: 64, note: 1000, accountId: 64, sender: 40 });
const ID_RE = /^rpt_[a-z0-9]{6,12}_[a-f0-9]{8}$/;
const USERNAME_RE = /^[a-zA-Z0-9_.-]+$/;

export function isValidContact(value) {
    const s = String(value || "").replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).trim();
    return /\+?\d[\d\s-]{7,}\d|[^\s@]+@[^\s@]+\.[^\s@]+|(^|\s)@[A-Za-z0-9_.]{3,}|https?:\/\/\S+|(t|wa)\.me\/\S+/i.test(s);
}

export class ReportError extends Error {
    constructor(message, code = "invalid_report") {
        super(message);
        this.code = code;
    }
}

function reportsDir(dataDir) {
    return path.join(dataDir || resolveDataDir(), "reports");
}

function newId() {
    return `rpt_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

function clean(value, max) {
    if (value === undefined || value === null) return "";
    return String(value)
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
        .replace(/\r\n?/g, "\n")
        .trim()
        .slice(0, max);
}

function readOne(file) {
    try {
        const r = JSON.parse(fs.readFileSync(file, "utf8"));
        return r && typeof r === "object" && ID_RE.test(String(r.id)) ? r : null;
    } catch (e) {
        return null;
    }
}

function listFiles(dir) {
    try {
        return fs.readdirSync(dir).filter((f) => f.endsWith(".json") && ID_RE.test(f.slice(0, -5)));
    } catch (e) {
        return [];
    }
}

export function listReportIds({ dataDir } = {}) {
    return listFiles(reportsDir(dataDir)).map((f) => f.slice(0, -5));
}

function pruneIfFull(dir) {
    const files = listFiles(dir).sort();
    if (files.length < MAX_REPORTS) return;

    let toFree = files.length - (MAX_REPORTS - 50);
    for (const f of files) {
        if (toFree <= 0) break;
        const r = readOne(path.join(dir, f));
        if (r && (r.status === "resolved" || r.status === "closed")) {
            try { fs.unlinkSync(path.join(dir, f)); toFree -= 1; } catch (e) {  }
        }
    }
    if (listFiles(dir).length >= MAX_REPORTS) throw new ReportError("The reports inbox is full.", "inbox_full");
}

export function createReport(input = {}, { dataDir } = {}) {
    const type = REPORT_TYPES.includes(input.type) ? input.type : null;
    if (!type) throw new ReportError("Invalid report type.", "invalid_type");
    const source = REPORT_SOURCES.includes(input.source) ? input.source : "web";

    const message = clean(input.message, LIMITS.message);
    const contact = clean(input.contact, LIMITS.contact);
    const username = clean(input.username, LIMITS.username);

    if (type === "password") {
        if (username.length < 3 || !USERNAME_RE.test(username)) throw new ReportError("A valid username is required.", "invalid_username");
        } else {
        if (message.length < 5) throw new ReportError("Please describe the problem (at least 5 characters).", "message_required");
        if (username && !USERNAME_RE.test(username)) throw new ReportError("Invalid username.", "invalid_username");
    }

    if (!isValidContact(contact)) throw new ReportError("اكتب طريقة للتواصل (رقم، @يوزر، إيميل أو لينك) - A way to contact you is required.", "contact_required");

    const dir = reportsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    pruneIfFull(dir);

    const now = new Date().toISOString();
    const report = {
        id: newId(),
        type,
        status: "open",
        source,
        message,
        contact,
        username,
        accountId: clean(input.accountId, LIMITS.accountId),
        senderNumber: clean(input.senderNumber, LIMITS.sender),
        ip: clean(input.ip, 64),
        userAgent: clean(input.userAgent, 160),
        note: "",
        createdAt: now,
        updatedAt: now,
    };

    fs.writeFileSync(path.join(dir, `${report.id}.json`), JSON.stringify(report, null, 2), { flag: "wx", mode: 0o600 });
    return report;
}

export function getReport(id, { dataDir } = {}) {
    if (typeof id !== "string" || !ID_RE.test(id)) return null;
    return readOne(path.join(reportsDir(dataDir), `${id}.json`));
}

export function findRecentOpenPasswordRequest(username, withinMs, { dataDir } = {}) {
    const wanted = String(username || "").toLowerCase();
    const since = Date.now() - withinMs;
    const dir = reportsDir(dataDir);
    for (const f of listFiles(dir).sort().reverse()) {
        const r = readOne(path.join(dir, f));
        if (!r) continue;
        if (new Date(r.createdAt).getTime() < since) break;
        if (r.type === "password" && r.status === "open" && String(r.username).toLowerCase() === wanted) return r;
    }
    return null;
}

export function listReports({ status, type, q, limit = 300 } = {}, { dataDir } = {}) {
    const dir = reportsDir(dataDir);
    const all = listFiles(dir).sort().reverse().map((f) => readOne(path.join(dir, f))).filter(Boolean);

    const counts = { total: all.length, open: 0, in_progress: 0, resolved: 0, closed: 0 };
    for (const r of all) if (counts[r.status] !== undefined) counts[r.status] += 1;

    const needle = String(q || "").trim().toLowerCase();
    const reports = all
        .filter((r) => !status || r.status === status)
        .filter((r) => !type || r.type === type)
        .filter((r) => !needle || [r.username, r.contact, r.message, r.id, r.accountId, r.senderNumber].some((v) => String(v || "").toLowerCase().includes(needle)))
        .slice(0, Math.max(1, Math.min(Number(limit) || 300, 500)));
    return { reports, counts };
}

export function updateReport(id, { status, note } = {}, { dataDir } = {}) {
    const current = getReport(id, { dataDir });
    if (!current) return null;
    if (status !== undefined && !REPORT_STATUSES.includes(status)) throw new ReportError("Invalid status.", "invalid_status");
    const next = {
        ...current,
        status: status !== undefined ? status : current.status,
        note: note !== undefined ? clean(note, LIMITS.note) : current.note,
        updatedAt: new Date().toISOString(),
    };
    const file = path.join(reportsDir(dataDir), `${id}.json`);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return next;
}

export function deleteReport(id, { dataDir } = {}) {
    if (typeof id !== "string" || !ID_RE.test(id)) return false;
    try {
        fs.unlinkSync(path.join(reportsDir(dataDir), `${id}.json`));
        return true;
    } catch (e) {
        return false;
    }
}

export default { createReport, getReport, listReports, listReportIds, updateReport, deleteReport, findRecentOpenPasswordRequest, ReportError, REPORT_TYPES, REPORT_STATUSES };
