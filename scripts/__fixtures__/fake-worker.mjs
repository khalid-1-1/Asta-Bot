/**
 * scripts/__fixtures__/fake-worker.mjs
 * -----------------------------------------------------------------------
 * Stage 3 test fixture. Stands in for main.js in AccountManager.selftest.mjs
 * so the test suite can exercise real fork()/IPC/crash/restart/stop
 * behavior without depending on @whiskeysockets/baileys or any network
 * access (neither is available in every environment this project's tests
 * might run in). It speaks the same two things AccountManager actually
 * relies on from a real worker:
 *   1. Sends a READY message shortly after starting (core/account/ipc.js).
 *   2. Listens for a structured STOP message and exits(0) in response,
 *      mirroring main.js's gracefulShutdown() being triggered by IPC STOP.
 *
 * Test scenarios are controlled entirely through environment variables so
 * AccountManager's own forking code (which only knows how to set
 * ASTA_ACCOUNT_* vars) doesn't need any test-only special-casing:
 *   FAKE_WORKER_CRASH_IMMEDIATELY=1   -> throws right after READY (simulates a crash)
 *   FAKE_WORKER_EXIT_CODE=<n>          -> process.exit(n) right after READY
 *   FAKE_WORKER_IGNORE_STOP=1          -> never responds to STOP (tests the force-kill path)
 *
 * Stage 7-8.1 additions (central Dashboard tests) - all optional, all keyed
 * by ACCOUNT ID so one shared environment can make ONE account misbehave:
 *   FAKE_WORKER_CONNECT=1              -> sends CONNECTED after READY (status "connected")
 *   FAKE_WORKER_PAIRING_WAIT=<id,id>   -> those accounts send PAIRING_WAITING; a PAIR message is answered with PAIRING_CODE "CODE-<accountId>"
 *   FAKE_WORKER_DASH_HANG=<id,id>      -> those accounts never answer DASH_QUERY (timeout tests)
 *   FAKE_WORKER_DASH_ERROR=<id,id>     -> getStats throws an error containing a filesystem path (sanitization tests)
 *   FAKE_WORKER_CRASH_ON_QUERY=<id,id> -> the process exits when asked for getStats (isolation tests)
 *
 * Stage 9 (multi-user SaaS) additions:
 *   FAKE_WORKER_PAIRING_WAIT_ALL=1     -> EVERY account waits for pairing (user account ids are random, so they cannot be listed in advance)
 *   the fake context answers applyAccountSettings with the settings THIS process reads from ITS OWN account config (real accountSettings.js), and logoutWhatsApp.
 * DASH_QUERY is answered by the REAL core/account/dashboardRpc.js handler with
 * a small per-account fake context, so the allow-list and reply format under
 * test are the production ones.
 */
import { sendToSupervisor, ToSupervisor, ToWorker } from '../../core/account/ipc.js';
import { createDashboardQueryHandler } from '../../core/account/dashboardRpc.js';
import { invalidateSettingsCache, getLiveSettings } from '../../core/account/accountSettings.js';
import * as realPluginState from '../../handlers/pluginState.js';
import { isProtectedPlugin } from '../../core/protectedCommands.js';
import * as commandOverrides from '../../core/commandOverrides.js';

