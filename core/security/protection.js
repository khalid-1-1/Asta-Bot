/**
 * core/security/protection.js
 * -----------------------------------------------------------------------
 * The protection engine for ONE account (one bot process).
 *
 *   inspectGroupMessage()  every group message, before command dispatch:
 *                          contacts, links, repeated text, flooding
 *   checkCommandRate()     command flooding + expensive commands
 *   checkAdminCommand()    sensitive admin commands (see adminGuard.js)
 *   wrapSock()             audited / batched group-management calls
 *   onParticipantsUpdate() records sudden administrative changes
 *
 * Rules the engine follows (the "do no harm" part):
 *   - OFF by default; nothing runs until the owner enables it.
 *   - Detection is cheap and synchronous. The expensive questions (is the
 *     sender an owner / elite / group admin?) are only asked AFTER a message
 *     already looks like a violation, so normal chat costs no extra I/O.
 *   - Exempt: the bot itself, trusted numbers, the developer, rank >= settings.exempt.minLevel
 *     (default elite), and group admins (default on). settings.enforceOn can switch the
 *     protection ON for elite / owner / group admins (the developer and trusted numbers
 *     are never punished). The highest role of the sender decides: elite/owner -> enforceOn
 *     of that rank, plain member who is a group admin -> enforceOn.admins.
 *   - settings.lockChat: on a violation the FIRST action is closing the group chat
 *     (announcement mode), then delete / notice / kick; it is reopened afterwards
 *     (only if the bot closed it and lockChat.reopen is on).
 *   - Heuristic ("suspicious") link verdicts delete the message but never
 *     count as a strike; only explicit, certain violations do.
 *   - Automatic kick is OFF unless punishments.kickAt > 0, needs repeated
 *     strikes inside a time window, a bot that is a group admin and a target
 *     that is not exempt.
 *   - A punitive action is taken at most once per offence: a message id
 *     delivered twice is handled once; a flood is one strike per window; a
 *     kick/notice is claimed for a cooldown.
 *   - Every enforcement decision is written to the audit log.
 *   - Nothing here can throw into the message pipeline (callers also wrap it).
 */

import { createHash } from 'node:crypto';
import { analyzeText } from './linkGuard.js';
import { detectContacts, extractTexts, isSystemMessage, normalizeForRepeat, primaryText } from './messageInspector.js';
import { SlidingWindowLimiter, RepeatTracker, PunishmentLedger } from './rateLimiter.js';
import { createAuditLog } from './auditLog.js';
import { createSecurityStore, resolveSettings } from './securityConfig.js';
import { createAdminGuard, LEVELS } from './adminGuard.js';

