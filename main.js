import './utils/loadEnv.js';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, jidNormalizedUser, Browsers } from '@whiskeysockets/baileys';
import fs from 'fs-extra';
import { installPrefixResolver } from './core/prefix.js';
import { installChannelBrand } from './core/channelBrand.js';
import pino from 'pino';
import path from 'path';
import chalk from 'chalk';
import readline from 'readline';
import { fileURLToPath, pathToFileURL } from 'url';
import crypto from 'crypto';
import os from 'os';
import delay from 'delay';
import axios from "axios";
import { pipeline } from "stream/promises";

// Stage 7-8.1 (Central Dashboard Migration): a Supervisor-managed Worker no
// longer imports or starts dashboard/server.js at all - the ONE Dashboard
// lives in the Supervisor process (core/CentralDashboard.js). The module is
// loaded lazily, and only for the standalone `node main.js` case below.
import { summarizePlugins } from './dashboard/lib/plugin-summary.js';
import { createDashboardQueryHandler } from './core/account/dashboardRpc.js';
import * as dashboardNotifications from './dashboard/lib/notifications.js'; // Stage 8, item #9
import { invalidateSettingsCache, getLiveSettings } from './core/account/accountSettings.js'; // Stage 9 - per-account bot settings

// Stage 9 (Production Hardening & Self-Healing) - additive on top of
// Stage 1-8. None of these imports change how the bot connects,
// reconnects, loads plugins, or dispatches commands; they only observe
// and, where explicitly safe, self-heal the existing systems.
import { createWatchdog } from './core/watchdog.js';
import { createMemoryGuard } from './core/memoryGuard.js';
import * as recoveryLog from './dashboard/lib/recovery-log.js';
import * as dashboardScheduler from './dashboard/lib/scheduler.js'; // Stage 9, item #1 - same singleton module Stage 8's server.js already drives; only isSchedulerRunning()/start/stop are used here as read-only probes + bounded self-heal
import { monitorEventLoopDelay } from 'perf_hooks';

import { AccountContext, DEFAULT_ACCOUNT_ID } from './core/account/AccountContext.js';
import * as themeConfig from './core/account/themeConfig.js';
import { AccountRuntime } from './core/account/AccountRuntime.js';
import { ConnectionManager } from './core/account/ConnectionManager.js';
import { sendToSupervisor, ToSupervisor, ToWorker, maskPhoneNumber } from './core/account/ipc.js';
import { getWelcomeService } from './core/welcome/index.js'; // welcome / reception join handling
import { getProtection } from './core/security/index.js'; // protection system (admin-change audit)

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROCESS_START_ISO = new Date().toISOString();

// Shared code (asta/, handlers/, utils/, plugins/, dashboard/) still lives
// directly at the project root - Stage 2 does not duplicate any of that
// per account, only the account's own runtime data moves.
const RESOURCE_DIR = __dirname;

// Stage 2 (Account Context & Storage Refactor): index.js normally already
// ran AccountContext.bootstrap() before forking this process, so the
// ASTA_ACCOUNT_* env vars below are already set and this just re-attaches
// to the same account (ensureDirectories()/loadOrCreateConfig() are both
// idempotent, so this is safe even though it re-runs them). The `if`
// branch only matters if main.js is ever launched directly (`node
// main.js`) without going through index.js - it keeps that path working
// by bootstrapping the default account itself instead of crashing on a
// missing env var.
const currentAccount = process.env.ASTA_ACCOUNT_ID
    ? new AccountContext({ id: process.env.ASTA_ACCOUNT_ID, projectRoot: RESOURCE_DIR })
        .ensureDirectories()
    : AccountContext.bootstrap({ id: DEFAULT_ACCOUNT_ID, projectRoot: RESOURCE_DIR });
if (!process.env.ASTA_ACCOUNT_ID) currentAccount.publishToEnv();
currentAccount.loadOrCreateConfig();
// Stage 6.1 fix: a Worker must never call terminalLogger's tagging
// functions (getScopedLogger/setScopeThemeColor) itself. Its entire
// stdout/stderr is captured and relayed line-by-line by the Supervisor
// (see core/account/AccountManager.js#_relayOutput), which tags EVERY
// line with "[accountId]" exactly once on its own - a Worker printing an
// already-tagged line produced "[default] [default] ..." right back
// (see docs/STAGE_6_1_FIX.md, item #1/#6). A Worker's own accent color
// is likewise resolved and applied on the Supervisor side now (see
// AccountManager.js#_spawn), since that's the only process whose
// terminalLogger instance ever actually renders a tag for this account.

// Stage 2, item #8: the handful of module-level counters that used to be
// bare `let`s (reconnectCount, lastReconnectIso, reconnectTimestamps,
// lastImportantError, lastSuccessfulConnectionIso) now live on this one
// AccountRuntime instance instead. Nothing about *when* or *why* they
// change is different - recordReconnect()/recordImportantError() below
// still fire from exactly the same call sites - they just write to
// `runtime.*` instead of a bare module variable, which is what makes it
// possible for a future Account Manager to hold one AccountRuntime per
// running account instead of one process-wide singleton.
const runtime = new AccountRuntime({ accountId: currentAccount.id });

// Stage 3, item #10: connectFn is passed as a lazy reference to the
// startBot() function declared further down this file - safe because
// function declarations are hoisted, and nothing here calls it yet.
// See core/account/ConnectionManager.js for why this wrapper is
// deliberately thin (it does not touch the Baileys wiring itself).
const connectionManager = new ConnectionManager({
    accountId: currentAccount.id,
    runtime,
    connectFn: () => startBot(),
});

// Stage 3, item #25: the Supervisor's structured STOP message reuses the
// exact same shutdown path SIGINT/SIGTERM already trigger (see
// gracefulShutdown() near the bottom of this file) - a worker started
// under AccountManager is stopped identically whether the Supervisor
// sends STOP over IPC or the OS sends it a signal directly.
// Stage 7-8.1: set by AccountManager (ASTA_WORKER_MODE=supervised). A
// supervised Worker never runs a Dashboard of its own.
const supervisedWorker = process.env.ASTA_WORKER_MODE === 'supervised' && typeof process.send === 'function';
const handleDashboardQuery = createDashboardQueryHandler({
    buildContext: () => buildDashboardContext(),
    reply: (type, payload) => sendToSupervisor(type, payload),
});
process.on('message', (msg) => {
    if (msg && typeof msg === 'object' && msg.type === 'STOP') {
        gracefulShutdown('IPC_STOP');
        return;
    }
    // Stage 7-8 FINAL §1a/§2/§3 + Stage 7-8.1: reply to the ONE central
    // Dashboard's DASH_QUERY. The logic lives in core/account/dashboardRpc.js
    // (shared with the test fixture): only names on the fixed allow-list in
    // core/account/dashboardMethods.js that are ALSO own-properties of
    // buildDashboardContext() can ever be called - never a lookup by
    // arbitrary name.
    if (msg && typeof msg === 'object' && msg.type === ToWorker.UPDATE_REPORT) {
        setTimeout(() => {
            activeSock?.sendMessage(msg.chatId, { text: msg.text }).catch((e) => console.error('[Update] report failed:', e?.message || e));
        }, 5000);
        return;
    }
    handleDashboardQuery(msg);
});

