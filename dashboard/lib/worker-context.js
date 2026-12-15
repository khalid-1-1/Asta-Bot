
import { AccountError, ErrorCodes, sanitizeErrorMessage } from "../../core/account/errors.js";

export function createWorkerContext(client, accountId) {
    const call = (method, ...args) => client.queryWorker(accountId, method, args);
    return {
        accountId,
        central: true,
        getBotStatus: () => call("getBotStatus"),
        getStats: () => call("getStats"),
        getAdvancedStats: () => call("getAdvancedStats"),
        getHealth: () => call("getHealth"),
        getWatchdogReport: () => call("getWatchdogReport"),
        getAlertInputs: () => call("getAlertInputs"),
        getPluginsSummary: () => call("getPluginsSummary"),
        hasPluginCommand: (command) => call("hasPluginCommand", command),
        getPluginStateInfo: (command) => call("getPluginStateInfo", command),
        getPluginStateInfoBatch: (commands) => call("getPluginStateInfoBatch", commands),
        getLastPluginReload: () => call("getLastPluginReload"),
        isCommandDisabled: (command) => call("isCommandDisabled", command),
        setPluginEnabled: (command, enabled, admin, allowProtected) => call("setPluginEnabled", command, enabled, admin, allowProtected === true),
        reloadAllPlugins: () => call("reloadAllPlugins"),
        exportPluginState: () => call("exportPluginState"),
        importPluginState: (map) => call("importPluginState", map),

        getHistoryPath: () => client.getAccountHistoryPath(accountId),

        restartBot: () => client.restartAccount(accountId),
    };
}

export function createFanOutContext(client) {
    return {
        central: true,
        async reloadAllPlugins() {
            const accounts = await client.listAccounts();
            const targets = accounts.filter((a) => a.worker && a.worker.pid != null && !["offline", "failed", "stopping"].includes(a.worker.status));
            if (targets.length === 0) return { reloaded: 0, failed: 0 };
            const settled = await Promise.allSettled(targets.map((a) => client.queryWorker(a.accountId, "reloadAllPlugins", [])));
            const failed = settled.filter((r) => r.status === "rejected");
            if (failed.length === settled.length) {
                throw new AccountError(ErrorCodes.WORKER_ERROR, sanitizeErrorMessage(failed[0].reason?.message || "Plugin reload failed on every account"));
            }
            return { reloaded: settled.length - failed.length, failed: failed.length };
        },
    };
}

const STOPPED = new Set(["offline"]);

export function toPublicAccountView(account) {
    if (!account) return account;
    const w = account.worker || null;
    const status = w?.status || "offline";

    let processStatus;

    if (status === "failed") processStatus = "failed";
    else if (!w || w.pid == null || STOPPED.has(status)) processStatus = "stopped";
    else if (status === "stopping") processStatus = "stopping";
    else if (status === "starting") processStatus = "starting";
    else processStatus = "running";

    let connectionStatus;
    if (status === "connected") connectionStatus = "connected";
    else if (status === "connecting" || status === "reconnecting" || status === "pairing" || status === "logged_out") connectionStatus = status;
    else connectionStatus = "disconnected";

    let health;
    // Fix #6 - flapping: a connected account that has been dropping repeatedly
    // inside the reconnect window is not "healthy" between drops.
    const reconnects = Number(w?.reconnectsInWindow || 0);
    if (processStatus === "running" && connectionStatus === "connected") {
        health = reconnects >= 3 ? "degraded" : (reconnects > 0 || (w?.restartCount || 0) > 0) ? "recovering" : "healthy";
    } else if (processStatus === "failed" || connectionStatus === "logged_out") health = "down";
    else if (processStatus === "stopped") health = "stopped";
    else health = "degraded";

    const { pid, ...workerRest } = w || {};
    return {
        ...account,
        worker: w ? { ...workerRest, lastError: w.lastError ? sanitizeErrorMessage(w.lastError) : null } : null,
        summary: {
            accountId: account.accountId,
            processStatus,
            connectionStatus,
            workerStatus: status,
            health,
        },
    };
}

export default { createWorkerContext, createFanOutContext, toPublicAccountView };
