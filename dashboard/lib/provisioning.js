

import { AuthError } from "./auth-store.js";
import { isPrimaryBotAccountId } from "./primary-bot.js";

export class ProvisioningError extends Error {
    constructor(message, { cause, code = "provisioning_failed" } = {}) {
        super(message);
        this.code = code;
        this.cause = cause;
    }
}

export function createProvisioner({ authStore, supervisor, onEvent = () => {} }) {

    const inFlight = new Map();

    async function provisionOnce(user) {
        const { account, created } = await supervisor.ensureOwnerAccount(user.userId);
        try {
            const linked = authStore.linkAccount(user.userId, account.accountId);
            onEvent("account.provisioned", { userId: user.userId, accountId: account.accountId, created });
            return { user: linked, accountId: account.accountId, created };
        } catch (e) {

            if (created) {
                try { await supervisor.deleteAccount(account.accountId); } catch (cleanupErr) {
                    onEvent("account.provisioning.rollback_failed", { userId: user.userId, accountId: account.accountId, reason: cleanupErr?.code || cleanupErr?.name || "error" });
                }
            }
            throw e;
        }
    }

    function ensureProvisioned(user) {
        if (!user?.userId) return Promise.reject(new ProvisioningError("Unknown user"));
        const running = inFlight.get(user.userId);
        if (running) return running;
        const p = (async () => {
            try {
                return await provisionOnce(user);
            } catch (e) {
                authStore.setProvisioningState(user.userId, "failed");
                onEvent("account.provisioning.failed", { userId: user.userId, reason: e?.code || e?.name || "error" });
                throw e;
            }
        })().finally(() => inFlight.delete(user.userId));
        inFlight.set(user.userId, p);
        return p;
    }

    async function registerUser({ username, password }) {
        const user = authStore.registerUser({ username, password });
        onEvent("user.registered", { userId: user.userId });
        try {
            const { user: linked, accountId } = await ensureProvisioned(user);
            return { user: linked, accountId };
        } catch (e) {

            let rolledBack = false;
            try {

                const all = await supervisor.listAccounts();
                const owned = (Array.isArray(all) ? all : all?.accounts || []).find((a) => a.ownerUserId === user.userId);
                if (owned?.accountId) await supervisor.deleteAccount(owned.accountId);
                rolledBack = authStore.removeUserById(user.userId);
            } catch (rollbackErr) {
                rolledBack = false;

                onEvent("user.registration.rollback_error", { userId: user.userId, reason: rollbackErr?.code || rollbackErr?.name || "error" });
            }
            if (rolledBack) {
                onEvent("user.registration.rolled_back", { userId: user.userId });
            } else {
                authStore.setProvisioningState(user.userId, "failed");
                onEvent("user.registration.rollback_incomplete", { userId: user.userId });
            }
            throw e;
        }
    }

    async function deprovisionUser(user) {
        if (!user?.userId) throw new ProvisioningError("Unknown user");
        // The primary bot (account "default") outlives its dashboard users - only the login is removed.
        if (user.accountId && !isPrimaryBotAccountId(user.accountId)) {

            await supervisor.deleteAccount(user.accountId);
        }
        const removed = authStore.removeUserById(user.userId);
        if (!removed) throw new AuthError("User not found.", "not_found");
        onEvent("user.deleted", { userId: user.userId, accountId: user.accountId || null });
        return true;
    }

    return { ensureProvisioned, registerUser, deprovisionUser };
}

export default { createProvisioner, ProvisioningError };
