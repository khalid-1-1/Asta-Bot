
import path from "path";
import { PROTECTED_COMMANDS, protectionInfo, setProtection } from "../../core/protectedCommands.js";

export const PROTECTED_PLUGIN_HINT = PROTECTED_COMMANDS;

function pluginFolderId(handler) {
    if (!handler?.filePath) return null;
    const parts = String(handler.filePath).split(/[\\/]/);
    return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : null;
}

export function summarizePlugins(pluginsMap, state = {}) {
    const seen = new Set();
    const list = [];
    for (const [key, handler] of Object.entries(pluginsMap || {})) {
        if (!handler || seen.has(handler)) continue;
        seen.add(handler);

        const rawCommands = Array.isArray(handler.command)
            ? handler.command
            : handler.command
            ? [handler.command]
            : [key];

        const first = rawCommands[0];
        const stateInfo = state.stateInfoMap
            ? state.stateInfoMap[first] || null
            : typeof state.getPluginStateInfo === "function"
            ? state.getPluginStateInfo(first)
            : null;

        const pluginId = handler.pluginId || pluginFolderId(handler);
        const protection = protectionInfo(pluginId, rawCommands);
        list.push({
            command: first,
            pluginId,
            aliases: rawCommands.slice(1),
            category: handler.category || "عام",
            description: handler.description || null,
            usage: handler.usage || null,
            requiredLevel: handler.requiredLevel || (handler.elite ? "elite" : "user"),
            scope: handler.group ? "group" : handler.prv ? "private" : "any",
            cooldownMs: typeof handler.cooldown === "number" ? handler.cooldown : null,
            locked: handler.lock === "on",
            file: handler.filePath ? path.basename(handler.filePath) : "unknown",
            status: typeof handler.execute === "function" ? "active" : "invalid",
            disabled: Boolean(stateInfo?.disabled),
            errorCount: stateInfo?.errorCount || 0,
            lastError: stateInfo?.lastError || null,
            protected: protection.protected,
            protectedLocked: protection.locked,
            protectedSource: protection.source,
        });
    }
    return list;
}

export function changePluginProtection(plugins, command, wanted, by = null) {
    const wantedName = String(command || "").toLowerCase().trim();
    const entry = (Array.isArray(plugins) ? plugins : []).find(
        (p) => String(p.command).toLowerCase() === wantedName || (p.aliases || []).some((a) => String(a).toLowerCase() === wantedName)
    );
    if (!entry || !entry.pluginId) return { status: 404, body: { ok: false, reason: "not_found" }, entry: null };
    const result = setProtection(entry.pluginId, [entry.command, ...(entry.aliases || [])], wanted, by);
    return { status: result.ok ? 200 : 400, body: result, entry };
}

export default { summarizePlugins, changePluginProtection, PROTECTED_PLUGIN_HINT };
