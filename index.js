import './utils/loadEnv.js';
import { applyBaileysPatch } from './core/baileysPatch.js';

applyBaileysPatch(); // must run before any worker (main.js) loads Baileys
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import chalk from 'chalk';
import { AccountManager } from './core/account/AccountManager.js';
import { ControlServer } from './core/account/ControlServer.js';
import { CentralDashboard } from './core/CentralDashboard.js';
import { getScopedLogger, isInteractiveTTY } from './core/terminalLogger.js';
import * as themeConfig from './core/account/themeConfig.js';
import { detectEnvironment } from './utils/environment.js';
import { isNamedPipePath } from './core/account/socketPath.js';
import { loadConfig as loadDashboardConfig } from './dashboard/lib/config.js';
import { getLocalAddresses, getPublicAddress } from './utils/serverIp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Stage 5 (Production Console + Logger Refactor): every printed line in
// the Supervisor goes through core/terminalLogger.js. That module is the
// ONLY place a "[scope]" tag is attached to a line - see its file header
// and docs/STAGE_5_FINAL_AUDIT.md for why that rule exists (it's what
// used to double-print "[Account: default] [Account: default] ...").
// "system" is the Supervisor's own scope; each account gets its own
// stable-identity logger from getScopedLogger(id) below.
const systemLog = getScopedLogger('system');

async function printBanner() {
  // Stage 6.1 fix (items #1/#2): the real, full-color ASCII banner is
  // back - and per item #2 ("Banner يظهر مرة واحدة... وليس لكل Worker"),
  // it is shown EXACTLY ONCE per `node .` run, here, by the Supervisor -
  // never repeated per account. A Worker's own stdout is fully relayed
  // and re-tagged line-by-line by the Supervisor (see
  // core/account/AccountManager.js#_relayOutput's header comment), which
  // would shred a multi-line banner into one re-tagged log line per row
  // of ASCII art if a Worker ever printed it - see main.js's startBot()
  // for where that used to happen and docs/STAGE_6_1_FIX.md for the full
  // writeup. The Supervisor isn't itself an account and has no theme
  // selection of its own, so it shows "default"'s selected theme as the
  // platform's boot identity (falling back to the built-in one-line brand
  // mark below if "default" has no theme assets available for some
  // reason - e.g. a fresh install before any account has ever started).
  if (!isInteractiveTTY()) return;
  const themeName = themeConfig.getSelectedThemeName('default', __dirname);
  const assets = await themeConfig.loadThemeAssets(themeName, __dirname);
  if (assets && assets.asciiArt) {
    console.log(assets.asciiArt);
  } else {
    console.log(chalk.hex('#FF6BFF').bold('✦彡 ASTA BOT • KHALID • KURAMA 彡✦'));
    console.log(chalk.dim('Multi-Account Platform'));
  }
}

function printAccountSummary(accounts) {
  // Stage 5, item #16/#24: one compact, dynamic status block instead of
  // hundreds of scrolling lines. Numbers are always read live from
  // AccountManager - never hardcoded.
  const connected = accounts.filter((a) => a.worker && a.worker.status === 'connected').length;

  if (accounts.length <= 1) {
    const a = accounts[0];
    if (a) {
      const mark = a.worker && a.worker.status === 'connected' ? '✓' : '○';
      systemLog.info(`[${a.accountId}] ${mark} ${(a.worker && a.worker.status) || 'unknown'}`);
    }
    return;
  }

  const rows = accounts.map((a) => {
    const status = (a.worker && a.worker.status) || 'unknown';
    const mark = status === 'connected' ? '✓' : status === 'reconnecting' || status === 'pairing' ? '⚠' : '○';
    return `${mark} ${a.accountId.padEnd(14)} ${status.toUpperCase()}`;
  });
  const width = Math.max(...rows.map((r) => r.length), 'ASTA ACCOUNT STATUS'.length) + 2;
  console.log('╭' + '─'.repeat(width) + '╮');
  console.log('│ ' + 'ASTA ACCOUNT STATUS'.padEnd(width - 1) + '│');
  console.log('├' + '─'.repeat(width) + '┤');
  for (const row of rows) console.log('│ ' + row.padEnd(width - 1) + '│');
  console.log('╰' + '─'.repeat(width) + '╯');
  systemLog.info(`Accounts: ${accounts.length} · Connected: ${connected}`);
}