const sessionDir = currentAccount.paths.auth;
let activeSock = null;




const question = (text) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(text, (answer) => { rl.close(); resolve(answer); });
  });




let handleMessages, initializePlugins, elitePro, config;
let play, playError, playLogout, logger;
let themeData = { asciiArt: '', soundPath: '', themeColor: 'FF6BFF' };
// Stage 5, item #9/#12: the big ASCII banner is a Supervisor (index.js)
// responsibility, not a per-Worker one, and startBot() re-runs on every
// reconnect (see its own comment above) - without this flag the banner
// (and sound) would replay on every reconnect, not just once at boot.
let bannerPrinted = false;

// Stage 7 (Dashboard) state - additive, never read by Stage 1-6 code.
let dashboardGetPlugins, dashboardLoadPlugins, dashboardGetStats, dashboardGetHistoryPath;
let dashboardStarted = false;
let dashboardServer = null; // Stage 7-8.1: dashboard/server.js module, loaded lazily and ONLY in standalone (non-supervised) runs
let botIsOnline = false;

// Stage 8 (Advanced Bot Management) state - additive on top of Stage 7.
// Every one of these is read-only telemetry: nothing here changes how the
// bot connects, reconnects, or dispatches commands.
let dashboardIsCommandDisabled, dashboardSetPluginEnabledByCommand, dashboardGetPluginStateInfo,
    dashboardGetLastPluginReload, dashboardExportPluginState, dashboardImportPluginState,
    dashboardGetAllPluginErrorCounts, dashboardGetCommandCatalog, dashboardReapplyCommandOverrides;
let dashboardGetAdvancedStats, dashboardGetLastTelemetryError, dashboardGetErrorTimestamps;
let flushTelemetryStats = null; // Stage 9, item #4/#9

// Stage 2: these counters now live on `runtime` (an AccountRuntime
// instance) instead of being bare module-level `let`s - see the comment
// by its construction above. Behavior, timing, and every call site below
// are unchanged; only the storage location moved.
function recordReconnect() {
    const count = runtime.recordReconnect();
    notifyDashboard('reconnect', `إعادة اتصال بالبوت (المرة رقم ${count}).`);
}

// Stage 7-8.1: a supervised Worker has no Dashboard queue of its own - its
// notifications go to the Supervisor (DASH_NOTIFY), which forwards them to
// the ONE central Dashboard's queue. Standalone runs keep the local queue.
function notifyDashboard(kind, text) {
    try {
        if (supervisedWorker) {
            sendToSupervisor(ToSupervisor.DASH_NOTIFY, { kind, text });
        } else if (kind === 'reconnect') {
            dashboardNotifications.notifyReconnect(text);
        } else if (kind === 'error') {
            dashboardNotifications.notifyError(text);
        } else {
            dashboardNotifications.notifyAdminAction(text);
        }
    } catch (e) { /* notifications are best-effort */ }
}

function recordImportantError(source, err) {
    const entry = runtime.recordImportantError(source, err);
    sendToSupervisor(ToSupervisor.ERROR, { message: entry.message, source }); // Stage 3, item #26
    notifyDashboard('error', `خطأ (${source}): ${entry.message}`);
}

// -----------------------------------------------------------------------
// Stage 9: Watchdog System / Self-Healing / Memory Protection.
//
// One central Watchdog instance for this bot process. It watches every
// subsystem that exists in this single-instance process (plugin system,
// Dashboard, Scheduler, etc.) - see startWatchdogOnce() below, called at
// the same point Stage 7 starts the Dashboard.
// -----------------------------------------------------------------------

const watchdog = createWatchdog({
    intervalMs: Number.parseInt(process.env.WATCHDOG_INTERVAL_MS, 10) || 30_000,
    onRecovery: (entry) => {
        // Item #12 (Recovery History) - append-only, secrets-free log.
        try { recoveryLog.recordRecovery({ ...entry, accountId: currentAccount.id }); } catch (e) {}
        notifyDashboard('admin_action',
            `Self-healing: [${entry.subsystem}] ${entry.problem || ''} -> ${entry.action} (attempt ${entry.attempt}/${entry.retryLimit}): ${entry.result}.`
        );
    },
});

const memoryGuard = createMemoryGuard({}); // thresholds read from WATCHDOG_MEM_WARN_MB / WATCHDOG_MEM_CRITICAL_MB env vars, sane defaults otherwise

// Item #1 - "Main event loop" monitoring. Built into Node (perf_hooks),
// zero dependencies, zero extra timers: it samples the event loop's own
// delay, it doesn't need one.
const eventLoopDelayMonitor = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelayMonitor.enable();

let watchdogStarted = false;

/**
 * Registers every subsystem exactly once. Safe to call multiple times
 * (e.g. once per reconnect's bootstrapSystem() run) - registering the
 * same name again simply replaces its definition with an equivalent one
 * and does not create a duplicate entry (core/watchdog.js keys
 * subsystems by name in a Map).
 */
