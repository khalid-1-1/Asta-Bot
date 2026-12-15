/**
 * handlers/stats.js
 * -----------------------------------------------------------------------
 * Read-side facade over handlers/telemetry.js.
 *
 * telemetry.js is the ONLY writer of stats.json. Earlier this module kept its own
 * counters and flushed its own payload into the same file, which meant the chat
 * commands ("احصائيات" / "حالة") and the dashboard showed different numbers and
 * could overwrite each other. Now both read the same counters.
 */

import * as telemetry from "./telemetry.js";

const startedAt = Date.now();

const safeNumber = (n) => (Number.isFinite(n) ? n : 0);

export function recordCommand(command, senderId, chatId) {
  const sender = typeof senderId === "object" && senderId ? senderId : { pn: senderId || undefined };
  telemetry.recordCommand(command, sender, chatId);
}

export function recordError(command, err, pluginFile) {
  telemetry.recordError(command, err, pluginFile);
}

export function getSummary() {
  try {
    const base = telemetry.getStats();
    let advanced = null;
    try {
      advanced = telemetry.getAdvancedStats();
    } catch {
      advanced = null;
    }
    return {
      totalCommands: safeNumber(base.totalCommands),
      totalErrors: safeNumber(base.totalErrors),
      totalMessages: safeNumber(base.totalMessages),
      distinctCommands: Object.keys(base.commandUsage || {}).length,
      topCommands: (base.topCommands || []).slice(0, 5),
      knownUsers: safeNumber(base.knownUsers),
      knownChats: safeNumber(base.knownChats),
      today: advanced?.today || { commands: 0, errors: 0, messages: 0 },
      weekly: advanced?.weekly || { commands: 0, errors: 0, messages: 0 },
      uptimeSeconds: Math.floor(process.uptime()),
      startedAt,
    };
  } catch {
    return {
      totalCommands: 0,
      totalErrors: 0,
      totalMessages: 0,
      distinctCommands: 0,
      topCommands: [],
      knownUsers: 0,
      knownChats: 0,
      today: { commands: 0, errors: 0, messages: 0 },
      weekly: { commands: 0, errors: 0, messages: 0 },
      uptimeSeconds: Math.floor(process.uptime()),
      startedAt,
    };
  }
}

export function flush() {
  try {
    telemetry.flushStatsNow();
  } catch {
    /* best effort */
  }
}

const statsModule = { recordCommand, recordError, getSummary, flush };
export default statsModule;