// Stage 3 (Real Multi-Account Runtime): index.js is now a real Supervisor.
// It no longer forks main.js directly or tracks a single `isRunning` flag -
// that responsibility (one worker process per account, crash-isolated
// restart-with-backoff, graceful stop) now lives in AccountManager, which
// this file drives but does not reimplement. See
// core/account/AccountManager.js and docs/STAGE_3_CHANGELOG.md.
//
// Stage 2 compatibility (§22): AccountManager.init() auto-registers the
// "default" account the first time it runs (when database/accounts.json
// doesn't exist yet or is empty), so `npm start` on a fresh checkout still
// boots exactly one account with zero configuration - identical to Stage 2.
// Once more accounts exist in the registry (see scripts/manage-account.js),
// the Supervisor starts all of them concurrently, each in its own process.
//
// Stage 5: the logger handed to AccountManager/ControlServer now just
// forwards to that account's own scoped logger - no local tag() string
// concatenation here anymore (that was the other half of the double-tag
// bug; see core/account/AccountManager.js#_relayOutput for the first
// half). getScopedLogger(id) always returns the same instance for a given
// id, so a Worker's relayed stdout and the Supervisor's own status lines
// for that account share one identity.
const accountManager = new AccountManager({
    projectRoot: __dirname,
    workerEntry: join(__dirname, 'main.js'),
    logger: {
        info: (id, msg) => getScopedLogger(id || 'system').info(msg),
        warn: (id, msg) => getScopedLogger(id || 'system').warn(msg),
        error: (id, msg) => getScopedLogger(id || 'system').error(msg),
    },
});

// Stage 4, item #13/#14 (Live Control Channel). Stage 7-8.1 update: the
// Dashboard no longer runs inside a Worker - the ONE central Dashboard runs
// in this process and uses an in-process client (no socket needed). This
// Unix-socket control server remains as the same control layer for EXTERNAL
// clients (local scripts/tools) - it shares one op table with the in-process
// client (core/account/controlOps.js), so there is still one control system.
// Since Stage 6.1, the default path (core/account/socketPath.js) auto-falls-
// back to $HOME/.asta/supervisor.sock on Android shared storage
// (/storage/emulated/0/...), where a Unix socket cannot be created at all -
// SUPERVISOR_SOCKET_PATH is only needed to override that default further.
const controlServer = new ControlServer({
    accountManager,
    // no explicit path: ControlServer reads SUPERVISOR_SOCKET_PATH itself and may fall back to another
    // location (recorded in database/supervisor.endpoint.json) when that path cannot be bound.
    logger: {
        info: (id, msg) => getScopedLogger(id || 'system').info(msg),
        warn: (id, msg) => getScopedLogger(id || 'system').warn(msg),
        error: (id, msg) => getScopedLogger(id || 'system').error(msg),
    },
});

// Stage 7-8.1 (Central Dashboard Migration): the ONE Dashboard for every
// account lives HERE, in the Supervisor process - Workers no longer start
// one. It talks to AccountManager through an in-process Supervisor client
// (the same control layer ControlServer exposes over the socket) and to each
// Worker over the existing DASH_QUERY/DASH_REPLY IPC. See
// core/CentralDashboard.js and docs/STAGE_7_8_FINAL.md.
const centralDashboard = new CentralDashboard({
    accountManager,
    logger: {
        info: (msg) => systemLog.info(msg),
        warn: (msg) => systemLog.warn(msg),
        error: (msg) => systemLog.error(msg),
        success: (msg) => systemLog.success(msg),
    },
});

let shuttingDown = false;

// Item #15 - Graceful Shutdown. Stops accepting new work (AccountManager
// itself refuses startAccount() once _shuttingDown is set - see stopAll()),
// asks every running worker to shut down (STOP IPC -> the worker's own
// gracefulShutdown(), same path SIGINT/SIGTERM already use inside main.js),
// waits up to WORKER_STOP_TIMEOUT_MS per worker, force-kills stragglers,
// then exits. Never deletes or truncates any account's auth/data files -
// stopAccount() only ever signals the worker; the worker owns its own files.
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    // Never let a hung step keep the process (and systemd's stop job) alive
    // forever: workers get WORKER_STOP_TIMEOUT_MS each (10s default) and are
    // force-killed after that, so this is only a last-resort backstop.
    const forceExit = setTimeout(() => {
        systemLog.error('Graceful shutdown took too long - forcing exit.');
        process.exit(1);
    }, parseInt(process.env.SHUTDOWN_FORCE_EXIT_MS || '13000', 10));
    forceExit.unref?.();
    systemLog.warn(`Received ${signal} - stopping the Dashboard and all accounts...`);
    // 1. Central Dashboard first: no new HTTP requests can reach a Worker
    //    that is about to be stopped.
    try {
        await centralDashboard.stop();
        systemLog.success('Central Dashboard stopped.');
    } catch (e) {
        systemLog.error(`Error while stopping the Dashboard: ${e?.message || e}`);
    }
    // 2. Workers, 3. control channel (below).
    try {
        await accountManager.stopAll();
        systemLog.success('All accounts stopped.');
    } catch (e) {
        systemLog.error(`Error while stopping accounts: ${e?.message || e}`);
    }
    try {
        await controlServer.stop();
    } catch (e) {
        systemLog.error(`Error while stopping the control channel: ${e?.message || e}`);
    }
    process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Stage 14, item #18 (Startup Diagnostics). Plain facts about THIS run -