function registerWatchdogSubsystems() {
    // Connection - CHECK-ONLY (item #2's explicit rule: never a second,
    // competing reconnect system). A short grace period after a
    // disconnect is normal (the existing `setTimeout(startBot, 3000)`
    // reconnect is expected to already be in flight) - only a
    // disconnect that outlives that grace period is reported unhealthy.
    watchdog.registerSubsystem('connection', {
        critical: false, // already handled elsewhere; Watchdog only reports it
        check: () => {
            if (botIsOnline) return { healthy: true, detail: 'connected' };
            const sinceIso = runtime.lastReconnectIso || runtime.lastSuccessfulConnectionIso || PROCESS_START_ISO;
            const downForMs = Date.now() - new Date(sinceIso).getTime();
            const graceMs = 90_000;
            return downForMs > graceMs
                ? { healthy: false, detail: `disconnected for ${Math.round(downForMs / 1000)}s (existing reconnect system should be retrying)` }
                : { healthy: true, detail: 'disconnected, within normal reconnect grace period' };
        },
    });

    // Event loop - CHECK-ONLY (no automated action makes sense here; a
    // blocked loop can only really be fixed by a human/deploy fix, and
    // acting on it automatically would risk exactly the kind of
    // unnecessary restart item #6/#17 warn against).
    watchdog.registerSubsystem('eventLoop', {
        critical: false,
        check: () => {
            const meanMs = eventLoopDelayMonitor.mean / 1e6;
            const maxMs = eventLoopDelayMonitor.max / 1e6;
            eventLoopDelayMonitor.reset(); // measure the recent window, not the lifetime average
            const thresholdMs = Number.parseInt(process.env.WATCHDOG_EVENT_LOOP_MS, 10) || 300;
            const healthy = !(Number.isFinite(meanMs) && meanMs > thresholdMs);
            return { healthy, detail: `mean=${meanMs.toFixed(1)}ms max=${maxMs.toFixed(1)}ms (threshold ${thresholdMs}ms)` };
        },
    });

    // Memory - see core/memoryGuard.js. Cleanup tasks registered below.
    watchdog.registerSubsystem('memory', {
        critical: true, // check() only ever fails at sustained CRITICAL level
        retryLimit: 10,
        cooldownMs: 30_000,
        backoffBaseMs: 15_000,
        check: () => memoryGuard.check(),
        heal: () => memoryGuard.heal(),
    });
    // A couple of cheap, safe things this process can trim under memory
    // pressure without touching any user-visible state.
    memoryGuard.registerCleanupTask('trim-reconnect-timestamps', () => {
        const cutoff = Date.now() - 10 * 60 * 1000; // keep only the last 10 minutes instead of 1 hour
        runtime.pruneReconnectWindow();
    });

    // Plugin system - CRITICAL: if the bot is online but has zero loaded
    // plugins/commands, it effectively can't serve any command.
    watchdog.registerSubsystem('pluginSystem', {
        critical: true,
        retryLimit: 3,
        cooldownMs: 2 * 60 * 1000,
        backoffBaseMs: 10_000,
        check: () => {
            if (!botIsOnline) return { healthy: true, detail: 'bot offline - plugin system not applicable yet' };
            const { pluginCount, commandCount } = countPluginsAndCommands();
            return (pluginCount > 0 || commandCount > 0)
                ? { healthy: true, detail: `${pluginCount} plugins / ${commandCount} commands loaded` }
                : { healthy: false, detail: 'no plugins loaded while bot is online' };
        },
        heal: async () => {
            if (!dashboardLoadPlugins) return { ok: false, detail: 'plugin loader not ready yet' };
            await dashboardLoadPlugins(themeData.themeColor);
            return { ok: true, detail: 'reloaded all plugins' };
        },
    });

    // Dashboard - non-critical (item #14: a Dashboard failure must never
    // take the bot itself down). Only checked if it was actually
    // supposed to be running (Stage 7's own enabled/login-mode gate).
    watchdog.registerSubsystem('dashboard', {
        critical: false,
        retryLimit: 3,
        cooldownMs: 2 * 60 * 1000,
        backoffBaseMs: 15_000,
        check: () => {
            if (supervisedWorker) return { healthy: true, detail: 'dashboard is served centrally by the Supervisor (not per-worker)' };
            if (!dashboardStarted) return { healthy: true, detail: 'dashboard not enabled for this run' };
            return dashboardServer?.isDashboardRunning?.()
                ? { healthy: true, detail: 'running' }
                : { healthy: false, detail: 'dashboard was started but its HTTP server is not running' };
        },
        heal: async () => {
            try { await dashboardServer?.stopDashboard?.(); } catch (e) {}
            try {
                dashboardServer?.startDashboard?.(buildDashboardContext());
                return { ok: true, detail: 'restarted dashboard' };
            } catch (e) {
                return { ok: false, detail: e?.message || String(e) };
            }
        },
    });

    // Scheduler - lives in dashboard/lib/scheduler.js (a singleton module,
    // same one Stage 8's server.js already drives). Non-critical: missed
    // scheduled tasks are not a bot-down condition.
    watchdog.registerSubsystem('scheduler', {
        critical: false,
        retryLimit: 3,
        cooldownMs: 2 * 60 * 1000,
        backoffBaseMs: 15_000,
        check: () => {
            if (supervisedWorker) return { healthy: true, detail: 'scheduler runs centrally with the Dashboard in the Supervisor' };
            if (!dashboardStarted) return { healthy: true, detail: 'dashboard/scheduler not enabled for this run' };
            return dashboardScheduler.isSchedulerRunning()
                ? { healthy: true, detail: 'running' }
                : { healthy: false, detail: 'scheduler timer is not running while dashboard is enabled' };
        },
        heal: () => {
            dashboardScheduler.stopScheduler();
            dashboardScheduler.startScheduler(buildDashboardContext());
            return { ok: true, detail: 'restarted scheduler timer' };
        },
    });

    // Logger - the account's central logger (handlers/console.js /
    // handlers/logger.js) already never throws by design (Stage 6/8).
    // This check exists mainly so a logger that somehow starts throwing
    // is caught and safely downgraded to `console`, rather than that
    // exception ever propagating into WhatsApp event handling.
    watchdog.registerSubsystem('logger', {
        critical: false,
        retryLimit: 2,
        cooldownMs: 5 * 60 * 1000,
        backoffBaseMs: 30_000,
        check: () => {
            try {
                const ok = logger && typeof logger.info === 'function' && typeof logger.error === 'function';
                return { healthy: !!ok, detail: ok ? 'ok' : 'logger missing expected methods' };
            } catch (e) {
                return { healthy: false, detail: `logger_threw: ${e?.message || e}` };
            }
        },
        heal: () => {
            // Never worse than what bootstrapSystem() already falls back
            // to on import failure - console never throws.
            logger = console;
            return { ok: true, detail: 'fell back to console logger' };
        },
    });

    // Statistics - best-effort telemetry; no restart-worthy action exists
    // for a stats read failure, so this is check-only and purely
    // informational for the Dashboard/report.
    watchdog.registerSubsystem('statistics', {
        critical: false,
        check: () => {
            try {
                dashboardGetStats ? dashboardGetStats() : null;
                return { healthy: true, detail: 'ok' };
            } catch (e) {
                return { healthy: false, detail: `stats_read_threw: ${e?.message || e}` };
            }
        },
    });
}

function startWatchdogOnce() {
    if (watchdogStarted) return;
    watchdogStarted = true;
    registerWatchdogSubsystems();
    watchdog.start();
}

function stopWatchdog() {
    watchdog.stop();
}

function countPluginsAndCommands() {
    try {
        const plugins = dashboardGetPlugins ? dashboardGetPlugins() : {};
        const commandCount = Object.keys(plugins).length;
        const pluginCount = new Set(Object.values(plugins)).size;
        return { pluginCount, commandCount };
    } catch (e) {
        return { pluginCount: 0, commandCount: 0 };
    }
}

