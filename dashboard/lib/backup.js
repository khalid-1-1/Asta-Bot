

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import * as settingsStore from "./settings-store.js";
import * as scheduler from "./scheduler.js";
import { resolveDataDir } from "./data-dir.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolveDataDir();
const BACKUPS_DIR = path.join(DATA_DIR, "backups");

const ID_PATTERN = /^[A-Za-z0-9_-]{6,80}$/;
const MAX_BACKUPS = 100;

function ensureDir() {
    try {
        fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    } catch (e) {}
}

function genId() {
    return `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function safePathFor(id) {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) return null;
    const resolved = path.resolve(BACKUPS_DIR, `${id}.json`);
    if (path.dirname(resolved) !== path.resolve(BACKUPS_DIR)) return null;
    return resolved;
}

function buildPayload(context, name) {
    return {
        version: 1,
        id: genId(),
        name: (name || "backup").toString().slice(0, 100),
        createdAt: new Date().toISOString(),
        dashboardSettings: settingsStore.getSettings(),
        schedulerTasks: scheduler.exportTasks(),
        pluginState: context.exportPluginState ? context.exportPluginState() : {},
        statisticsSnapshot: context.getStats ? context.getStats() : null,

        ...(context.accountId ? { accountId: String(context.accountId) } : {}),
    };
}

export function getBackupAccountId(id) {
    const payload = readBackup(id);
    return payload && typeof payload.accountId === "string" ? payload.accountId : null;
}

function computeChecksum(payload) {
    const { checksum, ...rest } = payload;
    return crypto.createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}

function isValidBackupShape(payload) {
    return Boolean(
        payload &&
            typeof payload === "object" &&
            payload.version === 1 &&
            payload.dashboardSettings &&
            typeof payload.dashboardSettings === "object" &&
            Array.isArray(payload.schedulerTasks) &&
            payload.pluginState &&
            typeof payload.pluginState === "object"
    );
}

function isVerifiedBackup(payload) {
    if (!isValidBackupShape(payload)) return false;
    if (typeof payload.checksum !== "string" || !payload.checksum) return false;
    return computeChecksum(payload) === payload.checksum;
}

export function listBackups() {
    ensureDir();
    let files = [];
    try {
        files = fs.readdirSync(BACKUPS_DIR).filter((f) => f.endsWith(".json"));
    } catch (e) {
        return [];
    }
    const out = [];
    for (const file of files) {
        try {
            const full = path.join(BACKUPS_DIR, file);
            const stat = fs.statSync(full);
            const payload = JSON.parse(fs.readFileSync(full, "utf8"));

            const verified = isVerifiedBackup(payload);
            out.push({ id: payload.id || path.basename(file, ".json"), name: payload.name, createdAt: payload.createdAt, sizeBytes: stat.size, verified });
        } catch (e) {

        }
    }
    out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return out;
}

export function createBackup(context, name) {
    ensureDir();
    if (listBackups().length >= MAX_BACKUPS) {
        return { ok: false, reason: "too_many_backups" };
    }
    const payload = buildPayload(context, name);
    payload.checksum = computeChecksum(payload);
    const dest = safePathFor(payload.id);
    if (!dest) return { ok: false, reason: "id_generation_failed" };
    try {
        const tmp = `${dest}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
        fs.renameSync(tmp, dest);
    } catch (e) {
        return { ok: false, reason: "write_failed" };
    }

    let verifyPayload;
    try {
        verifyPayload = JSON.parse(fs.readFileSync(dest, "utf8"));
    } catch (e) {
        return { ok: false, reason: "post_write_verification_failed" };
    }
    if (!isVerifiedBackup(verifyPayload)) {
        return { ok: false, reason: "post_write_checksum_mismatch" };
    }
    return { ok: true, manifest: { id: payload.id, name: payload.name, createdAt: payload.createdAt, checksum: payload.checksum } };
}

export function deleteBackup(id) {
    const full = safePathFor(id);
    if (!full) return { ok: false, reason: "invalid_id" };
    try {
        if (!fs.existsSync(full)) return { ok: false, reason: "not_found" };
        fs.unlinkSync(full);
        return { ok: true };
    } catch (e) {
        return { ok: false, reason: "delete_failed" };
    }
}

function readBackup(id) {
    const full = safePathFor(id);
    if (!full || !fs.existsSync(full)) return null;
    try {
        return JSON.parse(fs.readFileSync(full, "utf8"));
    } catch (e) {
        return null;
    }
}

export function restoreBackup(id, context) {
    const payload = readBackup(id);
    if (!payload) return { ok: false, reason: "not_found" };

    if (!isVerifiedBackup(payload)) return { ok: false, reason: "invalid_backup_structure" };

    const safety = createBackup(context, `pre-restore-safety-${Date.now()}`);
    if (!safety.ok) return { ok: false, reason: "safety_backup_failed" };

    let preparedSettings;
    try {
        preparedSettings = { ...payload.dashboardSettings };
    } catch (e) {
        return { ok: false, reason: "invalid_settings_in_backup", safetyBackupId: safety.manifest.id };
    }

    try {
        settingsStore.replaceAll(preparedSettings);
        scheduler.importTasks(payload.schedulerTasks);
        if (context.importPluginState) context.importPluginState(payload.pluginState);
    } catch (e) {
        return { ok: false, reason: "restore_failed_partway", safetyBackupId: safety.manifest.id, error: e?.message };
    }

    return { ok: true, safetyBackupId: safety.manifest.id, restoredFrom: payload.id };
}