const ACCOUNT_ID = process.env.ASTA_ACCOUNT_ID || 'unknown';
const listHas = (envName) => (process.env[envName] || '').split(',').map((x) => x.trim()).filter(Boolean).includes(ACCOUNT_ID);
const pluginState = { [`cmd_${ACCOUNT_ID}`]: { disabled: false } };
// Stage 9: three more fake plugins that go through the REAL handlers/pluginState.js
// (so the developer-only protection rule is the real one): an ordinary command,
// the developer command (المطور) and a zarf-folder command.
const EXTRA = [
    { command: `menu_${ACCOUNT_ID}`, file: 'ادوات/menu.js' },
    { command: 'المطور', file: 'المطورين/Owner.js' },
    { command: `boom_${ACCOUNT_ID}`, file: 'الزرف/boom.js' },
];
const extra = (c) => EXTRA.find((p) => p.command === c);
const extraRow = (p) => ({ command: p.command, aliases: [], category: 'test', description: null, usage: null, requiredLevel: 'user', scope: 'any', cooldownMs: null, locked: false, file: p.file, status: 'active', disabled: realPluginState.isDisabled(p.file, [p.command]), errorCount: 0, lastError: null, protected: isProtectedPlugin(p.file, [p.command]) });
// Command Control: a fixed set of fake commands (the same on every account, like real plugin files) that goes
// through the REAL core/commandOverrides.js; the overrides file is read from <project root>/database/.
const PROJECT_ROOT = process.env.ASTA_PROJECT_ROOT || process.cwd();
const FAKE_HANDLERS = [
    { pluginId: 'ادوات/menu.js', command: ['menu', 'قائمة'], category: 'ادوات', description: 'shows the menu', usage: 'menu' },
    { pluginId: 'ادوات/download.js', command: ['تحميل', 'dl'], category: 'ادوات', elite: 'on', description: 'downloads a video', cooldown: 5000 },
    { pluginId: 'ادارة/kick.js', command: ['طرد', 'kick'], category: 'ادارة', elite: 'on', group: true, description: 'removes a member' },
    { pluginId: 'العاب/xo.js', command: ['xo'], category: 'العاب', group: true, description: 'tic tac toe' },
    { pluginId: 'المطورين/Owner.js', command: ['المطور'], category: 'المطورين', description: 'developer card' },
    { pluginId: 'الزرف/boom.js', command: ['boom'], category: 'الزرف', dev: 'on' },
    { pluginId: 'إعدادات/on-off.js', command: ['bot'], category: 'إعدادات', lock: 'on' },
];
let commandOverridesData = commandOverrides.readOverrides(PROJECT_ROOT).overrides;
const applyCommandOverridesNow = () => {
    commandOverridesData = commandOverrides.readOverrides(PROJECT_ROOT).overrides;
    for (const h of FAKE_HANDLERS) commandOverrides.applyToHandler(h, h.__base ? h.__base.names : [...h.command], commandOverridesData);
    return { plugins: FAKE_HANDLERS.length };
};
applyCommandOverridesNow();
const startedAt = Date.now();

