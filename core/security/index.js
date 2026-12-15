/**
 * core/security/index.js
 * -----------------------------------------------------------------------
 * Process-wide access to the protection engine of THIS account.
 *
 * Every account runs in its own Worker process whose env was set by
 * AccountContext, so getAccountDataDir() here is that account's data
 * directory - the engine, its settings file, its counters and its audit log
 * can never be shared with, or reached from, another account.
 *
 * The engine is created once, lazily (the first group message / command), and
 * the handlers/permissions.js module is loaded dynamically so this file stays
 * importable in isolation.
 */

import fs from 'fs';
import path from 'path';
import { getAccountDataDir } from '../account/paths.js';
import { createProtection } from './protection.js';
import { getControlEngine } from '../control/controlEngine.js';

let instance = null;

function makeActiveGroupsReader() {
  return (jid) => getControlEngine().evaluate({ chatId: jid, isGroup: true }).active;
}

/** @returns {Promise<ReturnType<typeof createProtection>>} */
export function getProtection() {
  if (!instance) {
    instance = (async () => {
      const { default: permissions } = await import('../../handlers/permissions.js');
      const dataDir = getAccountDataDir(path.join(process.cwd(), 'asta', 'data'));
      const protection = createProtection({ dataDir, permissions, isGroupActive: makeActiveGroupsReader() });
      protection.startSweeper();
      return protection;
    })().catch((err) => { instance = null; throw err; });
  }
  return instance;
}

export default { getProtection };
