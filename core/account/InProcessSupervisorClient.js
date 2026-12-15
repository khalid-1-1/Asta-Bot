/**
 * core/account/InProcessSupervisorClient.js
 * -----------------------------------------------------------------------
 * Stage 7-8.1 (Central Dashboard Migration).
 *
 * The ONE central Dashboard now runs inside the Supervisor process (see
 * core/CentralDashboard.js). It still talks to the Supervisor through the
 * same client interface the socket client (dashboard/lib/supervisor-client.js)
 * exposes - listAccounts/getAccount/createAccount/startAccount/... plus
 * queryWorker() - but here the call goes straight to AccountManager via the
 * shared dispatchControlOp() table instead of looping back through a Unix
 * socket to itself. That keeps the Dashboard working when the socket cannot
 * be bound (Termux/Android EACCES - index.js tolerates that), and means the
 * control layer is one code path, not two.
 *
 * Every call has a deadline (§19 "TIMEOUTS"): a hung Supervisor operation or
 * Worker can never leave a Dashboard request open forever. Note a timeout
 * only stops WAITING - a start/stop/delete already underway carries on inside
 * AccountManager, which is why the Dashboard reports it as "still in progress"
 * rather than "failed".
 */
import { dispatchControlOp } from './controlOps.js';
import { AccountError, ErrorCodes } from './errors.js';

const DEFAULT_READ_TIMEOUT_MS = 5000;
const DEFAULT_LIFECYCLE_TIMEOUT_MS = 30000; // stop (10s) + start, or stop + delete
const DEFAULT_WORKER_TIMEOUT_MS = 8000;

function withDeadline(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new AccountError(ErrorCodes.SUPERVISOR_TIMEOUT, `Request timeout (${label})`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {import('./AccountManager.js').AccountManager} accountManager
 * @param {object} [opts]
 * @param {number} [opts.readTimeoutMs]
 * @param {number} [opts.lifecycleTimeoutMs]
 * @param {number} [opts.workerTimeoutMs]
 */
export function createInProcessSupervisorClient(accountManager, opts = {}) {
    if (!accountManager) throw new Error('createInProcessSupervisorClient requires an accountManager');
    const readMs = opts.readTimeoutMs ?? parseInt(process.env.DASHBOARD_SUPERVISOR_TIMEOUT_MS || String(DEFAULT_READ_TIMEOUT_MS), 10);
    const lifecycleMs = opts.lifecycleTimeoutMs ?? parseInt(process.env.DASHBOARD_LIFECYCLE_TIMEOUT_MS || String(DEFAULT_LIFECYCLE_TIMEOUT_MS), 10);
    const workerMs = opts.workerTimeoutMs ?? parseInt(process.env.DASHBOARD_WORKER_TIMEOUT_MS || String(DEFAULT_WORKER_TIMEOUT_MS), 10);

    const call = (op, params, ms) => withDeadline(dispatchControlOp(accountManager, op, params), ms, op);

    return {
        inProcess: true,
        socketPath: null,
        listAccounts: () => call('list', {}, readMs),
        getAccount: (accountId) => call('get', { accountId }, readMs),
        createAccount: (accountId, options = {}) => call('create', { accountId, ownerUserId: options?.ownerUserId }, lifecycleMs),
        // Stage 9: idempotent "this user's account" (creates it exactly once), settings, disconnect.
        ensureOwnerAccount: (ownerUserId) => call('ensureOwnerAccount', { ownerUserId }, lifecycleMs),
        getSettings: (accountId) => call('getSettings', { accountId }, readMs),
        updateSettings: (accountId, patch, role) => call('updateSettings', { accountId, patch, role }, lifecycleMs),
        disconnectAccount: (accountId) => call('disconnect', { accountId }, lifecycleMs),
        clearSession: (accountId) => call('clearSession', { accountId }, lifecycleMs),
        // Command Control. Reads also work over the control socket; the WRITE path (a function) exists only in-process.
        getCommandOverrides: () => call('getCommandOverrides', {}, readMs),
        getCommandCatalog: () => call('getCommandCatalog', {}, readMs),
        saveCommandOverrides: (mutate) => accountManager.saveCommandOverrides(mutate),
        startAccount: (accountId) => call('start', { accountId }, lifecycleMs),
        stopAccount: (accountId) => call('stop', { accountId }, lifecycleMs),
        restartAccount: (accountId) => call('restart', { accountId }, lifecycleMs),
        deleteAccount: (accountId) => call('delete', { accountId }, lifecycleMs),
        pairAccount: (accountId, phoneNumber, code, authz) => call('pair', { accountId, phoneNumber, code, authz }, readMs),
        // Worker query: AccountManager has its own (shorter) per-request
        // timer; the outer deadline is a backstop slightly longer than it.
        queryWorker: (accountId, method, args = [], o = {}) => {
            const ms = o.timeoutMs || workerMs;
            return withDeadline(
                dispatchControlOp(accountManager, 'query', { accountId, method, args, timeoutMs: ms }),
                ms + 1000,
                'worker query',
            );
        },
        // Server-side only: never returned to a browser.
        getAccountHistoryPath: (accountId) => accountManager.getAccountHistoryPath(accountId),
    };
}

export default { createInProcessSupervisorClient };