const fakeContext = {
    // Stage 9 - same behaviour as main.js's buildDashboardContext():
    // Command Control (same contract as main.js)
    getCommandCatalog: () => commandOverrides.buildCatalog(FAKE_HANDLERS, commandOverridesData),
    applyCommandOverrides: () => applyCommandOverridesNow(),
    applyAccountSettings: () => { invalidateSettingsCache(); return getLiveSettings(); },
    logoutWhatsApp: async () => true,
    getBotStatus: () => ({ accountId: ACCOUNT_ID, workerMode: process.env.ASTA_WORKER_MODE || null, online: true, uptimeSeconds: (Date.now() - startedAt) / 1000, pluginCount: 1, commandCount: 1 }),
    getStats: () => {
        if (listHas('FAKE_WORKER_CRASH_ON_QUERY')) process.exit(3);
        if (listHas('FAKE_WORKER_DASH_ERROR')) throw new Error(`ENOENT: no such file or directory, open '/home/secret/${ACCOUNT_ID}/data/stats.json'`);
        return { accountId: ACCOUNT_ID, totalCommands: ACCOUNT_ID.length * 10, totalErrors: 0, topCommands: [], commandUsage: {}, knownUsers: 0, knownChats: 0 };
    },
    getAdvancedStats: () => ({ accountId: ACCOUNT_ID, daily: {}, dailyUsage: [], mostUsedPlugins: [], errorsByCommand: [], errorsByPlugin: [], usageByHour: new Array(24).fill(0), retentionDays: 0 }),
    getHealth: () => ({ accountId: ACCOUNT_ID, online: true, connectionStatus: 'connected', dashboardStatus: 'central', dashboardPort: null }),
    getWatchdogReport: () => ({ accountId: ACCOUNT_ID, state: 'ok', subsystems: {} }),
    getAlertInputs: () => ({ errorTimestamps: [], pluginErrors: [] }),
    getPluginsSummary: () => [{ command: `cmd_${ACCOUNT_ID}`, aliases: [], category: 'test', description: null, usage: null, requiredLevel: 'user', scope: 'any', cooldownMs: null, locked: false, file: 'fake.js', status: 'active', disabled: Boolean(pluginState[`cmd_${ACCOUNT_ID}`]?.disabled), errorCount: 0, lastError: null, protected: false }, ...EXTRA.map(extraRow)],
    hasPluginCommand: (c) => c === `cmd_${ACCOUNT_ID}` || Boolean(extra(c)),
    getPluginStateInfo: (c) => (extra(c) ? { pluginId: extra(c).file, disabled: realPluginState.isDisabled(extra(c).file, [c]) } : pluginState[c] || null),
    getPluginStateInfoBatch: (cs) => Object.fromEntries((cs || []).map((c) => [c, extra(c) ? { pluginId: extra(c).file, disabled: realPluginState.isDisabled(extra(c).file, [c]) } : pluginState[c] || null])),
    getLastPluginReload: () => null,
    isCommandDisabled: (c) => (extra(c) ? realPluginState.isDisabled(extra(c).file, [c]) : Boolean(pluginState[c]?.disabled)),
    setPluginEnabled: (c, enabled, admin, allowProtected) => {
        if (extra(c)) {
            const r = realPluginState.setDisabled(extra(c).file, !enabled, { commands: [c], admin, allowProtected: allowProtected === true });
            return r.ok ? { ok: true, command: c, disabled: !enabled, accountId: ACCOUNT_ID } : r;
        }
        if (!pluginState[c]) return { ok: false, reason: 'unknown_command' };
        pluginState[c].disabled = !enabled;
        return { ok: true, command: c, disabled: !enabled, accountId: ACCOUNT_ID };
    },
    reloadAllPlugins: () => { sendToSupervisor(ToSupervisor.DASH_NOTIFY, { kind: 'admin_action', text: 'fake reload done' }); return null; },
    exportPluginState: () => ({ ...pluginState, __owner: ACCOUNT_ID }),
    importPluginState: (map) => { for (const [k, v] of Object.entries(map || {})) if (k !== '__owner') pluginState[k] = v; return null; },
};

const handleDashboardQuery = createDashboardQueryHandler({
    buildContext: () => fakeContext,
    reply: (type, payload) => sendToSupervisor(type, payload),
});

sendToSupervisor(ToSupervisor.READY);
if (process.env.FAKE_WORKER_CONNECT === '1') sendToSupervisor(ToSupervisor.CONNECTED);
if (listHas('FAKE_WORKER_PAIRING_WAIT') || process.env.FAKE_WORKER_PAIRING_WAIT_ALL === '1') sendToSupervisor(ToSupervisor.PAIRING_WAITING);

if (process.env.FAKE_WORKER_EXIT_CODE) {
    process.exit(Number(process.env.FAKE_WORKER_EXIT_CODE));
}

if (process.env.FAKE_WORKER_CRASH_IMMEDIATELY === '1') {
    throw new Error('fake-worker: intentional test crash');
}

process.on('message', (msg) => {
    if (msg && typeof msg === 'object' && msg.type === ToWorker.PAIR) {
        sendToSupervisor(ToSupervisor.PAIRING_CODE, { phoneNumberMasked: '****', code: `CODE-${ACCOUNT_ID}` });
        return;
    }
    if (msg && typeof msg === 'object' && msg.type === ToWorker.DASH_QUERY) {
        if (listHas('FAKE_WORKER_DASH_HANG')) return; // never answers
        handleDashboardQuery(msg);
        return;
    }
    if (process.env.FAKE_WORKER_IGNORE_STOP === '1') return;
    if (msg && typeof msg === 'object' && msg.type === 'STOP') {
        process.exit(0);
    }
});

// Stay alive until the Supervisor stops or kills this process.
setInterval(() => {}, 60 * 60 * 1000);
