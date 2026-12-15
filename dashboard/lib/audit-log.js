

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { resolveDataDir } from "./data-dir.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolveDataDir();
const AUDIT_FILE = path.join(DATA_DIR, "audit.log");

const WINDOW_BYTES = 256 * 1024;

function ensureDir() {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    } catch (e) {

    }
}

export function recordAudit({ action, result = "success", admin = null, target = null } = {}) {
    try {
        ensureDir();
        const entry = {
            timestamp: new Date().toISOString(),
            action: String(action || "unknown"),
            result: String(result),
            admin: admin ? String(admin) : null,
            target: target ? String(target) : null,
        };
        fs.appendFileSync(AUDIT_FILE, JSON.stringify(entry) + "\n", "utf8");
    } catch (e) {

    }
}

export function readAuditPage({ beforeOffset, limit = 100 } = {}) {
    const cappedLimit = Math.max(1, Math.min(limit, 500));
    let stat;
    try {
        stat = fs.statSync(AUDIT_FILE);
    } catch (e) {
        return { entries: [], nextOffset: null, done: true };
    }

    const endOffset = Math.min(beforeOffset ?? stat.size, stat.size);
    if (endOffset <= 0) return { entries: [], nextOffset: null, done: true };

    const startOffset = Math.max(0, endOffset - WINDOW_BYTES);
    const length = endOffset - startOffset;

    const fd = fs.openSync(AUDIT_FILE, "r");
    let text;
    try {
        const buf = Buffer.alloc(length);
        fs.readSync(fd, buf, 0, length, startOffset);
        text = buf.toString("utf8");
    } finally {
        fs.closeSync(fd);
    }

    const lines = text.split("\n").filter(Boolean);

    if (startOffset > 0 && lines.length) lines.shift();

    const entries = [];
    for (const line of lines) {
        try {
            entries.push(JSON.parse(line));
        } catch (e) {

        }
    }
    entries.reverse();

    const page = entries.slice(0, cappedLimit);
    const reachedFileStart = startOffset === 0;

    return {
        entries: page,
        nextOffset: reachedFileStart ? null : startOffset,
        done: reachedFileStart,
    };
}

const SEARCH_MAX_BYTES = 8 * 1024 * 1024;

export function searchAudit({ q, action, result, admin, target, from, to, limit = 200 } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 200, 5000));
    let stat;
    try {
        stat = fs.statSync(AUDIT_FILE);
    } catch (e) {
        return [];
    }
    const length = Math.min(stat.size, SEARCH_MAX_BYTES);
    const fd = fs.openSync(AUDIT_FILE, "r");
    let text;
    try {
        const buf = Buffer.alloc(length);
        fs.readSync(fd, buf, 0, length, stat.size - length);
        text = buf.toString("utf8");
    } finally {
        fs.closeSync(fd);
    }
    const lines = text.split("\n").filter(Boolean);
    if (stat.size > length && lines.length) lines.shift();
    const needle = q ? String(q).toLowerCase() : null;
    const fromMs = from ? Date.parse(from) : null;
    const toMs = to ? Date.parse(to) : null;
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < cap; i--) {
        let e;
        try {
            e = JSON.parse(lines[i]);
        } catch (err) {
            continue;
        }
        if (action && e.action !== action) continue;
        if (result && e.result !== result) continue;
        if (admin && e.admin !== admin) continue;
        if (target && !String(e.target || "").includes(target)) continue;
        const ts = Date.parse(e.timestamp);
        if (fromMs && ts < fromMs) continue;
        if (toMs && ts > toMs) continue;
        if (needle && !JSON.stringify(e).toLowerCase().includes(needle)) continue;
        out.push(e);
    }
    return out;
}

const csvCell = (v) => {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
};

export function auditToCsv(entries) {
    const rows = [["timestamp", "action", "result", "admin", "target"].join(",")];
    for (const e of entries) rows.push([e.timestamp, e.action, e.result, e.admin, e.target].map(csvCell).join(","));
    return "\ufeff" + rows.join("\n") + "\n";
}
