import { readOverrides, writeOverride, removeOverride } from "./protectedOverrides.js";

export const PROTECTED_COMMANDS = Object.freeze(["اعدادات", "bot", "تفعيل", "on", "المطور", "تنصيب", "بلاغ"]);


/** Plugin folders (first path segment under plugins/) whose every command is protected. */
export const PROTECTED_FOLDERS = Object.freeze(["الزرف", "المطورين"]);

/** True if any of these command names is protected. */
export function hasProtectedCommand(commands) {
    return (Array.isArray(commands) ? commands : [commands])
        .filter((c) => c != null)
        .some((c) => PROTECTED_COMMANDS.includes(String(c).toLowerCase().trim()));
}

/** True if this plugin id ("<folder>/<file>.js", relative to plugins/) lives in a protected folder. */
export function isProtectedPluginId(pluginId) {
    if (typeof pluginId !== "string" || !pluginId) return false;
    const first = pluginId.split(/[\\/]/)[0];
    return PROTECTED_FOLDERS.includes(first);
}

/** The full rule for one plugin: locked by a core command, else the developer's override, else the folder rule. */
export function isProtectedPlugin(pluginId, commands) {
    if (hasProtectedCommand(commands)) return true;
    const override = typeof pluginId === "string" ? readOverrides()[pluginId] : null;
    if (override) return override.protected;
    return isProtectedPluginId(pluginId);
}

export function protectionInfo(pluginId, commands) {
    const locked = hasProtectedCommand(commands);
    const override = typeof pluginId === "string" ? readOverrides()[pluginId] : null;
    const source = locked ? "core" : override ? "override" : isProtectedPluginId(pluginId) ? "folder" : "none";
    return { protected: isProtectedPlugin(pluginId, commands), locked, source };
}

export function setProtection(pluginId, commands, wanted, by = null) {
    if (typeof pluginId !== "string" || !pluginId) return { ok: false, reason: "unknown_plugin" };
    if (hasProtectedCommand(commands)) return { ok: false, reason: "locked_core" };
    const value = Boolean(wanted);
    if (value === isProtectedPluginId(pluginId)) removeOverride(pluginId);
    else writeOverride(pluginId, value, by);
    return { ok: true, protected: value };
}

export default { PROTECTED_COMMANDS, PROTECTED_FOLDERS, hasProtectedCommand, isProtectedPluginId, isProtectedPlugin, protectionInfo, setProtection };
