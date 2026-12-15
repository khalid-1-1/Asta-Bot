/**
 * core/account/dashboardMethods.js
 * -----------------------------------------------------------------------
 * Stage 7-8.1 - the ONE fixed list of Worker-side dashboard-context
 * functions the central Dashboard may invoke over DASH_QUERY. Both sides
 * check it: AccountManager.queryWorkerDashboard() refuses anything else
 * before sending, and the Worker (core/account/dashboardRpc.js) refuses it
 * again on receipt (defense in depth).
 *
 * Deliberately NOT in this list:
 *  - getPlugins   : returns handler objects (functions) - not serializable,
 *                   and the Dashboard only needs getPluginsSummary().
 *  - getHistoryPath: would send an absolute filesystem path over IPC; the
 *                   Supervisor derives the log path from the account id.
 *  - restartBot   : restarting is a Supervisor action (restartAccount).
 */
export const WORKER_QUERY_METHODS = Object.freeze(new Set([
    'getBotStatus',
    'getStats',
    'getAdvancedStats',
    'getHealth',
    'getWatchdogReport',
    'getAlertInputs',
    'getPluginsSummary',
    'hasPluginCommand',
    'getPluginStateInfo',
    'getPluginStateInfoBatch',
    'getLastPluginReload',
    'isCommandDisabled',
    'setPluginEnabled',
    'reloadAllPlugins',
    'exportPluginState',
    'importPluginState',
    // Stage 9 (multi-user SaaS): both act on THIS Worker's own account only.
    // Command Control: read the catalog / re-apply the developer's overrides (the Supervisor fans the latter out to every running Worker).
    'getCommandCatalog',
    'applyCommandOverrides',
    'applyAccountSettings',   // drop the cached settings so the new prefix / mode / on-off applies now
    'logoutWhatsApp',         // unlink this account's WhatsApp session (used by "Disconnect")
]));

export function isAllowedWorkerMethod(method) {
    return typeof method === 'string' && WORKER_QUERY_METHODS.has(method);
}

/** Notification kinds a Worker may push to the central Dashboard (DASH_NOTIFY). */
export const NOTIFY_KINDS = Object.freeze(new Set([
    'error', 'alert', 'reconnect', 'plugin_failure', 'admin_action', 'backup',
]));

export default { WORKER_QUERY_METHODS, isAllowedWorkerMethod, NOTIFY_KINDS };
