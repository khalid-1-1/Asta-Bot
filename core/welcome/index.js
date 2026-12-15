/**
 * core/welcome/index.js
 * Process-wide welcome service of THIS account. The data dir comes from the
 * environment AccountContext published for this Worker (core/account/paths.js),
 * so the plugins and the join-event listener always share one account's files
 * and can never reach another account's.
 */
import path from 'path';
import { getAccountDataDir } from '../account/paths.js';
import { createWelcomeService } from './welcomeService.js';
import { runWelcomeCommand } from './welcomeCommand.js';

let service = null;

export function getWelcomeService(dataDir) {
  if (!service) service = createWelcomeService({ dataDir: dataDir || getAccountDataDir(path.join(process.cwd(), 'asta', 'data')) });
  return service;
}

/** Shared body of the two plugins. `permissions` is handlers/permissions.js. */
export async function executeWelcomePlugin({ kind, sock, msg, args, permissions }) {
  const chatId = msg.key.remoteJid;
  const isGroup = chatId.endsWith('@g.us');
  const rawLevel = await permissions.getSenderLevel({ sock, msg });
  const level = typeof permissions.toLegacyLevel === 'function' ? permissions.toLegacyLevel(rawLevel) : rawLevel;
  const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';

  const context = { senderJid: msg.key.participant || msg.sender?.pn };
  if (isGroup && String(args?.[0] ?? '').length) {
    try {
      const meta = await sock.groupMetadata(chatId);
      context.groupName = meta?.subject;
      context.memberCount = meta?.participants?.length;
    } catch { /* optional context */ }
  }

  const res = runWelcomeCommand({
    kind, args, rawText: text, command: msg.command, level,
    groupJid: isGroup ? chatId : null, store: getWelcomeService().store, context,
  });
  const content = { text: res.text };
  if (res.mentions?.length) content.mentions = res.mentions;
  return sock.sendMessage(chatId, content, res.mentions ? undefined : { quoted: msg });
}

export default { getWelcomeService, executeWelcomePlugin };