function buildDashboardContext() {
    return {
        // Stage 9 (multi-user SaaS). Both act on THIS Worker's own account only.
        applyAccountSettings: () => {
            invalidateSettingsCache();
            return getLiveSettings();
        },
        logoutWhatsApp: async () => {
            const sock = runtime.sock;
            if (!sock || typeof sock.logout !== 'function') return false;
            await sock.logout();
            return true;
        },
        getPlugins: () => (dashboardGetPlugins ? dashboardGetPlugins() : {}),
        reloadAllPlugins: async () => {
            if (!dashboardLoadPlugins) throw new Error('Plugin loader not ready yet.');
            await dashboardLoadPlugins(themeData.themeColor);
        },
        getStats: () => (dashboardGetStats ? dashboardGetStats() : { totalCommands: 0, totalErrors: 0, topCommands: [], commandUsage: {}, knownUsers: 0, knownChats: 0 }),
        getHistoryPath: () => (dashboardGetHistoryPath ? dashboardGetHistoryPath() : ''),
        getBotStatus: () => {
            const { pluginCount, commandCount } = countPluginsAndCommands();
            return {
                accountId: currentAccount.id, // Stage 4 - lets the Dashboard frontend know which account it's running inside
                online: botIsOnline,
                uptimeSeconds: process.uptime(),
                startTime: PROCESS_START_ISO,
                nodeVersion: process.version,
                memoryUsageBytes: process.memoryUsage().rss,
                cpuUserMs: Math.round(process.cpuUsage().user / 1000),
                pluginCount,
                commandCount,
            };
        },

        // -------------------------------------------------------------
        // Stage 8, item #1 (Health Monitoring). Purely additive read-only
        // telemetry on top of the exact same connection/plugin state
        // Stage 1-7 already track - no new listeners are created for this.
        // -------------------------------------------------------------
        getHealth: () => {
            const { pluginCount, commandCount } = countPluginsAndCommands();
            const wdReport = watchdog.getReport(); // Stage 9, item #1/#15
            return {
                online: botIsOnline,
                connectionStatus: botIsOnline ? "connected" : "disconnected",
                lastSuccessfulConnection: runtime.lastSuccessfulConnectionIso,
                reconnectCount: runtime.reconnectAttempts,
                lastReconnectTime: runtime.lastReconnectIso,
                reconnectsLastHour: runtime.reconnectTimestamps.length,
                uptimeSeconds: process.uptime(),
                dashboardStatus: supervisedWorker ? "central" : (dashboardStarted ? "running" : "disabled"), // Stage 7-8.1: "central" = served by the Supervisor's ONE Dashboard
                // Stage 6.1.3 fix: multiple accounts each running their own
                // Dashboard can end up on different ports after an
                // auto-retry (see dashboard/server.js#startDashboard's
                // tryListen()) - this reports the ACTUAL port for this
                // account, null if the Dashboard isn't running for it.
                dashboardPort: !supervisedWorker && dashboardStarted ? (dashboardServer?.getDashboardPort?.() ?? null) : null,
                pluginSystemStatus: pluginCount > 0 || commandCount > 0 ? "ok" : "not_loaded",
                lastImportantError: runtime.lastImportantError || (dashboardGetLastTelemetryError ? dashboardGetLastTelemetryError() : null),
                memoryUsageBytes: process.memoryUsage().rss,
                // Stage 9 additions - purely additive fields; nothing above
                // this line changed shape, so any existing Dashboard/API
                // consumer keeps working unmodified.
                watchdogState: watchdogStarted ? wdReport.state : "disabled",
                watchdogSubsystems: watchdogStarted ? wdReport.subsystems : {},
                recovery: watchdogStarted ? wdReport.recovery : { lastRecovery: null, totalAttempts: 0, totalFailures: 0, recentHistory: [] },
                memory: memoryGuard.snapshot(),
            };
        },

        // Stage 9, item #1/#15 (Watchdog / Dashboard Integration) - full
        // report, for a dedicated Dashboard page/section beyond the
        // summary fields folded into getHealth() above.
        getWatchdogReport: () => watchdog.getReport(),

        // Stage 9, item #5 (Graceful Restart) - see requestRestart() below.
        // Requires the same Dashboard session auth + CSRF check server.js
        // already applies to every other admin action (plugin
        // enable/disable/reload, config changes, backup/restore).
        restartBot: (admin) => requestRestart(`dashboard admin (${admin || 'unknown'})`),

        // -------------------------------------------------------------
        // Stage 8, item #2 (Advanced Statistics) - delegates entirely to
        // handlers/telemetry.js (developed in place, see bootstrapSystem).
        // -------------------------------------------------------------
        getAdvancedStats: () => (dashboardGetAdvancedStats ? dashboardGetAdvancedStats() : null),

        // -------------------------------------------------------------
        // Stage 8, item #4 (Advanced Plugin Management) - thin pass-through
        // to handlers/plugins.js + handlers/pluginState.js.
        // -------------------------------------------------------------
        isCommandDisabled: (command) => (dashboardIsCommandDisabled ? dashboardIsCommandDisabled(command) : false),
        setPluginEnabled: (command, enabled, admin, allowProtected) =>
            dashboardSetPluginEnabledByCommand
                ? dashboardSetPluginEnabledByCommand(command, enabled, { admin, allowProtected: allowProtected === true })
                : { ok: false, reason: "plugin_system_not_ready" },
        getPluginStateInfo: (command) => (dashboardGetPluginStateInfo ? dashboardGetPluginStateInfo(command) : null),
        // Stage 7-8.1: plugin handlers hold functions and cannot cross IPC, so
        // the Worker builds the plain, serializable summary itself (one
        // round trip instead of one per plugin).
        getPluginsSummary: () => summarizePlugins(dashboardGetPlugins ? dashboardGetPlugins() : {}, {
            getPluginStateInfo: dashboardGetPluginStateInfo ? (c) => dashboardGetPluginStateInfo(c) : undefined,
        }),
        hasPluginCommand: (command) => Object.prototype.hasOwnProperty.call(dashboardGetPlugins ? dashboardGetPlugins() : {}, String(command)),
        getPluginStateInfoBatch: (commands) => {
            const out = {};
            for (const c of (Array.isArray(commands) ? commands : []).slice(0, 2000)) {
                out[String(c)] = dashboardGetPluginStateInfo ? dashboardGetPluginStateInfo(c) : null;
            }
            return out;
        },
        getLastPluginReload: () => (dashboardGetLastPluginReload ? dashboardGetLastPluginReload() : null),
        exportPluginState: () => (dashboardExportPluginState ? dashboardExportPluginState() : {}),
        importPluginState: (map) => (dashboardImportPluginState ? dashboardImportPluginState(map) : null),

        // Command Control: what every command is (file values / current values / override), and "re-read the overrides now".
        getCommandCatalog: () => (dashboardGetCommandCatalog ? dashboardGetCommandCatalog() : []),
        applyCommandOverrides: () => (dashboardReapplyCommandOverrides ? dashboardReapplyCommandOverrides() : null),

        // Used by Alerts (Stage 8, item #3) to evaluate reconnect-storm /
        // memory/error-spike/plugin-failure thresholds on demand (pull-based
        // - evaluated only when the Dashboard asks - no new timer at all).
        getAlertInputs: () => ({
            reconnectTimestamps: [...runtime.reconnectTimestamps],
            memoryUsageBytes: process.memoryUsage().rss,
            errorTimestamps: dashboardGetErrorTimestamps ? dashboardGetErrorTimestamps() : [],
            pluginErrors: dashboardGetAllPluginErrorCounts ? dashboardGetAllPluginErrorCounts() : [],
        }),
    };
}

function startDashboardOnce() {
    if (dashboardStarted) return;
    if (supervisedWorker) {
        // Stage 7-8.1: the ONE central Dashboard runs in the Supervisor
        // process (index.js -> core/CentralDashboard.js) and reaches this
        // Worker through DASH_QUERY / DASH_REPLY (core/account/dashboardRpc.js).
        // A Worker must not open a port, so there is nothing to start here.
        // `dashboardStarted` stays false on purpose: the watchdog's
        // dashboard/scheduler subsystems then report "not enabled for this
        // run" instead of trying to heal something that isn't this
        // process's job.
        return;
    }
    // Standalone (`node main.js` run directly, no Supervisor): keep the
    // original single-account Dashboard so local/dev use still works.
    dashboardStarted = true;
    import('./dashboard/server.js')
        .then((mod) => {
            dashboardServer = mod;
            mod.startDashboard(buildDashboardContext());
        })
        .catch((e) => {
            // Item #14: a Dashboard failure must never prevent the bot itself
            // from working.
            console.error('[Dashboard] Failed to start:', e?.message || e);
            recordImportantError('dashboard', e);
        });
}