const digitsOf = (id) => String(id ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');
const EXEMPT_LEVEL_VALUE = { elite: LEVELS.ELITE, owner: LEVELS.OWNER, developer: LEVELS.DEVELOPER };
const META_TTL_MS = 20_000;
const META_FAIL_TTL_MS = 8_000;

export const REASON_LABELS = Object.freeze({
  links_blocked: 'رابط محظور',
  links_suspicious: 'رابط مشبوه',
  links_invite: 'روابط الدعوات ممنوعة',
  links_any: 'الروابط ممنوعة في هذا الجروب',
  contacts: 'مشاركة جهات الاتصال ممنوعة',
  spam: 'إرسال رسائل بسرعة كبيرة (سبام)',
  repeat: 'تكرار نفس الرسالة',
});

const hashText = (s) => createHash('sha1').update(s).digest('hex').slice(0, 16);

export function createProtection({
  dataDir,
  permissions,
  isGroupActive = () => true,
  store = null,
  audit = null,
  now = Date.now,
  sleep,
  log = console,
} = {}) {
  if (!dataDir && !store) throw new Error('createProtection: dataDir is required');
  const cfgStore = store || createSecurityStore(dataDir);
  const auditLog = audit || createAuditLog(dataDir, { now });

  const limiter = new SlidingWindowLimiter({ now });
  const repeats = new RepeatTracker({ now });
  const ledger = new PunishmentLedger({ now });
  const metaCache = new Map(); // jid -> { meta, at, ttl }
  let sweeper = null;

  const settings = () => cfgStore.read();

  // ------------------------------------------------------------ group metadata

  async function getGroupMeta(sock, jid) {
    const t = now();
    const hit = metaCache.get(jid);
    if (hit && t - hit.at < hit.ttl) return hit.meta;
    try {
      const meta = await sock.groupMetadata(jid);
      metaCache.set(jid, { meta, at: t, ttl: META_TTL_MS });
      if (metaCache.size > 300) metaCache.delete(metaCache.keys().next().value);
      return meta;
    } catch {
      metaCache.set(jid, { meta: null, at: t, ttl: META_FAIL_TTL_MS });
      return null;
    }
  }

  const adminGuard = createAdminGuard({ getSettings: settings, audit: auditLog, getGroupMeta, now, sleep, log });

  function isAdminIn(meta, ids) {
    if (!Array.isArray(meta?.participants)) return false;
    const want = new Set(ids.map(digitsOf).filter(Boolean));
    return meta.participants.some((p) =>
      (p?.admin === 'admin' || p?.admin === 'superadmin') &&
      [p.id, p.lid, p.jid, p.phoneNumber].some((x) => want.has(digitsOf(x))));
  }

  function participantJid(meta, ids, fallback) {
    const want = new Set(ids.map(digitsOf).filter(Boolean));
    const p = meta?.participants?.find((x) => [x.id, x.lid, x.jid, x.phoneNumber].some((y) => want.has(digitsOf(y))));
    return p?.id || fallback;
  }

  // ------------------------------------------------------------------ exemption

  async function exemptionOf({ sock, ids, eff, chatId }) {
    const digits = ids.map(digitsOf).filter(Boolean);
    if (digits.some((d) => eff.exempt.trusted.includes(d))) return 'trusted';

    const min = EXEMPT_LEVEL_VALUE[eff.exempt.minLevel] ?? LEVELS.ELITE;
    let level = LEVELS.USER;
    for (const id of ids) {
      try { const rank = await permissions.getTargetLevel({ sock, id }); level = Math.max(level, rank >= 4 ? LEVELS.DEVELOPER : Math.min(rank, LEVELS.OWNER)); } catch { /* unknown = user */ }
    }
    if (level >= LEVELS.DEVELOPER) return 'rank'; // the developer is never punished
    const enforce = eff.enforceOn || {};
    // the highest role decides: an owner / elite with enforcement ON is punished even if also a group admin
    if ((level === LEVELS.OWNER && enforce.owner) || (level === LEVELS.ELITE && enforce.elite)) return null;
    if (level >= min) return 'rank';

    if (eff.exempt.groupAdmins && !enforce.admins) {
      const meta = await getGroupMeta(sock, chatId);
      if (isAdminIn(meta, ids)) return 'group_admin';
    }
    return null;
  }

  // ---------------------------------------------------------------- chat lock
  // First reaction to a violation: close the chat so nobody can keep flooding while the bot works.
  // Concurrent violations in one group share ONE lock; the last one out reopens it.

  const locks = new Map(); // chatId -> { refs, ready, weLocked, reopen, closing }
  const lockFailUntil = new Map(); // chatId -> ts: do not retry a failed lock (bot not admin...) for a minute

  async function acquireLock(sock, chatId, eff) {
    if (!eff.lockChat?.enabled || typeof sock?.groupSettingUpdate !== 'function') return null;
    for (;;) {
      const cur = locks.get(chatId);
      if (cur?.closing) { await cur.closing; continue; }
      if (cur) { cur.refs += 1; await cur.ready; return cur; }
      break;
    }
    const st = { refs: 1, weLocked: false, reopen: eff.lockChat.reopen !== false, ready: null, closing: null };
    locks.set(chatId, st);
    st.ready = (async () => {
      const cached = metaCache.get(chatId)?.meta;
      if (cached?.announce === true) return; // already closed by someone else: not ours to reopen
      if (cached && !adminGuardIsBotAdmin(cached, sock?.user)) return; // bot is not admin: cannot lock
      if ((lockFailUntil.get(chatId) || 0) > now()) return;
      try {
        await sock.groupSettingUpdate(chatId, 'announcement');
        st.weLocked = true;
        metaCache.delete(chatId);
        auditLog.log({ type: 'chat_lock', group: chatId, action: 'lock', result: 'locked' });
      } catch (e) {
        lockFailUntil.set(chatId, now() + 60_000);
        if (lockFailUntil.size > 300) lockFailUntil.delete(lockFailUntil.keys().next().value);
        auditLog.log({ type: 'chat_lock', group: chatId, action: 'lock', result: `error:${String(e?.message || e).slice(0, 60)}` });
      }
    })();
    await st.ready;
    return st;
  }

  async function releaseLock(sock, chatId, st) {
    if (!st) return;
    st.refs -= 1;
    if (st.refs > 0) return;
    if (st.weLocked && st.reopen) {
      st.closing = (async () => {
        try {
          await sock.groupSettingUpdate(chatId, 'not_announcement');
          auditLog.log({ type: 'chat_lock', group: chatId, action: 'reopen', result: 'reopened' });
        } catch (e) {
          auditLog.log({ type: 'chat_lock', group: chatId, action: 'reopen', result: `error:${String(e?.message || e).slice(0, 60)}` });
        }
        metaCache.delete(chatId);
      })();
      await st.closing;
    }
    if (locks.get(chatId) === st) locks.delete(chatId);
  }

  // ---------------------------------------------------------------- detection

  function detect({ message, key, eff, acceptsLinks }) {
    // 1) contacts
    if (eff.contacts.mode === 'block') {
      const c = detectContacts(message);
      if (c.count > 0) return { type: 'contacts', strike: true, details: { count: c.count, kinds: c.kinds } };
    }

    // 2) links
    if (eff.links.mode !== 'off') {
      const joined = extractTexts(message).join('\n');
      if (joined) {
        const { links } = analyzeText(joined, {
          allowDomains: eff.links.allowDomains,
          blockDomains: eff.links.blockDomains,
          threshold: eff.links.threshold,
        });
        for (const link of links) {
          const detail = { host: link.host, reasons: link.reasons.slice(0, 6), score: link.score };
          if (link.verdict === 'blocked') return { type: 'links_blocked', strike: true, details: detail };
          if (eff.links.blockInvites && link.isInvite && link.verdict !== 'allowed' && !acceptsLinks) {
            return { type: 'links_invite', strike: true, details: detail };
          }
          if (link.verdict === 'suspicious') return { type: 'links_suspicious', strike: false, details: detail };
          if (eff.links.mode === 'all' && link.verdict !== 'allowed' && !acceptsLinks) {
            return { type: 'links_any', strike: true, details: detail };
          }
        }
      }
    }

    // 3) repeated text
    if (eff.repeat.enabled) {
      const norm = normalizeForRepeat(primaryText(message));
      if (norm.length >= eff.repeat.minLength) {
        const n = repeats.record(key, hashText(norm), eff.repeat.windowSeconds * 1000);
        if (n >= eff.repeat.maxRepeats) {
          return { type: 'repeat', strike: true, oncePerWindowMs: eff.repeat.windowSeconds * 1000, details: { repeats: n } };
        }
      }
    }

    // 4) flooding
    if (eff.spam.enabled) {
      const r = limiter.hit(`spam:${key}`, { limit: eff.spam.maxMessages, windowMs: eff.spam.windowSeconds * 1000 });
      if (r.limited) {
        return { type: 'spam', strike: true, oncePerWindowMs: eff.spam.windowSeconds * 1000, details: { count: r.count, windowSeconds: eff.spam.windowSeconds } };
      }
    }
    return null;
  }

  // -------------------------------------------------------------- enforcement

  function buildNotice({ digits, violation, strikes, eff }) {
    const lines = [`🚫 @${digits} تم حذف رسالتك`, `📌 السبب: ${REASON_LABELS[violation.type] || 'مخالفة'}`];
    if (violation.strike && strikes > 0) {
      const { kickAt, warnAt } = eff.punishments;
      if (kickAt > 0) lines.push(`⚠️ المخالفات: ${strikes}/${kickAt} (عند الوصول للحد هيتم الطرد)`);
      else if (strikes >= warnAt) lines.push(`⚠️ تحذير: المخالفات تكررت (${strikes}). استمرارك ممكن يعرضك لإجراء من الإدارة.`);
      else lines.push(`⚠️ المخالفات: ${strikes}`);
    }
    return lines.join('\n');
  }

  async function enforce({ sock, msg, chatId, senderIds, violation, eff }) {
    const senderJid = msg.key.participant || senderIds[0];
    const digits = digitsOf(senderJid);
    const base = { group: chatId, actor: senderJid, action: violation.type };

    // one punitive action per message, even if the same message id is delivered twice
    if (ledger.seen(`${chatId}:${msg.key.id}`)) return { handled: true, duplicate: true };

    const exempt = await exemptionOf({ sock, ids: senderIds, eff, chatId });
    if (exempt) {
      auditLog.log({ ...base, type: 'violation', result: `exempt:${exempt}`, details: violation.details });
      return { handled: false, exempt };
    }

    // FIRST action on any violation: close the chat, then do everything else
    const lock = await acquireLock(sock, chatId, eff);
    try {
      const meta = await getGroupMeta(sock, chatId);
      const botAdmin = meta ? adminGuardIsBotAdmin(meta, sock?.user) : false;

      // strikes: a flood / repeat run is ONE strike per window, not one per message
      const strikeKey = `${chatId}|${digits}`;
      const windowMs = eff.punishments.strikeWindowMinutes * 60_000;
      let strikes = ledger.getStrikes(strikeKey, windowMs);
      let firstOfRun = true;
      if (violation.oncePerWindowMs) firstOfRun = ledger.claim(`run:${violation.type}:${strikeKey}`, violation.oncePerWindowMs);
      if (violation.strike && firstOfRun) strikes = ledger.addStrike(strikeKey, windowMs);

      let deleted = false;
      let result = 'detected';
      if (!botAdmin) {
        result = 'not_deleted:bot_not_admin';
        if (ledger.claim(`noadmin:${chatId}`, 10 * 60_000)) {
          try { log.warn?.(`[SECURITY] ${chatId}: violation "${violation.type}" detected but the bot is not an admin, so it cannot delete messages`); } catch { /* ignore */ }
        }
      } else {
        try {
          await sock.sendMessage(chatId, { delete: { remoteJid: chatId, fromMe: false, id: msg.key.id, participant: msg.key.participant } });
          deleted = true;
          result = 'deleted';
        } catch (e) {
          result = `not_deleted:${String(e?.message || e).slice(0, 60)}`;
        }
      }

      // explain it to the member (once per 15 s per member, so the bot never becomes the spammer)
      if (eff.notify && deleted && firstOfRun && ledger.claim(`notice:${chatId}:${digits}`, 15_000)) {
        try {
          await sock.sendMessage(chatId, { text: buildNotice({ digits, violation, strikes, eff }), mentions: [senderJid] });
        } catch { /* a failed notice must not undo the enforcement */ }
      }

      // optional automatic removal: only after REPEATED strikes, only if enabled, only if safe
      let kicked = false;
      const { kickAt } = eff.punishments;
      if (kickAt > 0 && violation.strike && strikes >= kickAt && botAdmin && ledger.claim(`kick:${chatId}:${digits}`, 10 * 60_000)) {
        const target = participantJid(meta, senderIds, senderJid);
        try {
          // an admin can only be removed after being demoted (best effort)
          if (isAdminIn(meta, senderIds)) { try { await sock.groupParticipantsUpdate(chatId, [target], 'demote'); } catch { /* the remove below reports the failure */ } }
          await sock.groupParticipantsUpdate(chatId, [target], 'remove');
          kicked = true;
          ledger.clearStrikes(strikeKey);
        } catch (e) {
          auditLog.log({ ...base, type: 'auto_kick', target, result: `error:${String(e?.message || e).slice(0, 60)}` });
        }
        if (kicked) auditLog.log({ ...base, type: 'auto_kick', target, result: 'removed', details: { strikes, kickAt } });
      }

      auditLog.log({ ...base, type: 'violation', result, details: { ...violation.details, strikes, counted: Boolean(violation.strike && firstOfRun), kicked } });
      return { handled: deleted, deleted, strikes, kicked, locked: Boolean(lock?.weLocked) };
    } finally {
      await releaseLock(sock, chatId, lock).catch(() => {});
    }
  }

  // keep adminGuard's matching logic in one place
  function adminGuardIsBotAdmin(meta, botUser) {
    const want = new Set([botUser?.id, botUser?.lid, botUser?.jid].map(digitsOf).filter(Boolean));
    return isAdminIn(meta, [...want]);
  }

  // ------------------------------------------------------------------ public API

  /**
   * @returns {Promise<{handled:boolean}>} handled = the message was removed, so it must not be processed further
   */
  async function inspectGroupMessage({ sock, msg, acceptsLinks = false }) {
    const cfg = settings();
    if (!cfg.enabled) return { handled: false };
    const chatId = msg?.key?.remoteJid;
    if (!chatId || !chatId.endsWith('@g.us') || msg.key.fromMe || !msg.message) return { handled: false };
    if (isSystemMessage(msg.message)) return { handled: false };

    const eff = resolveSettings(cfg, chatId);
    if (!eff.enabled) return { handled: false };
    if (eff.scope === 'active-groups' && !isGroupActive(chatId)) return { handled: false };

    const senderIds = [msg.key.participant, msg.key.participantAlt].filter(Boolean);
    if (!senderIds.length) return { handled: false };
    const digits = senderIds.map(digitsOf);
    if (eff.exempt.trusted.some((t) => digits.includes(t))) return { handled: false };

    const key = `${chatId}|${digits[digits.length - 1]}`;
    const violation = detect({ message: msg.message, key, eff, acceptsLinks });
    if (!violation) return { handled: false };
    return enforce({ sock, msg, chatId, senderIds, violation, eff });
  }

  /**
   * Command flooding and expensive commands. `level` is the sender's rank (0-3) as messages.js already computed it.
   * @returns {{limited:boolean, notify?:boolean, reason?:string, retryAfterMs?:number}}
   */
  function checkCommandRate({ msg, chatId, command, level = 0 }) {
    const cfg = settings();
    if (!cfg.enabled || !cfg.commands.enabled) return { limited: false };
    const min = EXEMPT_LEVEL_VALUE[cfg.exempt.minLevel] ?? LEVELS.ELITE;
    if (msg?.key?.fromMe || level >= LEVELS.DEVELOPER) return { limited: false };
    const enforced = (level === LEVELS.OWNER && cfg.enforceOn?.owner) || (level === LEVELS.ELITE && cfg.enforceOn?.elite);
    if (level >= min && !enforced) return { limited: false };

    const ids = [msg?.key?.participant, msg?.key?.participantAlt, msg?.sender?.pn, chatId].filter(Boolean);
    const digits = ids.map(digitsOf).filter(Boolean);
    if (digits.some((d) => cfg.exempt.trusted.includes(d))) return { limited: false };
    const who = digits[0] || 'unknown';

    const general = limiter.hit(`cmd:${who}`, { limit: cfg.commands.maxPerWindow, windowMs: cfg.commands.windowSeconds * 1000 });
    let limited = general.limited;
    let reason = 'rate';
    let retryAfterMs = general.retryAfterMs;
    if (!limited && cfg.commands.heavyNames.includes(String(command || '').toLowerCase())) {
      const heavy = limiter.hit(`heavy:${who}:${command}`, { limit: cfg.commands.heavyMax, windowMs: cfg.commands.heavyWindowSeconds * 1000 });
      if (heavy.limited) { limited = true; reason = 'heavy'; retryAfterMs = heavy.retryAfterMs; }
    }
    if (!limited) return { limited: false };

    const notify = ledger.claim(`cmdnotice:${who}`, 10_000);
    if (notify) auditLog.log({ type: 'command_rate_limited', group: chatId?.endsWith('@g.us') ? chatId : null, actor: ids[0], action: String(command || ''), result: 'limited', details: { reason } });
    return { limited: true, notify, reason, retryAfterMs };
  }

  const checkAdminCommand = (args) => adminGuard.checkCommand(args);
  const wrapSock = (sock, ctx) => adminGuard.wrapSock(sock, ctx);
  const onParticipantsUpdate = (sock, update) => adminGuard.onParticipantsUpdate(sock, update);

  function sweep() {
    limiter.sweep();
    repeats.sweep();
    ledger.sweep();
    const t = now();
    for (const [k, v] of metaCache) if (t - v.at > v.ttl * 4) metaCache.delete(k);
  }

  function startSweeper(everyMs = 60_000) {
    if (sweeper) return;
    sweeper = setInterval(() => { try { sweep(); } catch { /* ignore */ } }, everyMs);
    sweeper.unref?.();
  }
  function stop() { if (sweeper) clearInterval(sweeper); sweeper = null; }

  return {
    store: cfgStore,
    audit: auditLog,
    settings,
    inspectGroupMessage,
    checkCommandRate,
    checkAdminCommand,
    wrapSock,
    onParticipantsUpdate,
    sweep,
    startSweeper,
    stop,
    _internals: { limiter, repeats, ledger, metaCache },
  };
}

export default createProtection;
