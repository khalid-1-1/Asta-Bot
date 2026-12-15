/**
 * core/account/AccountDataInitializer.js
 * -----------------------------------------------------------------------
 * Stage 4, items #3/#4/#9/#10.
 *
 * "Do not assume these files will appear by accident" (Stage 4 brief).
 * This module is the ONE place that knows the correct on-disk default for
 * every runtime JSON file an account needs, and it is deliberately NOT
 * guessing those defaults - every shape below was read directly out of
 * the code that actually consumes the file (see the comment on each
 * entry). The call site is AccountContext.ensureDirectories() (new
 * account, or repairing an existing one at Supervisor startup) - see
 * that file.
 *
 * Behavior:
 *   - A file that doesn't exist yet is created with its default.
 *   - A file that exists and parses fine is left completely untouched -
 *     existing data is never overwritten (Stage 4 brief §9).
 *   - A file that exists but is corrupt is quarantined (renamed, not
 *     deleted - see core/account/safeJson.js) and recreated with the
 *     default, with a clear log line.
 *   - History.txt is a plain text file, not JSON - "create if missing",
 *     never touched otherwise, no corruption handling needed since a
 *     text file can't fail to parse.
 */

import fs from 'fs';
import path from 'path';
import { readJsonSafe, writeJsonAtomic } from './safeJson.js';

/**
 * Every entry's default was read directly from the code that consumes it:
 *  - groupStates.json  -> handlers/messages.js getGroupStates() / plugins/إعدادات/on-off.js: `{}` (chatId -> boolean)
 *  - pluginState.json  -> handlers/pluginState.js defaultState(): `{ plugins: {} }`
 *  - stats.json        -> handlers/stats.js flush() payload shape
 *  - groups.json       -> plugins/المطورين/"Steal 1.js": `let groups = {}` (index -> groupId)
 *  - guilds.json       -> plugins/النقابات/guilds.js loadGuilds(): `{}` (form name -> steps)
 *  - welcome.json      -> main.js loadJSON()/welcomeData: `{}` (groupId -> message)
 *  - welcomeGroups.json-> main.js loadJSON()/formData: `{}` (groupId -> form config)
 *  - owner-pro.json    -> handlers/owner-pro.js: jsonion keys "jids"/"lids"/"twice" -
 *                         elite-pro.js's equivalent calls .get("lids").includes(...)
 *                         with NO fallback on some paths, so a missing key here is a
 *                         real crash risk, not just a nicety - this default matters.
 *  - sub-owner.json    -> handlers/sub-owner.js: jsonion key "ids": `{ ids: [] }`
 *  - elite-pro.json    -> handlers/elite-pro.js: same "jids"/"lids"/"twice" shape as owner-pro.
 */
function jsonDefaults() {
    return {
        'groupStates.json': {},
        'pluginState.json': { plugins: {} },
        'stats.json': { totalCommands: 0, totalErrors: 0, commandCounts: {}, lastUsed: {}, users: [], chats: [] },
        'groups.json': {},
        'guilds.json': {},
        'welcome.json': {},
        'welcomeGroups.json': {},
        'owner-pro.json': { jids: [], lids: [], twice: {} },
        'sub-owner.json': { ids: [] },
        'elite-pro.json': { jids: [], lids: [], twice: {} },
    };
}

/**
 * Ensures every required JSON file exists (with the correct default) under
 * `dataDir`, and that History.txt exists as an empty file. Never
 * overwrites a file that's already there and valid; quarantines+recreates
 * a corrupt one. Idempotent - safe to call on every Supervisor startup for
 * every account, not just once at creation.
 *
 * @param {string} dataDir  accounts/<id>/data/
 * @param {{accountId?: string}} [opts]
 * @returns {{created: string[], repaired: string[], untouched: string[]}}
 */
export function ensureAccountDataFiles(dataDir, { accountId } = {}) {
    fs.mkdirSync(dataDir, { recursive: true });
    const label = (name) => `${accountId ? `account "${accountId}" ` : ''}${name}`;
    const result = { created: [], repaired: [], untouched: [] };

    for (const [name, defaultValue] of Object.entries(jsonDefaults())) {
        const filePath = path.join(dataDir, name);
        if (!fs.existsSync(filePath)) {
            writeJsonAtomic(filePath, defaultValue);
            result.created.push(name);
            continue;
        }
        // File exists - validate it. readJsonSafe quarantines+returns the
        // default if corrupt; we only need to know WHICH happened so we
        // can decide whether to write and how to report it. A quick
        // pre-check keeps this from writing atomically twice for the
        // common (valid file) case.
        let isValid = true;
        try {
            const raw = fs.readFileSync(filePath, 'utf8');
            if (raw.trim() === '') throw new Error('empty file');
            const parsed = JSON.parse(raw);
            if (parsed === null || typeof parsed !== 'object') throw new Error('not an object/array');
        } catch (e) {
            isValid = false;
        }
        if (isValid) {
            result.untouched.push(name);
        } else {
            // readJsonSafe does the actual quarantine (rename + log); we
            // still own writing the fresh default back to `filePath`.
            readJsonSafe(filePath, defaultValue, { label: label(name) });
            writeJsonAtomic(filePath, defaultValue);
            result.repaired.push(name);
        }
    }

    const historyPath = path.join(dataDir, 'History.txt');
    if (!fs.existsSync(historyPath)) {
        fs.writeFileSync(historyPath, '');
        result.created.push('History.txt');
    } else {
        result.untouched.push('History.txt');
    }

    return result;
}