async function shutdownDashboard() {
    try {
        await dashboardServer?.stopDashboard?.();
    } catch (e) {
        /* best-effort */
    }
}

async function bootstrapSystem() {

    try {
        const utilsPath = path.join(RESOURCE_DIR, 'utils');

        const loggerModule = await import(pathToFileURL(path.join(utilsPath, 'console.js')).href);
        logger = loggerModule.default;
        

        const soundModule = await import(pathToFileURL(path.join(utilsPath, 'sound.js')).href);
        

        // Stage 6, item #7/#8/#10: theme + sound selection now come from
        // THIS account's own accounts/<id>/config.json (see
        // core/account/themeConfig.js), not the two files every account
        // used to share (asta/themes/settings.txt, soundState.txt) - that
        // sharing was the actual "theme leakage between accounts" bug.
        // asta/themes/ itself is untouched: it's still where the shared
        // Theme Assets (ASCII art + mp3 per theme) live; only *which one
        // this account picked* moved into its own config.
        const isSoundEnabled = () => themeConfig.readThemeSoundConfig(RESOURCE_DIR).sound === true;

        play = (filePath) => { if(isSoundEnabled()) soundModule.play(filePath); };
        playError = () => { if(isSoundEnabled()) soundModule.playError(); };
        playLogout = () => { if(isSoundEnabled()) soundModule.playLogout(); };

    } catch (e) { 
        logger = console;
        play = () => {}; playError = () => {}; playLogout = () => {};
    }


    try {
        const { theme: selectedTheme } = themeConfig.readThemeSoundConfig(RESOURCE_DIR);
        // Stage 6.1: loading itself is now shared with index.js's Supervisor
        // banner (core/account/themeConfig.js#loadThemeAssets) instead of
        // being duplicated here. themeData.themeColor is still read (used
        // for chalk.hex(...) elsewhere in this file, e.g. the plugin-loader
        // summary line's color) - it's just no longer pushed into
        // terminalLogger from inside a Worker (see the comment by
        // `currentAccount.loadOrCreateConfig()` above for why).
        const assets = await themeConfig.loadThemeAssets(selectedTheme, RESOURCE_DIR);
        if (assets) {
            themeData = assets;
        }
    } catch (e) {}


    console.log(chalk.magenta('🚀 Loading Khalid Bot core...'));

    const configModule = await import(pathToFileURL(path.join(RESOURCE_DIR, 'asta', 'config.js')).href);
        config = configModule.default;

        const msgsModule = await import(pathToFileURL(path.join(RESOURCE_DIR, 'handlers', 'messages.js')).href);
        handleMessages = msgsModule.handleMessages;
        initializePlugins = msgsModule.initializePlugins;

        const eliteModule = await import(pathToFileURL(path.join(RESOURCE_DIR, 'handlers', 'elite-pro.js')).href);
        elitePro = eliteModule.default;

        // Stage 7 (Dashboard): reuse the exact same plugin loader and the
        // additive telemetry module - no second plugin scanner/loader is
        // created here.
        const pluginsModule = await import(pathToFileURL(path.join(RESOURCE_DIR, 'handlers', 'plugins.js')).href);
        dashboardGetPlugins = pluginsModule.getPlugins;
        dashboardLoadPlugins = pluginsModule.loadPlugins;

        // Stage 8, item #4 - same module, already-loaded exports. No second
        // plugin loader/enable-disable system is created.
        dashboardIsCommandDisabled = pluginsModule.isCommandDisabled;
        dashboardSetPluginEnabledByCommand = pluginsModule.setPluginEnabledByCommand;
        dashboardGetPluginStateInfo = pluginsModule.getPluginStateInfo;
        dashboardGetLastPluginReload = pluginsModule.getLastReloadTime;
        dashboardExportPluginState = pluginsModule.exportPluginState;
        dashboardImportPluginState = pluginsModule.importPluginState;
        dashboardGetAllPluginErrorCounts = pluginsModule.getAllPluginErrorCounts;
        // Command Control (developer overrides set from the Dashboard)
        dashboardGetCommandCatalog = pluginsModule.getCommandCatalog;
        dashboardReapplyCommandOverrides = pluginsModule.reapplyCommandOverrides;

        try {
            const telemetryModule = await import(pathToFileURL(path.join(RESOURCE_DIR, 'handlers', 'telemetry.js')).href);
            dashboardGetStats = telemetryModule.getStats;
            dashboardGetHistoryPath = telemetryModule.getHistoryPath;
            // Stage 8, item #2 (Advanced Statistics) - developed in-place on
            // top of Stage 7's telemetry.js, not a second stats system.
            dashboardGetAdvancedStats = telemetryModule.getAdvancedStats;
            dashboardGetLastTelemetryError = telemetryModule.getLastError;
            dashboardGetErrorTimestamps = telemetryModule.getErrorTimestamps;
            // Stage 9, item #4/#9 - flush the debounced stats.json write
            // immediately during Graceful Shutdown, instead of losing up
            // to 2s of statistics to the debounce window.
            flushTelemetryStats = typeof telemetryModule.flushStatsNow === 'function' ? telemetryModule.flushStatsNow : null;
        } catch (e) {
            // telemetry.js is additive - if it's ever missing, the dashboard
            // still starts, it just reports empty statistics/logs.
            dashboardGetStats = () => ({ totalCommands: 0, totalErrors: 0, topCommands: [], commandUsage: {}, knownUsers: 0, knownChats: 0 });
            dashboardGetHistoryPath = () => path.join(currentAccount.paths.data, 'History.txt');
            dashboardGetAdvancedStats = () => ({ daily: {}, dailyUsage: [], mostUsedPlugins: [], errorsByCommand: [], errorsByPlugin: [], usageByHour: new Array(24).fill(0), retentionDays: 0 });
            dashboardGetLastTelemetryError = () => null;
            dashboardGetErrorTimestamps = () => [];
            flushTelemetryStats = null;
        }
}


