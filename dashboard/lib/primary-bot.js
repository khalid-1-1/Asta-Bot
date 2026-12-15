/**
 * dashboard/lib/primary-bot.js
 * -----------------------------------------------------------------------
 * The "primary" bot (account id `default`, the bot the project runs on) is
 * owned by the project owner's dashboard users, NOT by a Developer-Center
 * special case:
 *
 *   - Those users (default: Khalid_1 and Khalid_2) see the primary bot as an
 *     ordinary bot under "بوتي الشخصي" and edit its identity, settings,
 *     WhatsApp link, plugins ... from there like any other user.
 *   - Every other developer (Venom, ...) gets their OWN personal bot,
 *     provisioned automatically exactly like a normal user.
 *   - The Developer Center no longer edits bot identities.
 *
 * Which usernames are primary-bot users comes from the env var
 * PRIMARY_BOT_USERS (comma separated). Safety: a name only counts while its
 * role is "owner" - an ordinary self-registered user that happens to pick
 * one of these names can never reach the primary bot.
 */
import { ROLES } from "./roles.js";

export const PRIMARY_ACCOUNT_ID = "default";
const DEFAULT_PRIMARY_USERS = "Khalid_1,Khalid_2";

export function primaryBotUsernames(env = process.env) {
    const raw = String(env.PRIMARY_BOT_USERS ?? DEFAULT_PRIMARY_USERS);
    return new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

export function isPrimaryBotAccountId(accountId) {
    return accountId === PRIMARY_ACCOUNT_ID;
}

export function isPrimaryBotUser(user, env = process.env) {
    if (!user || user.disabled) return false;
    if (user.role !== ROLES.OWNER) return false;
    return primaryBotUsernames(env).has(String(user.username || "").toLowerCase());
}

/** Point one primary-bot user at the primary account (idempotent). Returns the (possibly updated) user. */
export function bindPrimaryBotUser(authStore, user, onEvent = () => {}) {
    if (!isPrimaryBotUser(user)) return user;
    if (user.accountId === PRIMARY_ACCOUNT_ID && user.provisioning === "complete") return user;
    const updated = authStore.bindAccount(user.userId, PRIMARY_ACCOUNT_ID) || user;
    onEvent("account.primary_bound", { userId: user.userId, previousAccountId: user.accountId || null });
    return updated;
}

/** Startup pass: bind every existing primary-bot user. */
export function bindPrimaryBotUsers(authStore, onEvent = () => {}) {
    let bound = 0;
    for (const user of authStore.listUsers()) {
        if (!isPrimaryBotUser(user)) continue;
        const before = user.accountId;
        const after = bindPrimaryBotUser(authStore, user, onEvent);
        if (after && after.accountId !== before) bound++;
    }
    return bound;
}

export default { PRIMARY_ACCOUNT_ID, primaryBotUsernames, isPrimaryBotAccountId, isPrimaryBotUser, bindPrimaryBotUser, bindPrimaryBotUsers };
