

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { ROLES, ASSIGNABLE_ROLES, isValidRole } from "./roles.js";
import { withFileLockSync } from "../../core/fileLock.js";
import { renameSyncRetrying } from "../../core/atomicIO.js";

const SCRYPT_KEYLEN = 64;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

const RESERVED_USERNAMES = new Set([
    "admin", "administrator", "root", "owner", "developer", "superadmin", "system",
    "support", "asta", "khalid", "moderator", "staff", "null", "undefined",
]);

function newUserId() {
    return "usr_" + crypto.randomBytes(9).toString("hex");
}

function scryptHash(password, salt) {
    return crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN).toString("hex");
}

function timingSafeEqualStrings(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) {
        crypto.timingSafeEqual(bufA, bufA);
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}

function passwordPolicyError(password, username) {
    if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
        return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
        return `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`;
    }
    if (username && password.toLowerCase().includes(String(username).toLowerCase())) {
        return "Password must not contain the username.";
    }
    return null;
}

export class AuthError extends Error {
    constructor(message, code = "auth_error") {
        super(message);
        this.code = code;
    }
}

export function createAuthStore(dataDir) {
    const filePath = path.join(dataDir, "admin.json");

    function ensureDir() {
        fs.mkdirSync(dataDir, { recursive: true });
    }

    function readAccounts() {
        let raw;
        try {
            raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
        } catch (e) {
            return [];
        }

        let accounts;
        if (Array.isArray(raw?.accounts)) {
            accounts = raw.accounts.filter((a) => a && a.username && a.salt && a.hash);
        } else if (raw && raw.username && raw.salt && raw.hash) {
            accounts = [raw];
        } else {
            return [];
        }

        const needsMigration = accounts.some((a) => !isValidRole(a.role) || !a.userId) || !accounts.some((a) => a.isPrimaryOwner);
        if (!needsMigration) return accounts;

        const sorted = [...accounts].sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
        const primaryUsername = accounts.find((a) => a.isPrimaryOwner)?.username || sorted[0]?.username;

        const migrated = accounts.map((a) => ({
            ...a,

            userId: a.userId || newUserId(),
            role: a.isPrimaryOwner ? ROLES.OWNER : a.username === primaryUsername ? ROLES.OWNER : isValidRole(a.role) ? a.role : ROLES.ADMIN,
            isPrimaryOwner: a.username === primaryUsername,
            disabled: Boolean(a.disabled),
            createdAt: a.createdAt || new Date().toISOString(),
            lastLoginAt: a.lastLoginAt || null,
            lastLoginIp: a.lastLoginIp || null,
            passwordChangedAt: a.passwordChangedAt || a.createdAt || new Date().toISOString(),
        }));
        writeAccounts(migrated);
        return migrated;
    }

    function writeAccounts(accounts) {
        ensureDir();

        const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
        try {
            fs.writeFileSync(tmp, JSON.stringify({ accounts }, null, 2), { mode: 0o600 });
            renameSyncRetrying(tmp, filePath);
        } catch (e) {
            try { fs.rmSync(tmp, { force: true }); } catch {  }
            throw e;
        }
        try {
            fs.chmodSync(filePath, 0o600);
        } catch (e) {

        }
    }

    const withLock = (fn) => withFileLockSync(filePath, fn);

    function hashAccount(username, password, { role, isPrimaryOwner = false, createdBy = null } = {}) {
        const salt = crypto.randomBytes(16).toString("hex");
        const now = new Date().toISOString();
        return {
            userId: newUserId(),
            username,
            salt,
            hash: scryptHash(password, salt),
            role,
            isPrimaryOwner,
            disabled: false,
            createdAt: now,
            createdBy,
            lastLoginAt: null,
            lastLoginIp: null,
            passwordChangedAt: now,

            accountId: null,
            provisioning: role === ROLES.USER ? "pending" : null,
            managerId: null,
        };
    }

    function ensureAccounts(wanted) {
        const existing = readAccounts();
        const existingUsernames = new Set(existing.map((a) => a.username));
        const alreadyHasPrimaryOwner = existing.some((a) => a.isPrimaryOwner);
        const createdAccounts = [];
        const newOnes = [];
        let grantedPrimaryOwner = alreadyHasPrimaryOwner;

        for (const w of wanted) {
            const username = (w.username || "").trim();
            if (!username || existingUsernames.has(username)) continue;

            let generatedPassword = null;
            let password = w.password;
            if (!password) {
                generatedPassword = crypto.randomBytes(12).toString("base64url");
                password = generatedPassword;
            }

            const isPrimaryOwner = !grantedPrimaryOwner && w.isPrimaryOwner !== false;
            if (isPrimaryOwner) grantedPrimaryOwner = true;
            const role = isPrimaryOwner ? ROLES.OWNER : isValidRole(w.role) ? w.role : ROLES.ADMIN;

            newOnes.push(hashAccount(username, password, { role, isPrimaryOwner, createdBy: "bootstrap" }));
            createdAccounts.push({ username, generatedPassword, role });
            existingUsernames.add(username);
        }

        if (newOnes.length) writeAccounts([...existing, ...newOnes]);

        return {
            createdAccounts,
            usernames: [...existing.map((a) => a.username), ...newOnes.map((a) => a.username)],
        };
    }

    function verify(username, password) {
        if (typeof username !== "string" || typeof password !== "string") return null;
        const accounts = readAccounts();

        const account = accounts.find((a) => timingSafeEqualStrings(a.username, username));
        const compareAgainst = account || { salt: crypto.randomBytes(16).toString("hex"), hash: "0".repeat(128) };

        let candidateHash;
        try {
            candidateHash = scryptHash(password, compareAgainst.salt);
        } catch (e) {
            return null;
        }
        const passwordMatches = timingSafeEqualStrings(compareAgainst.hash, candidateHash);

        if (!account || !passwordMatches || account.disabled) return null;
        if (account.mustChangePassword && Date.parse(account.tempPasswordExpiresAt) <= Date.now()) return null;
        return sanitize(account);
    }

    function findRaw(username) {
        return readAccounts().find((a) => a.username === username) || null;
    }

    function sanitize(account) {
        if (!account) return null;
        const { salt, hash, ...rest } = account;
        return rest;
    }

    function getUser(username) {
        return sanitize(findRaw(username));
    }

    function listUsers() {
        return readAccounts().map(sanitize);
    }

    function recordLogin(username, ip) {
        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.username === username);
        if (idx === -1) return;
        accounts[idx] = { ...accounts[idx], lastLoginAt: new Date().toISOString(), lastLoginIp: ip || null };
        writeAccounts(accounts);
    }

    function assertCanModifyTarget(target) {
        if (!target) throw new AuthError("User not found.", "not_found");
        if (target.isPrimaryOwner) {
            throw new AuthError("The Primary Owner account is protected and cannot be modified.", "primary_owner_protected");
        }
        return true;
    }

    function createUser({ username, password, role, createdBy, managerId = null }) {
        username = String(username || "").trim();
        if (!username || username.length < 3) throw new AuthError("Username must be at least 3 characters.", "invalid_username");
        if (!/^[a-zA-Z0-9_.-]+$/.test(username)) throw new AuthError("Username may only contain letters, numbers, '.', '_', '-'.", "invalid_username");
        if (!ASSIGNABLE_ROLES.includes(role)) throw new AuthError("Invalid role.", "invalid_role");
        const pwErr = passwordPolicyError(password, username);
        if (pwErr) throw new AuthError(pwErr, "weak_password");

        const accounts = readAccounts();
        if (accounts.some((a) => a.username.toLowerCase() === username.toLowerCase())) {
            throw new AuthError("A user with that username already exists.", "duplicate_username");
        }

        const account = hashAccount(username, password, { role, isPrimaryOwner: false, createdBy: createdBy || null });
        if (managerId) {
            const mgr = accounts.find((a) => a.userId === managerId && a.role === ROLES.MANAGER && !a.disabled);
            if (!mgr) throw new AuthError("Manager not found.", "manager_not_found");
            if (role !== ROLES.USER) throw new AuthError("Only regular users can belong to a manager.", "invalid_manager_target");
            account.managerId = mgr.userId;
        }
        writeAccounts([...accounts, account]);
        return sanitize(account);
    }

    function registerUser({ username, password }) {
        username = String(username || "").trim();
        if (!username || username.length < 3) throw new AuthError("Username must be at least 3 characters.", "invalid_username");
        if (username.length > 32) throw new AuthError("Username must be at most 32 characters.", "invalid_username");
        if (!/^[a-zA-Z0-9_.-]+$/.test(username)) throw new AuthError("Username may only contain letters, numbers, '.', '_', '-'.", "invalid_username");
        if (RESERVED_USERNAMES.has(username.toLowerCase())) throw new AuthError("That username is not available.", "duplicate_username");
        const pwErr = passwordPolicyError(password, username);
        if (pwErr) throw new AuthError(pwErr, "weak_password");

        const accounts = readAccounts();
        if (accounts.some((a) => a.username.toLowerCase() === username.toLowerCase())) {
            throw new AuthError("That username is not available.", "duplicate_username");
        }
        const account = hashAccount(username, password, { role: ROLES.USER, isPrimaryOwner: false, createdBy: "self-registration" });
        writeAccounts([...accounts, account]);
        return sanitize(account);
    }

    function getUserById(userId) {
        if (typeof userId !== "string" || !userId) return null;
        return sanitize(readAccounts().find((a) => a.userId === userId) || null);
    }

    function linkAccount(userId, accountId) {
        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.userId === userId);
        if (idx === -1) throw new AuthError("User not found.", "not_found");
        const current = accounts[idx];
        if (current.accountId && current.accountId !== accountId) {
            throw new AuthError("This user already owns a different account.", "account_already_linked");
        }
        accounts[idx] = { ...current, accountId, provisioning: "complete", provisionedAt: current.provisionedAt || new Date().toISOString() };
        writeAccounts(accounts);
        return sanitize(accounts[idx]);
    }

    // Force-points a user at an account (used for the primary bot, see primary-bot.js). Unlike
    // linkAccount() it does not refuse when the user already owns a different account.
    function bindAccount(userId, accountId) {
        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.userId === userId);
        if (idx === -1) return null;
        accounts[idx] = { ...accounts[idx], accountId, provisioning: "complete", provisionedAt: accounts[idx].provisionedAt || new Date().toISOString() };
        writeAccounts(accounts);
        return sanitize(accounts[idx]);
    }

    function unlinkAccount(userId) {
        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.userId === userId);
        if (idx === -1) return null;
        accounts[idx] = { ...accounts[idx], accountId: null, provisioning: "pending" };
        writeAccounts(accounts);
        return sanitize(accounts[idx]);
    }

    function setProvisioningState(userId, state) {
        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.userId === userId);
        if (idx === -1) return null;
        accounts[idx] = { ...accounts[idx], provisioning: state };
        writeAccounts(accounts);
        return sanitize(accounts[idx]);
    }

    function removeUserById(userId) {
        const accounts = readAccounts();
        const target = accounts.find((a) => a.userId === userId);
        if (!target) return false;
        assertCanModifyTarget(target);
        writeAccounts(accounts.filter((a) => a.userId !== userId));
        return true;
    }

    function changeRole(targetUsername, newRole) {
        if (!ASSIGNABLE_ROLES.includes(newRole)) throw new AuthError("Invalid role.", "invalid_role");
        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.username === targetUsername);
        if (idx === -1) throw new AuthError("User not found.", "not_found");
        assertCanModifyTarget(accounts[idx]);
        const previous = accounts[idx];
        accounts[idx] = {
            ...previous,
            role: newRole,

            provisioning: !previous.accountId ? "pending" : previous.provisioning ?? "complete",
        };
        if (newRole !== ROLES.USER) accounts[idx].managerId = null;
        if (previous.role === ROLES.MANAGER && newRole !== ROLES.MANAGER) {
            for (let i = 0; i < accounts.length; i++) {
                if (accounts[i].managerId === previous.userId) accounts[i] = { ...accounts[i], managerId: null };
            }
        }
        writeAccounts(accounts);
        return sanitize(accounts[idx]);
    }

    function setManager(targetUsername, managerUsername, actingUsername) {
        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.username === targetUsername);
        if (idx === -1) throw new AuthError("User not found.", "not_found");
        const target = accounts[idx];
        if (target.role !== ROLES.USER) throw new AuthError("Only regular users can belong to a manager.", "invalid_manager_target");
        let managerId = null;
        if (managerUsername) {
            const mgr = accounts.find((a) => a.username === managerUsername);
            if (!mgr || mgr.role !== ROLES.MANAGER || mgr.disabled) throw new AuthError("Manager not found.", "manager_not_found");
            managerId = mgr.userId;
        }
        accounts[idx] = { ...target, managerId, managerAssignedAt: new Date().toISOString(), managerAssignedBy: actingUsername || null };
        writeAccounts(accounts);
        return sanitize(accounts[idx]);
    }

    function inManagerScope(manager, target) {
        if (!manager || !target || manager.role !== ROLES.MANAGER) return false;
        if (target.role !== ROLES.USER && target.role !== ROLES.PENDING) return false;
        if (target.managerId) return target.managerId === manager.userId;
        return target.createdBy === manager.username;
    }

    function listManagedBy(manager) {
        return readAccounts().filter((a) => inManagerScope(manager, a)).map(sanitize);
    }

    function setDisabled(targetUsername, disabled, actingUsername) {
        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.username === targetUsername);
        if (idx === -1) throw new AuthError("User not found.", "not_found");
        assertCanModifyTarget(accounts[idx]);
        if (targetUsername === actingUsername && disabled) {
            throw new AuthError("You cannot disable your own account.", "cannot_self_disable");
        }
        accounts[idx] = { ...accounts[idx], disabled: Boolean(disabled) };
        writeAccounts(accounts);
        return sanitize(accounts[idx]);
    }

    function deleteUser(targetUsername, actingUsername) {
        const accounts = readAccounts();
        const target = accounts.find((a) => a.username === targetUsername);
        if (!target) throw new AuthError("User not found.", "not_found");
        assertCanModifyTarget(target);
        if (targetUsername === actingUsername) {
            throw new AuthError("You cannot delete your own account.", "cannot_self_delete");
        }
        writeAccounts(accounts.filter((a) => a.username !== targetUsername));
        return true;
    }

    function changeOwnPassword(username, currentPassword, newPassword) {
        const matched = verify(username, currentPassword);
        if (!matched) throw new AuthError("Current password is incorrect.", "wrong_password");
        const pwErr = passwordPolicyError(newPassword, username);
        if (pwErr) throw new AuthError(pwErr, "weak_password");
        if (matched.mustChangePassword && newPassword === currentPassword) throw new AuthError("Choose a password different from the temporary one.", "same_password");

        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.username === username);
        if (idx === -1) throw new AuthError("User not found.", "not_found");
        const salt = crypto.randomBytes(16).toString("hex");
        accounts[idx] = {
            ...accounts[idx],
            salt,
            hash: scryptHash(newPassword, salt),
            passwordChangedAt: new Date().toISOString(),
            mustChangePassword: false,
            tempPasswordExpiresAt: null,
        };
        writeAccounts(accounts);
        return sanitize(accounts[idx]);
    }

    function changeOwnUsername(username, password, newUsername) {
        if (!verify(username, password)) throw new AuthError("Current password is incorrect.", "wrong_password");
        const next = String(newUsername || "").trim();
        if (next.length < 3) throw new AuthError("Username must be at least 3 characters.", "invalid_username");
        if (!/^[a-zA-Z0-9_.-]+$/.test(next)) throw new AuthError("Username may only contain letters, numbers, '.', '_', '-'.", "invalid_username");
        if (RESERVED_USERNAMES.has(next.toLowerCase())) throw new AuthError("That username is not available.", "duplicate_username");
        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.username === username);
        if (idx === -1) throw new AuthError("User not found.", "not_found");
        if (accounts.some((a, i) => i !== idx && a.username.toLowerCase() === next.toLowerCase())) {
            throw new AuthError("A user with that username already exists.", "duplicate_username");
        }
        const updated = accounts.map((a, i) => (i === idx ? { ...a, username: next, usernameChangedAt: new Date().toISOString() } : a.createdBy === username ? { ...a, createdBy: next } : a));
        writeAccounts(updated);
        return sanitize(updated[idx]);
    }

    function resetPassword(targetUsername, newPassword, { temporary = false } = {}) {
        const accounts = readAccounts();
        const idx = accounts.findIndex((a) => a.username === targetUsername);
        if (idx === -1) throw new AuthError("User not found.", "not_found");
        assertCanModifyTarget(accounts[idx]);
        const pwErr = passwordPolicyError(newPassword, targetUsername);
        if (pwErr) throw new AuthError(pwErr, "weak_password");

        const salt = crypto.randomBytes(16).toString("hex");
        accounts[idx] = {
            ...accounts[idx],
            salt,
            hash: scryptHash(newPassword, salt),
            passwordChangedAt: new Date().toISOString(),
            mustChangePassword: temporary,
            tempPasswordExpiresAt: temporary ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() : null,
        };
        writeAccounts(accounts);
        return sanitize(accounts[idx]);
    }

    const store = {
        ensureAccounts,
        verify,
        readAccounts,
        getUser,
        listUsers,
        recordLogin,
        createUser,
        registerUser,
        getUserById,
        linkAccount,
        bindAccount,
        unlinkAccount,
        setProvisioningState,
        removeUserById,
        changeRole,
        setManager,
        inManagerScope,
        listManagedBy,
        setDisabled,
        deleteUser,
        changeOwnPassword,
        resetPassword,
        changeOwnUsername,
    };

    const MUTATORS = [
        "ensureAccounts", "recordLogin", "createUser", "registerUser", "linkAccount", "bindAccount", "unlinkAccount",
        "setProvisioningState", "removeUserById", "changeRole", "setManager", "setDisabled", "deleteUser",
        "changeOwnPassword", "changeOwnUsername", "resetPassword",
    ];
    for (const name of MUTATORS) {
        const original = store[name];
        store[name] = (...args) => withLock(() => original(...args));
    }
    return store;
}