export async function startBot() {
  await bootstrapSystem();
  if (!runtime.readySent) { sendToSupervisor(ToSupervisor.READY); runtime.readySent = true; } // Stage 3, item #25
  startWatchdogOnce(); // Stage 9, item #1 - once per process; startBot() re-runs on every reconnect

  try {
    // Stage 6.1 fix (items #1/#2/#6/#7): a Worker's stdout is fully
    // captured and relayed LINE BY LINE by the Supervisor, which tags
    // each line with "[accountId]" on its own (see
    // core/account/AccountManager.js#_relayOutput). Printing the full
    // multi-line ASCII banner here used to get split into ~20 separate
    // lines by that relay, each one individually re-tagged - which is
    // both why the banner looked broken/monochrome after Stage 5/6 and
    // (for the short "Worker started" line specifically, which used to
    // go through this same Worker's OWN terminalLogger instance first)
    // why the account tag doubled up as "[default] [default]". The real,
    // full-color ASCII banner is now shown exactly once per `node .` run,
    // by the SUPERVISOR itself (see index.js#printBanner, which reads
    // this same theme system) - never by a Worker. This just logs one
    // small, plain, UNTAGGED line; the Supervisor's relay adds
    // "[accountId]" to it exactly once, producing "[default] 🚀 Worker
    // started" - never doubled, never split.
    if (!bannerPrinted) {
      bannerPrinted = true;
      console.log('🚀 Worker started');
    }
    if (themeData.soundPath) play(themeData.soundPath);

    await fs.ensureDir(sessionDir);
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    // WhatsApp rejects connections from an outdated client version with status 405 ("Connection
    // Failure"), and Baileys' own version list is often stale (it reported ...1043857760 as "latest"
    // while WhatsApp already required a newer one). So the live WhatsApp Web revision is read
    // straight from web.whatsapp.com, and the HIGHEST of every source that answered is used.
    let version;
    {
      const found = [];
      try {
        const latest = await fetchLatestBaileysVersion();
        if (latest?.version) found.push({ src: 'baileys', version: latest.version });
        console.log(`[WA] baileys version list: ${latest?.version ? latest.version.join('.') : 'none'}${latest?.error ? ` (error=${latest.error?.message || latest.error})` : ''}`);
      } catch (e) { console.log(`[WA] baileys version list failed: ${e?.message || e}`); }
      try {
        const ctl = new AbortController();
        const tm = setTimeout(() => ctl.abort(), 8000);
        const res = await fetch('https://web.whatsapp.com/sw.js', { signal: ctl.signal, headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' } });
        clearTimeout(tm);
        const mm = (await res.text()).match(/"client_revision":\s*(\d+)/);
        if (mm) found.push({ src: 'web.whatsapp.com', version: [2, 3000, Number(mm[1])] });
        console.log(`[WA] web.whatsapp.com revision: ${mm ? mm[1] : 'not found'} (http ${res.status})`);
      } catch (e) { console.log(`[WA] web.whatsapp.com version lookup failed: ${e?.message || e}`); }
      found.sort((x, y) => y.version[2] - x.version[2]);
      version = found[0]?.version;
      console.log(`[WA] using WhatsApp version: ${version ? version.join('.') : 'Baileys default'}${found[0] ? ` (from ${found[0].src})` : ''}`);
    }


    // The socket is created through a factory so that, for an UNPAIRED account, it can be
    // created only AFTER the phone number is known. Before: the socket was opened first and
    // then sat idle while the bot waited for the number; WhatsApp closes an idle unpaired
    // connection after a short time, so requestPairingCode() failed with "Connection Closed".
    // `browser` must be a platform name WhatsApp recognises, otherwise the server closes the
    // connection while a pairing code is requested ("Connection Closed"). The old value
    // ['MacOS', 'Chrome', '1.0.0'] is not a valid one. Registered sessions keep using it
    // unchanged; only the pairing flow (unpaired account) uses the recognised Ubuntu/Chrome one.
    const createSock = (browser = ['MacOS', 'Chrome', '1.0.0']) => installChannelBrand(installPrefixResolver(makeWASocket({
      auth: state,
      version,
      printQRInTerminal: false,
      browser,
      logger: pino({ level: 'silent' }),
      markOnlineOnConnect: true,
      syncFullHistory: false,
      getMessageHistory: async () => []
    })));

    let sock = null;
    if (state.creds.registered) {
      sock = createSock();
      runtime.setSock(sock); // Stage 2, item #8 - see AccountRuntime.js header
    }

    if (!state.creds.registered) {
      const bgColor = `#${themeData.themeColor}`;

      // Stage 4, item #15/#16 - Pairing without a required terminal.
      // resolvePairingCredentials() races two sources of a phone number
      // (and optional custom code): the Dashboard, via a structured PAIR
      // IPC message from the Supervisor (works for ANY worker, even one
      // started with stdio 'ignore' - see AccountManager.startAccount()),
      // and - unchanged from before Stage 4 - this exact terminal prompt
      // loop, which only runs at all if this worker actually owns a real
      // TTY. Whichever answers first wins; the other is abandoned. This
      // does not change single-account behavior at all: with one worker
      // and a real terminal, typing a phone number still works exactly
      // as before, and config.pairing.phone still skips prompting
      // entirely either way.
      async function resolvePairingCredentials() {
        // Stage 9: config.pairing is one shared file for every account, so it
        // is honoured only by the original single-account "default" bot.
        if (config?.pairing?.phone && currentAccount.id === DEFAULT_ACCOUNT_ID) {
          return {
            phoneNumber: config.pairing.phone.replace(/[^0-9]/g, ''),
            pairingCode: config?.pairing?.code ? config.pairing.code.toUpperCase().trim() : undefined,
          };
        }

        sendToSupervisor(ToSupervisor.PAIRING_WAITING);

        return new Promise((resolve) => {
          let done = false;
          const finish = (result) => {
            if (done) return;
            done = true;
            process.removeListener('message', onMessage);
            resolve(result);
          };

          const onMessage = (msg) => {
            if (msg && typeof msg === 'object' && msg.type === ToWorker.PAIR && msg.phoneNumber) {
              const clean = String(msg.phoneNumber).replace(/[^0-9]/g, '');
              if (clean.length > 6) {
                finish({ phoneNumber: clean, pairingCode: msg.code ? String(msg.code).toUpperCase().trim() : undefined });
              }
            }
          };
          process.on('message', onMessage);

          if (process.stdin && process.stdin.isTTY) {
            (async () => {
              let phoneNumber = null;
              while (!done && phoneNumber === null) {
                const input = await question(chalk.bgHex(bgColor).black(' PHONE : '));
                if (done) return;
                if (/^[0-9\s+\-\(\)]+$/.test(input) && input.trim().length > 0) {
                  const clean = input.replace(/[^0-9]/g, '');
                  if (clean.length > 6) { phoneNumber = clean; }
                  else console.log(chalk.red.bold("❌ Error: Phone number is too short."));
                } else {
                  console.log(chalk.red.bold("❌ Error: Please enter digits only."));
                }
              }
              if (done || phoneNumber === null) return;

              let pairingCode = null;
              while (!done && pairingCode === null) {
                const rawInput = await question(chalk.bgHex(bgColor).black(' Password (8 chars): '));
                if (done) return;
                const input = rawInput.trim();
                if (input.length !== 8) {
                  console.log(chalk.red.bold("❌ Error: Password must be 8 chars."));
                  continue;
                }
                const allowedRegex = /^[a-zA-Z0-9\u0600-\u06FF\u0400-\u04FF]+$/;
                if (!allowedRegex.test(input)) {
                  console.log(chalk.red.bold("❌ Error: Invalid characters."));
                  continue;
                }
                pairingCode = input.toUpperCase();
              }
              if (!done && phoneNumber && pairingCode) finish({ phoneNumber, pairingCode });
            })();
          }
        });
      }

      const { phoneNumber, pairingCode } = await resolvePairingCredentials();

      try {
        // Up to 3 tries, each on a FRESH socket: a first handshake that WhatsApp drops
        // ("Connection Closed") is retried instead of killing the worker straight away.
        let code;
        for (let attempt = 1; ; attempt++) {
          process.env.ASTA_PAIRING = '1'; // see core/baileysPatch.js - announce MACOS platform only while linking
          sock = createSock(Browsers.ubuntu('Chrome'));
          runtime.setSock(sock); // Stage 2, item #8 - see AccountRuntime.js header

          // Wait for the server's first QR event (= the handshake finished and the socket is
          // ready for authentication), max 12s; it is the signal recommended for pairing codes.
          await new Promise((resolve) => {
            const t = setTimeout(done, 12000);
            function done() { clearTimeout(t); sock.ev.off('connection.update', onUpd); resolve(); }
            function onUpd(u) {
              if (u?.connection === 'close') {
                const er = u.lastDisconnect?.error;
                console.log(chalk.yellow(`[WA] socket closed during pairing handshake: status=${er?.output?.statusCode ?? 'n/a'} message=${er?.message || 'n/a'}`));
              }
              if (u?.qr || u?.connection === 'close') done();
            }
            sock.ev.on('connection.update', onUpd);
          });

          // Wait (up to 15s) for the websocket to actually be open before asking for the code.
          const wsReady = () => {
            const ws = sock.ws;
            if (!ws) return false;
            if (typeof ws.isOpen === 'boolean') return ws.isOpen;
            return ws.readyState === 1;
          };
          for (let i = 0; i < 75 && !wsReady(); i++) await delay(200);
          await delay(1200);
          try {
            code = await sock.requestPairingCode(phoneNumber, pairingCode);
            break;
          } catch (e) {
            if (attempt >= 3 || !/closed|timed out|timeout|428|408/i.test(String(e?.message || e))) throw e;
            console.log(chalk.yellow(`⚠️ Pairing attempt ${attempt} failed (${e?.message || e}) - retrying on a fresh connection...`));
            try { sock.end(new Error('retry pairing')); } catch {}
            await delay(2500);
          }
        }
        console.log('\n────────── Pairing Information ──────────');
        console.log(`Phone Number : ${phoneNumber}`);
        console.log(`Pairing Code : ${code}`);
        console.log('─────────────────────────────────────────\n');
        sendToSupervisor(ToSupervisor.PAIRING_CODE, { phoneNumberMasked: maskPhoneNumber(phoneNumber), code }); // Stage 4, item #15/#17 - masked, never the full number

      } catch (err) {
        console.log(chalk.red.bold(`\n❌ Pairing failed: ${err?.message || err}\n`));
        sendToSupervisor(ToSupervisor.PAIRING_FAILED, { message: err?.message || String(err) });
        if(playError) playError();
        process.exit(1);
      }
    }

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection) runtime.setConnectionState(connection); // Stage 2, item #8

      if (connection === 'connecting') {
        if (logger) logger.info('Connecting to WhatsApp...');
      }

      if (connection === 'open') {
            logger.success('CONNECTED! Khalid Bot is online.');
            activeSock = sock;
            sendToSupervisor(ToSupervisor.CONNECTED, { phoneNumber: sock.user?.id ? String(sock.user.id).split(':')[0].split('@')[0] : undefined }); // Stage 3, item #25

            if(initializePlugins) await initializePlugins(themeData.themeColor);

            botIsOnline = true;
            import('./core/group/mainBotPriority.js').then((m) => m.getMainBotPriority().setMainOnline(true)).catch((e) => console.error('[Priority] failed:', e?.message || e));
            if ((process.env.ASTA_ACCOUNT_ID || 'default') === 'default') {
              import('./core/reports/forwarder.js').then((m) => m.attachReportForwarder(sock)).catch((e) => console.error('[Reports] forwarder failed to start:', e?.message || e));
            }
            import('./core/fajr/index.js').then((m) => m.attachFajr(sock)).catch((e) => console.error('[Fajr] failed to start:', e?.message || e));
            runtime.recordSuccessfulConnection(); // Stage 8, item #1 - Health Monitoring
            startDashboardOnce(); // Stage 7 - safe no-op if already started or disabled
            

            try {
                const botJid = jidNormalizedUser(sock.user.id);
                if (elitePro && !(await elitePro.isElite({ sock, id: botJid }))) {
                    console.log(chalk.yellow(`⚠️ Adding Bot (${botJid}) to Elite...`));
                    await elitePro.addElite({ sock, ids: [botJid] });
                }
            } catch (e) {}
      }

      if (connection === 'close') {
        import('./core/reports/forwarder.js').then((m) => m.detachReportForwarder()).catch(() => {});
        import('./core/fajr/index.js').then((m) => m.detachFajr()).catch(() => {});
        botIsOnline = false; // Stage 7 - dashboard status only, no behavior change
        import('./core/group/mainBotPriority.js').then((m) => m.getMainBotPriority().setMainOnline(false)).catch((e) => console.error('[Priority] failed:', e?.message || e));
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isBanned = statusCode === DisconnectReason.forbidden;


        if (statusCode === 408) {
            if(playError) playError();
            console.log(chalk.red.bold('\n──────────────────────────────────────────────────'));
            console.log(chalk.bgRed.white.bold(' ❌ INTERNET CONNECTION LOST (408) '));
            console.log(chalk.red(' Bot stopped due to lack of internet connection.'));
            console.log(chalk.red.bold('──────────────────────────────────────────────────\n'));
            process.exit(1); 
        }


        if (statusCode === 440) {
            if(playError) playError();
            console.log(chalk.magenta.bold('\n──────────────────────────────────────────────────'));
            console.log(chalk.bgMagenta.white.bold(' ⚠️ SECURITY ALERT (440) '));
            console.log(chalk.magenta(' Unknown party attempting to access session file.'));
            console.log(chalk.magenta(' Bot is preventing access.'));
            console.log(chalk.magenta(' If not you, please revoke session immediately.'));
            console.log(chalk.magenta.bold('──────────────────────────────────────────────────\n'));

        }

        
        if (isBanned) {
          if(playError) playError();
          console.log(chalk.red.bold('\n🚫 ACCOUNT BANNED! Send "3" to reset.\n'));
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          rl.question('', async (answer) => {
            if (answer.trim() === '3') {
              rl.close();
              sock.end(undefined);
              runtime.setSock(null); // Stage 2, item #13 - account-scoped cleanup only
              await delay(1000);
              await fs.remove(sessionDir); // accounts/<id>/auth/ only - never another account's data
              process.send?.('reset');
              process.exit();
            } else { process.exit(0); }
          });
          return; 
        }


        if (isLoggedOut) {
          sendToSupervisor(ToSupervisor.LOGGED_OUT); // Stage 3, item #25
          if(playLogout) playLogout();
          if (typeof process.send === 'function') {
            console.log(chalk.red.bold('\nWhatsApp session logged out. Connection files are being cleaned automatically.\n'));
            try { sock.end(undefined); } catch (e) {}
            runtime.setSock(null);
            return;
          }
          console.log(chalk.red.bold('\nLogged out. Send "2" to reset.\n'));
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          rl.question('', async (answer) => {
            if (answer.trim() === '2') {
              rl.close();
              sock.end(undefined);
              runtime.setSock(null); // Stage 2, item #13 - account-scoped cleanup only
              await delay(1000);
              await fs.remove(sessionDir); // accounts/<id>/auth/ only - never another account's data
              process.send?.('reset');
              process.exit();
            } else { process.exit(0); }
          });
          return;
        }


        if (statusCode !== 408 && statusCode !== 440) {
            console.log(chalk.yellow(`Connection closed (${statusCode}). Reconnecting...`));
            sendToSupervisor(ToSupervisor.DISCONNECTED); // Stage 3, item #25
            recordReconnect(); // Stage 8, item #1 - Health Monitoring
            setTimeout(startBot, 3000);
        }
      }
    });

    sock.ev.on('messages.upsert', async (m) => {
        try {
            if(handleMessages) await handleMessages(sock, m);
        } catch (err) {}
    });
    
// Welcome ("الترحيب") and reception ("الاستقبال") are two independent features handled by
// core/welcome/welcomeService.js (it replaced the inline handler that used to live here;
// the texts, the order and the per-member pause are unchanged). Their on/off files
// (welcome.json / welcomeGroups.json) and the custom texts live in THIS account's data dir.
// The same event also feeds the protection system's administrative-change audit.
sock.ev.on("group-participants.update", async (update) => {
  try {
    const { getMainBotPriority } = await import('./core/group/mainBotPriority.js');
    if (await getMainBotPriority().shouldYield({ sock, chatId: update?.id })) return;
  } catch (err) {
    console.log("PRIORITY CHECK ERROR:", err?.message || err);
  }
  try {
    const { handleDeveloperJoin } = await import('./core/welcome/developerWelcome.js');
    await handleDeveloperJoin(sock, update);
  } catch (err) {
    console.log("DEVELOPER WELCOME ERROR:", err?.message || err);
  }
  try {
    await getWelcomeService(currentAccount.paths.data).handleParticipantsUpdate(sock, update);
  } catch (err) {
    console.log("WELCOME ERROR:", err);
  }
  try {
    (await getProtection()).onParticipantsUpdate(sock, update);
  } catch (err) {
    console.log("SECURITY WATCH ERROR:", err?.message || err);
  }
});

    sock.ev.on('creds.update', saveCreds);

  } catch (err) {
    console.error('Startup Error:', err);
    setTimeout(startBot, 3000);
  }
}