// which platform it thinks it's on, and where it resolved every important
// directory/transport to - printed once, so a "why isn't this working on
// my machine" report starts from what actually happened instead of a
// guess. Deliberately never includes anything from accounts/*/auth,
// accounts/*/config.json, or the Dashboard's admin store - see the
// "never print" list below, matched to the same secrets this project
// already keeps out of every other log line (see terminalLogger.js).
async function printServerAddresses({ dashboardPort, dashboardConfig }) {
    const line = (label, value) => systemLog.info(`${chalk.dim(label + ':')} ${value}`);
    const locals = getLocalAddresses();
    line('Server Local IP', locals.length ? locals.map((l) => l.address).join(', ') : 'unavailable');
    const publicIp = await getPublicAddress();
    line('Server Public IP', publicIp || 'unavailable (no internet access or lookup blocked)');
    if (dashboardPort && publicIp && !['127.0.0.1', 'localhost', '::1'].includes(dashboardConfig.host)) {
        line('Dashboard (by IP)', `http://${publicIp}:${dashboardPort}`);
    }
}

function printStartupDiagnostics({ dashboardPort, dashboardConfig }) {
    const line = (label, value) => systemLog.info(`${chalk.dim(label + ':')} ${value}`);
    line('Environment', detectEnvironment());
    line('Project Root', __dirname);
    line('Accounts Directory', join(__dirname, 'accounts'));
    line('Database Directory', join(__dirname, 'database'));
    line(
        'Control Transport',
        isNamedPipePath(controlServer.socketPath)
            ? `Named Pipe (${controlServer.socketPath})`
            : (controlServer.server ? `Unix socket (${controlServer.socketPath})` : `unavailable (${controlServer.socketPath})`)
    );
    if (dashboardPort) {
        line('Dashboard', `http://${dashboardConfig.host}:${dashboardPort}`);
    } else {
        line('Dashboard', 'not running (DASHBOARD_ENABLED=false or failed to start - see above)');
    }
    line('Public URL', dashboardConfig.publicUrl || 'Not configured');
    line('Accounts Loaded', String(accountManager.listAccounts().length));
    printServerAddresses({ dashboardPort, dashboardConfig }).catch(() => {});
    // Never printed here, on purpose: passwords, session/CSRF tokens, WhatsApp
    // auth/creds, DASHBOARD_ADMIN_PASSWORD(_2), or any other .env secret.
}

async function main() {
    await printBanner();
    systemLog.info('Initializing...');
    await accountManager.init();
    systemLog.success('Account manager ready');

    // The control channel is a Stage 4 convenience for EXTERNAL clients - it
    // must never be able to take the whole bot down if it can't bind (e.g.
    // EACCES creating a Unix socket under Android/Termux's shared storage,
    // which doesn't support them at all). If it fails, log it clearly and keep
    // going without it: accounts still start normally, the central Dashboard
    // (which uses the in-process client, not this socket) is unaffected, and
    // scripts/manage-account.js still works offline (set SUPERVISOR_SOCKET_PATH
    // to a path under Termux's own $HOME to bring the socket back).
    try {
        await controlServer.start();
        systemLog.success('Control server ready');
    } catch (err) {
        systemLog.error(
            `Could not start the live control channel (${controlServer.socketPath}) - continuing without it: ${err?.message || err}`
        );
        systemLog.warn('External control-socket clients will not work until this is fixed. The accounts themselves and the central Dashboard are unaffected (the Dashboard talks to the Supervisor in-process).');
        if (err?.code === 'EACCES' || err?.code === 'ENOTSOCK' || err?.code === 'EPERM') {
            systemLog.warn(`This looks like the filesystem at "${controlServer.socketPath}" does not support Unix sockets (common on Android/Termux shared storage). Set SUPERVISOR_SOCKET_PATH in .env to a path under your app's private storage (e.g. Termux's own $HOME, not /storage/emulated/0/...) and restart.`);
        }
    }

    // Stage 7-8.1: start the ONE central Dashboard BEFORE the Workers, so it
    // is reachable (e.g. to pair an account) from the moment they boot -
    // previously a Worker's Dashboard only appeared after WhatsApp connected,
    // which made pairing an unpaired account impossible from the UI.
    // start() never throws: if it cannot bind, accounts still start.
    const dashboardResult = await centralDashboard.start();

    printStartupDiagnostics({
        dashboardPort: dashboardResult?.port || null,
        dashboardConfig: loadDashboardConfig(),
    });

    const ids = accountManager.listAccounts().map((a) => a.accountId);
    systemLog.info(`Starting ${ids.length} account(s): ${ids.join(', ')}`);
    for (const id of ids) {
        await accountManager.startAccount(id);
    }

    systemLog.success('ASTA is ready');
    printAccountSummary(accountManager.listAccounts());
}

main().catch((err) => {
    systemLog.error(`Fatal error during Supervisor startup: ${err?.message || err}`);
    process.exit(1);
});
