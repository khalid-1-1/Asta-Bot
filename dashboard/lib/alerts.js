

import { getSettings } from "./settings-store.js";
import * as notifications from "./notifications.js";

const lastFired = new Map();
const activeAlerts = new Map();

function withinCooldown(id, cooldownMs) {
    const last = lastFired.get(id);
    return typeof last === "number" && Date.now() - last < cooldownMs;
}

function fire(id, { type, key, level, message }) {
    const now = new Date().toISOString();
    const wasCold = !lastFired.has(id) || !withinCooldown(id, currentCooldownMs);

    const existing = activeAlerts.get(id);
    activeAlerts.set(id, {
        type,
        key,
        level,
        message,
        firstSeenAt: existing?.firstSeenAt || now,
        lastSeenAt: now,
    });

    if (wasCold) {
        lastFired.set(id, Date.now());
        notifications.notifyAlert(message);
    }
}

let currentCooldownMs = 30 * 60 * 1000;

function countWithin(timestamps, windowMs) {
    const cutoff = Date.now() - windowMs;
    return timestamps.filter((t) => t >= cutoff).length;
}

export function evaluate(inputs = {}) {
    const settings = getSettings();
    currentCooldownMs = settings.alertCooldownMinutes * 60 * 1000;

    const errorWindowMs = settings.alertErrorWindowMinutes * 60 * 1000;
    const recentErrors = countWithin(inputs.errorTimestamps || [], errorWindowMs);
    if (recentErrors >= settings.alertErrorCount) {
        fire("error_spike:global", {
            type: "error_spike",
            key: "global",
            level: "critical",
            message: `ارتفاع غير طبيعي في الأخطاء: ${recentErrors} خطأ خلال آخر ${settings.alertErrorWindowMinutes} دقيقة (الحد: ${settings.alertErrorCount}).`,
        });
    }

    for (const p of inputs.pluginErrors || []) {
        if (p.errorCount >= settings.alertPluginFailureCount) {
            fire(`plugin_failure:${p.pluginId}`, {
                type: "plugin_failure",
                key: p.pluginId,
                level: "warning",
                message: `البلوجن "${p.pluginId}" فشل ${p.errorCount} مرة (الحد: ${settings.alertPluginFailureCount}).`,
            });
        }
    }

    const reconnectWindowMs = settings.alertReconnectWindowMinutes * 60 * 1000;
    const recentReconnects = countWithin(inputs.reconnectTimestamps || [], reconnectWindowMs);
    if (recentReconnects >= settings.alertReconnectCount) {
        fire("reconnect_storm:global", {
            type: "reconnect_storm",
            key: "global",
            level: "critical",
            message: `إعادة اتصال متكررة: ${recentReconnects} مرة خلال آخر ${settings.alertReconnectWindowMinutes} دقيقة (الحد: ${settings.alertReconnectCount}).`,
        });
    }

    const memMB = (inputs.memoryUsageBytes || 0) / (1024 * 1024);
    if (memMB >= settings.alertMemoryMB) {
        fire("high_memory:global", {
            type: "high_memory",
            key: "global",
            level: "warning",
            message: `استهلاك ذاكرة مرتفع: ${memMB.toFixed(0)}MB (الحد: ${settings.alertMemoryMB}MB).`,
        });
    }

    const dashWindowMs = settings.alertDashboardErrorWindowMinutes * 60 * 1000;
    const recentDashErrors = countWithin(inputs.dashboardErrorTimestamps || [], dashWindowMs);
    if (recentDashErrors >= settings.alertDashboardErrorCount) {
        fire("dashboard_errors:global", {
            type: "dashboard_errors",
            key: "global",
            level: "warning",
            message: `أخطاء متكررة في الداشبورد/API: ${recentDashErrors} خلال آخر ${settings.alertDashboardErrorWindowMinutes} دقيقة (الحد: ${settings.alertDashboardErrorCount}).`,
        });
    }

    const now = Date.now();
    for (const [id, alert] of activeAlerts) {
        if (now - new Date(alert.lastSeenAt).getTime() > currentCooldownMs) {
            activeAlerts.delete(id);
        }
    }

    return [...activeAlerts.entries()].map(([id, alert]) => ({ id, ...alert }));
}
