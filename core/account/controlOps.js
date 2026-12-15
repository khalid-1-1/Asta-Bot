/**
 * core/account/controlOps.js
 * -----------------------------------------------------------------------
 * Stage 7-8.1 - the SINGLE table of Supervisor control operations.
 *
 * Both transports call exactly this function:
 *   - core/account/ControlServer.js       (Unix socket; CLI tools / tests)
 *   - core/account/InProcessSupervisorClient.js (the central Dashboard, which
 *                                          now lives in the Supervisor process)
 * so there is one op list and one validation path - not two parallel control
 * systems that could drift apart.
 */

export const CONTROL_OPS = Object.freeze(new Set([
    'list', 'get', 'create', 'start', 'stop', 'restart', 'delete', 'pair',
    // Stage 7-8.1: forward a whitelisted dashboard query to a Worker
    // (AccountManager.queryWorkerDashboard - the DASH_QUERY/DASH_REPLY IPC).
    'query',
    // Stage 9 (multi-user SaaS)
    'ensureOwnerAccount', 'getSettings', 'updateSettings', 'disconnect', 'clearSession',
    // Command Control (developer overrides)
    'getCommandOverrides', 'getCommandCatalog',
]));

/**
 * @param {import('./AccountManager.js').AccountManager} manager
 * @param {string} op
 * @param {object} params
 */
export async function dispatchControlOp(manager, op, params = {}) {
    switch (op) {
        case 'list':
            return manager.listAccounts();
        case 'get':
            return manager.getAccount(params.accountId);
        case 'create':
            return manager.createAccount(params.accountId, params.ownerUserId ? { ownerUserId: params.ownerUserId } : undefined);
        case 'start':
            return manager.startAccount(params.accountId);
        case 'stop':
            return manager.stopAccount(params.accountId);
        case 'restart':
            return manager.restartAccount(params.accountId);
        case 'delete':
            return manager.deleteAccount(params.accountId);
        case 'pair':
            return manager.requestPairing(params.accountId, { phoneNumber: params.phoneNumber, code: params.code, authz: params.authz });
        case 'query':
            return manager.queryWorkerDashboard(
                params.accountId,
                params.method,
                Array.isArray(params.args) ? params.args : [],
                params.timeoutMs ? { timeoutMs: Number(params.timeoutMs) } : undefined,
            );
        case 'ensureOwnerAccount':
            return manager.ensureAccountForOwner(params.ownerUserId);
        case 'getSettings':
            return manager.getAccountSettings(params.accountId);
        case 'updateSettings':
            return manager.updateAccountSettings(params.accountId, params.patch, { role: params.role === 'developer' ? 'developer' : 'user' });
        case 'disconnect':
            return manager.disconnectWhatsApp(params.accountId);
        case 'clearSession':
            return manager.clearConnectionFiles(params.accountId, { reason: 'manual' });
        case 'getCommandOverrides':
            return manager.getCommandOverrides();
        case 'getCommandCatalog':
            return manager.getCommandCatalog();
        default:
            throw new Error(`Unhandled op "${op}"`);
    }
}

export default { CONTROL_OPS, dispatchControlOp };
