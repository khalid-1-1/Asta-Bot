

export const ROLES = Object.freeze({
    OWNER: "owner",
    ADMIN: "admin",
    MANAGER: "manager",
    VIEWER: "viewer",

    PENDING: "pending",

    USER: "user",
});

export const ALL_ROLES = Object.freeze([ROLES.OWNER, ROLES.ADMIN, ROLES.MANAGER, ROLES.VIEWER, ROLES.PENDING, ROLES.USER]);

export const ASSIGNABLE_ROLES = Object.freeze([ROLES.ADMIN, ROLES.MANAGER, ROLES.VIEWER, ROLES.USER]);

export const PERM = Object.freeze({
    USERS_MANAGE: "users.manage",
    BOT_CONTROL: "bot.control",
    PLUGINS_VIEW: "plugins.view",
    PLUGINS_MANAGE: "plugins.manage",

    COMMANDS_MANAGE: "commands.manage",
    LOGS_VIEW: "logs.view",
    STATS_VIEW: "stats.view",
    ALERTS_VIEW: "alerts.view",
    SETTINGS_VIEW: "settings.view",
    SETTINGS_MANAGE: "settings.manage",
    AUDIT_VIEW: "audit.view",
    SCHEDULER_MANAGE: "scheduler.manage",
    BACKUPS_MANAGE: "backups.manage",

    ACCOUNTS_VIEW: "accounts.view",
    ACCOUNTS_MANAGE: "accounts.manage",

    USERS_VIEW: "users.view",
    USERS_CREATE: "users.create",
    USERS_EDIT: "users.edit",
    USERS_DELETE: "users.delete",
    MANAGERS_ASSIGN: "managers.assign",
    DEVELOPERS_MANAGE: "developers.manage",
    INSTALL_MANAGE: "install.manage",
    INSTALL_CODES: "install.codes",
    IDENTITY_DEFAULT_MANAGE: "identity.default.manage",
    AUDIT_EXPORT: "audit.export",
    SENSITIVE_VIEW: "sensitive.view",
    KB_MANAGE: "kb.manage",
});

const ALL_PERMS = Object.values(PERM);

export const OWNER_ONLY_PERMS = Object.freeze([
    PERM.MANAGERS_ASSIGN,
    PERM.DEVELOPERS_MANAGE,
    PERM.INSTALL_CODES,
    PERM.IDENTITY_DEFAULT_MANAGE,
    PERM.SENSITIVE_VIEW,
]);

const MANAGER_DENIED = [PERM.COMMANDS_MANAGE, PERM.BACKUPS_MANAGE, PERM.SETTINGS_MANAGE, PERM.SCHEDULER_MANAGE, PERM.AUDIT_EXPORT, PERM.INSTALL_MANAGE, PERM.USERS_DELETE, ...OWNER_ONLY_PERMS];

export const SELF_PERM = Object.freeze({
    BOT: "self.bot",
});

const ROLE_PERMISSIONS = Object.freeze({
    [ROLES.OWNER]: [...ALL_PERMS, SELF_PERM.BOT],
    [ROLES.ADMIN]: [...ALL_PERMS.filter((p) => !OWNER_ONLY_PERMS.includes(p)), SELF_PERM.BOT],

    [ROLES.MANAGER]: [...ALL_PERMS.filter((p) => !MANAGER_DENIED.includes(p)), SELF_PERM.BOT],
    [ROLES.VIEWER]: [PERM.STATS_VIEW, SELF_PERM.BOT],
    [ROLES.PENDING]: [],
    [ROLES.USER]: [SELF_PERM.BOT],
});

export function isValidRole(role) {
    return ALL_ROLES.includes(role);
}

export function permissionsForRole(role) {
    return ROLE_PERMISSIONS[role] || [];
}

export function roleHasPermission(role, permission) {
    return permissionsForRole(role).includes(permission);
}

export function isDeveloperRole(role) {
    return role === ROLES.OWNER || role === ROLES.ADMIN;
}

export function isManagerRole(role) {
    return role === ROLES.MANAGER;
}

export function isResponsibleRole(role) {
    return role === ROLES.OWNER;
}

export function canManageTarget(actorRole, targetRole) {
    if (actorRole === ROLES.OWNER) return true;
    if (actorRole === ROLES.ADMIN) return targetRole === ROLES.MANAGER || targetRole === ROLES.USER || targetRole === ROLES.PENDING || targetRole === ROLES.VIEWER;
    if (isManagerRole(actorRole)) return targetRole === ROLES.USER || targetRole === ROLES.PENDING;
    return false;
}

export function canAssignRole(actorRole, newRole) {
    if (actorRole === ROLES.OWNER) return ASSIGNABLE_ROLES.includes(newRole);
    if (actorRole === ROLES.ADMIN) return newRole === ROLES.MANAGER || newRole === ROLES.USER || newRole === ROLES.VIEWER;
    if (isManagerRole(actorRole)) return newRole === ROLES.USER;
    return false;
}

export function assignableRolesFor(actorRole) {
    return ALL_ROLES.filter((r) => ASSIGNABLE_ROLES.includes(r) && canAssignRole(actorRole, r));
}

export function canOwnBot(role) {
    return roleHasPermission(role, SELF_PERM.BOT);
}

export function isUserRole(role) {
    return role === ROLES.USER;
}

export function roleLabel(role) {
    switch (role) {
        case ROLES.OWNER: return "Developer";
        case ROLES.ADMIN: return "Developer (Admin)";
        case ROLES.MANAGER: return "Manager";
        case ROLES.VIEWER: return "Viewer";
        case ROLES.PENDING: return "Pending Approval";
        case ROLES.USER: return "User";
        default: return role || "unknown";
    }
}