connectionManager.connect(); // Stage 3, item #10 - delegates straight to startBot(), unchanged behavior

// =========================================================================
// Stage 9: Crash Protection, Graceful Shutdown, Graceful Restart.
// =========================================================================

// Item #3 (Crash Protection). Neither of these handlers existed before
// Stage 9. Both only LOG - they never hide an error, and the logger call
// itself is wrapped so a broken logger can never turn one error into a
// crash. `uncaughtException` additionally triggers a graceful shutdown
// with a non-zero exit code so index.js's existing supervisor (which
// already implements retry-limit + backoff/cooldown - see index.js) can
// restart the process cleanly; this file does not re-implement its own
// competing restart-loop protection for that path.
function safeLog(level, ...args) {
    try {
        (logger && typeof logger[level] === 'function' ? logger : console)[level](...args);
    } catch (e) {
        try { console.error(...args); } catch (e2) { /* truly nothing left to do */ }
    }
}

// Bounded guard so a tight crash loop (e.g. an exception thrown again
// during shutdown cleanup itself) can never hang this process forever
// retrying cleanup - after a few uncaught exceptions in a short window,
// skip straight to a fast, uncleaned exit and let index.js's supervisor
// (which has its own retry-limit + backoff) take over.
let uncaughtExceptionTimestamps = [];
function isCrashingRepeatedly() {
    const now = Date.now();
    uncaughtExceptionTimestamps = uncaughtExceptionTimestamps.filter(t => now - t < 60_000);
    uncaughtExceptionTimestamps.push(now);
    return uncaughtExceptionTimestamps.length > 5;
}

process.on('unhandledRejection', (reason) => {
    // Promise rejections are logged and tracked, but do not by themselves
    // bring the process down - most are recoverable (a failed HTTP call,
    // a bad message payload) and index.js's crash-restart path is a much
    // blunter instrument than is warranted here.
    safeLog('error', 'Unhandled Promise Rejection:', reason?.message || reason);
    try { recordImportantError('unhandledRejection', reason instanceof Error ? reason : new Error(String(reason))); } catch (e) {}
});

process.on('uncaughtException', (err) => {
    safeLog('error', 'Uncaught Exception:', err?.message || err);
    try { recordImportantError('uncaughtException', err); } catch (e) {}
    if (isCrashingRepeatedly()) {
        process.exit(1); // skip cleanup - let the supervisor's backoff handle it
        return;
    }
    gracefulShutdown('uncaughtException', { exitCode: 1 });
});

// Item #4 (Graceful Shutdown). Order matches the spec: stop accepting
// new work first (Watchdog, so it can't kick off a new self-heal mid
// shutdown), then Scheduler, then Dashboard, then flush Statistics, then
// tidy up. A hard timeout guarantees this can never hang the process
// forever, whatever step it gets stuck on.
let shuttingDown = false;
async function gracefulShutdown(signal, { exitCode = 0 } = {}) {
    if (shuttingDown) return;
    shuttingDown = true;

    const forceExitTimer = setTimeout(() => {
        safeLog('error', `Graceful shutdown (${signal}) exceeded its timeout - forcing exit.`);
        process.exit(exitCode || 1);
    }, 8000);
    if (forceExitTimer.unref) forceExitTimer.unref();

    safeLog('info', `Shutting down (${signal})...`);

    try { stopWatchdog(); } catch (e) {}
    try { dashboardScheduler.stopScheduler(); } catch (e) {}
    try { await shutdownDashboard(); } catch (e) {}
    try { if (flushTelemetryStats) flushTelemetryStats(); } catch (e) {}

    clearTimeout(forceExitTimer);
    process.exit(exitCode);
}
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Item #5 (Graceful Restart). Reuses the exact restart primitive that
// already exists in handlers/settings.js's performRestart() (send
// 'reset' to the parent supervisor via index.js's IPC channel, then
// exit) rather than inventing a second restart mechanism - this is just
// that same primitive, reached through the same Graceful Shutdown path
// used above, and exposed to the Dashboard's already-authenticated admin
// session instead of only WhatsApp password-reset/account-deletion
// flows. It never accepts or forwards any argument from the caller.
let restarting = false;
export async function requestRestart(reason = 'unspecified') {
    if (restarting) return { ok: false, reason: 'restart_already_in_progress' };
    restarting = true;
    safeLog('info', `Restart requested (${reason}).`);
    notifyDashboard('admin_action', `إعادة تشغيل البوت - السبب: ${reason}.`);

    const forceExitTimer = setTimeout(() => {
        try { process.send?.('reset'); } catch (e) {}
        process.exit(0);
    }, 8000);
    if (forceExitTimer.unref) forceExitTimer.unref();

    try { stopWatchdog(); } catch (e) {}
    try { dashboardScheduler.stopScheduler(); } catch (e) {}
    try { await shutdownDashboard(); } catch (e) {}
    try { if (flushTelemetryStats) flushTelemetryStats(); } catch (e) {}

    clearTimeout(forceExitTimer);
    try { process.send?.('reset'); } catch (e) {}
    process.exit(0);
    return { ok: true };
}
