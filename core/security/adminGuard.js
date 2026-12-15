/**
 * core/security/adminGuard.js
 * -----------------------------------------------------------------------
 * Protects the commands that change a group's administration (promote,
 * demote, kick, mass kick, "zarf", group name/picture/settings).
 *
 * It does NOT create a second permission system. The sender's rank comes from
 * handlers/permissions.js (USER < ELITE < OWNER < DEVELOPER) and this module
 * only ever ADDS a floor on top of the rank each command already requires
 * (messages.js still runs canExecute() first, unchanged):
 *
 *   1. rank floor per category (never lower than what the command asks);
 *   2. the BOT must actually be a group admin - checked before the command
 *      runs, so the user gets one clear Arabic message instead of a command
 *      that half-executes and fails;
 *   3. a kill switch for mass operations (adminGuard.massOps = false);
 *   4. every group-management call the command makes is audited, and large
 *      participant updates are cut into batches with a delay and a hard
 *      per-call cap;
 *   5. sudden administrative changes made by anyone (promotions/demotions/
 *      removals seen in group-participants.update) are recorded, and a burst
 *      is flagged. Detection only RECORDS - it never kicks or demotes on its
 *      own, because a single signal is not reliable enough for that.
 *
 * Honest limit: this protects the BOT and its permissions and records
 * suspicious behaviour. It cannot stop someone who has taken over the
 * WhatsApp account itself.
 */

import { maskId } from './auditLog.js';

export const LEVELS = Object.freeze({ USER: 0, ELITE: 1, OWNER: 2, DEVELOPER: 3 });

/** category -> Arabic label used in messages */
export const CATEGORY_LABELS = Object.freeze({
  mass: 'العمليات الجماعية',
  'admin-change': 'تعديل الإشراف',
  kick: 'الطرد',
  'group-settings': 'إعدادات الجروب',
});

// plugin id = "<folder>/<file>.js" relative to plugins/ (stable even if a command is renamed from the dashboard)
const REGISTRY = [
  { ids: ['الزرف/zarf.js', 'الزرف/boom.js', 'الزرف/finish.js', 'الزرف/kickall.js'], category: 'mass', minLevel: LEVELS.DEVELOPER },
  { ids: ['جروب/admin.js'], category: 'admin-change', minLevel: LEVELS.OWNER },
  { ids: ['جروب/unadmin.js'], category: 'admin-change', minLevel: LEVELS.ELITE },
  { ids: ['جروب/tayer.js'], category: 'kick', minLevel: LEVELS.ELITE },
  { ids: ['جروب/chat.js', 'جروب/identity.js'], category: 'group-settings', minLevel: LEVELS.ELITE },
];

const META_LEVEL = { mass: LEVELS.DEVELOPER, admin: LEVELS.OWNER, 'admin-change': LEVELS.OWNER, kick: LEVELS.ELITE, settings: LEVELS.ELITE, 'group-settings': LEVELS.ELITE };
const META_CATEGORY = { mass: 'mass', admin: 'admin-change', 'admin-change': 'admin-change', kick: 'kick', settings: 'group-settings', 'group-settings': 'group-settings' };

const digitsOf = (id) => String(id ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');

/** { category, minLevel } when this plugin is a sensitive admin operation, else null. */
export function classifyHandler(handler) {
  if (!handler) return null;
  const meta = typeof handler.sensitive === 'string' ? handler.sensitive : null;
  if (meta && META_CATEGORY[meta]) return { category: META_CATEGORY[meta], minLevel: META_LEVEL[meta] };
  const id = String(handler.pluginId || '').replace(/\\/g, '/');
  for (const entry of REGISTRY) {
    if (entry.ids.includes(id)) return { category: entry.category, minLevel: entry.minLevel };
  }
  return null;
}

/** True if the bot's own account is an admin in this group metadata (matches pn, lid and device-suffixed ids). */
export function isBotAdminIn(meta, botUser) {
  const botDigits = new Set([botUser?.id, botUser?.lid, botUser?.jid].map(digitsOf).filter(Boolean));
  if (!botDigits.size || !Array.isArray(meta?.participants)) return false;
  return meta.participants.some((p) => {
    if (p?.admin !== 'admin' && p?.admin !== 'superadmin') return false;
    return [p.id, p.lid, p.jid, p.phoneNumber].some((x) => botDigits.has(digitsOf(x)));
  });
}

export function createAdminGuard({ getSettings, audit, getGroupMeta, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console } = {}) {
  const bursts = new Map(); // `${group}|${author}` -> [{t, n}]
  const burstAlerted = new Map();

  function settings() { return getSettings().adminGuard; }

  /**
   * Called by messages.js right before a handler runs.
   * @returns {{allowed:boolean, reason?:string, message?:string, category?:string}}
   */
  async function checkCommand({ sock, msg, handler, command, senderLevel }) {
    const cls = classifyHandler(handler);
    const cfg = getSettings();
    if (!cls || !cfg.enabled || !cfg.adminGuard.enabled) return { allowed: true };

    const chatId = msg?.key?.remoteJid || '';
    const actor = msg?.key?.participant || msg?.sender?.pn || msg?.sender?.lid || chatId;
    const base = { type: 'admin_command', group: chatId.endsWith('@g.us') ? chatId : null, actor, action: command };
    const deny = (reason, message) => {
      audit.log({ ...base, result: `denied:${reason}`, details: { category: cls.category, senderLevel } });
      return { allowed: false, reason, message, category: cls.category };
    };

    if ((senderLevel ?? 0) < cls.minLevel) {
      return deny('insufficient_level', '🚫 غير مصرح لك بتنفيذ هذا الأمر.');
    }
    if (!chatId.endsWith('@g.us')) return { allowed: true, category: cls.category }; // group-only commands are rejected by messages.js itself

    if (cls.category === 'mass' && !settings().massOps) {
      return deny('mass_ops_disabled', '🛑 العمليات الجماعية موقوفة من إعدادات الحماية. فعّلها بـ: حماية جماعي تفعيل');
    }

    let meta = null;
    try { meta = await getGroupMeta(sock, chatId); } catch { meta = null; }
    if (!meta) return deny('metadata_unavailable', '⚠️ مقدرتش أتحقق من صلاحيات البوت في الجروب دلوقتي، جرّب تاني.');
    if (!isBotAdminIn(meta, sock?.user)) {
      return deny('bot_not_admin', '🚫 البوت مش مشرف في الجروب. ارفعه مشرف الأول وبعدين جرّب تاني.');
    }

    audit.log({ ...base, result: 'allowed', details: { category: cls.category, senderLevel } });
    return { allowed: true, category: cls.category };
  }

  /**
   * Returns a copy of `sock` whose group-management calls are audited and, for participant
   * updates, capped and batched. Everything else is the original socket's.
   */
  function wrapSock(sock, { command, chatId, actor, category }) {
    const cfg = () => settings();
    const wrapped = { ...sock };
    const record = (action, result, details) =>
      audit.log({ type: 'group_operation', group: chatId, actor, action, result, details: { command, category, ...details } });

    wrapped.groupParticipantsUpdate = async (jid, ids, action) => {
      const list = Array.isArray(ids) ? [...ids] : [];
      const c = cfg();
      if (list.length > c.maxTargets) {
        record(action, 'truncated', { requested: list.length, cap: c.maxTargets });
        list.length = c.maxTargets;
      }
      if (list.length > c.massThreshold && !c.massOps) {
        record(action, 'denied:mass_ops_disabled', { count: list.length });
        throw new Error('mass operations are disabled by protection settings');
      }
      const results = [];
      try {
        for (let i = 0; i < list.length; i += c.batchSize) {
          if (i > 0 && c.batchDelayMs > 0) await sleep(c.batchDelayMs);
          const part = await sock.groupParticipantsUpdate(jid, list.slice(i, i + c.batchSize), action);
          if (Array.isArray(part)) results.push(...part);
        }
        record(action, 'ok', { count: list.length, batches: Math.ceil(list.length / c.batchSize) });
        return results;
      } catch (e) {
        record(action, 'error', { count: list.length, error: String(e?.message || e).slice(0, 120) });
        throw e;
      }
    };

    for (const name of ['groupSettingUpdate', 'groupUpdateSubject', 'groupUpdateDescription', 'updateProfilePicture', 'groupRevokeInvite', 'groupLeave']) {
      if (typeof sock[name] !== 'function') continue;
      wrapped[name] = async (...args) => {
        try {
          const out = await sock[name](...args);
          record(name, 'ok', {});
          return out;
        } catch (e) {
          record(name, 'error', { error: String(e?.message || e).slice(0, 120) });
          throw e;
        }
      };
    }
    return wrapped;
  }

  /** Records administrative changes seen in group-participants.update and flags sudden bursts. */
  function onParticipantsUpdate(sock, update) {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.adminGuard.enabled) return null;
    const { id: group, participants, action, author } = update || {};
    if (!['promote', 'demote', 'remove'].includes(action)) return null;

    const targets = (Array.isArray(participants) ? participants : []).map((p) => (typeof p === 'string' ? p : p?.id)).filter(Boolean);
    const botDigits = [sock?.user?.id, sock?.user?.lid].map(digitsOf).filter(Boolean);
    const byBot = Boolean(author) && botDigits.includes(digitsOf(author));

    audit.log({
      type: 'admin_change',
      group,
      actor: author || null,
      target: targets,
      action,
      result: byBot ? 'by_bot' : 'observed',
      details: { count: targets.length },
    });

    if (byBot) return { flagged: false };

    // burst detection: many removals/demotions inside a minute from the same author
    if (action === 'promote') return { flagged: false };
    const t = now();
    const key = `${group}|${author || 'unknown'}`;
    const list = (bursts.get(key) || []).filter((x) => t - x.t < 60_000);
    list.push({ t, n: targets.length });
    bursts.set(key, list);
    if (bursts.size > 500) bursts.delete(bursts.keys().next().value);
    const total = list.reduce((s, x) => s + x.n, 0);
    if (total >= cfg.adminGuard.burstThreshold) {
      const last = burstAlerted.get(key) || 0;
      if (t - last > 5 * 60_000) {
        burstAlerted.set(key, t);
        if (burstAlerted.size > 500) burstAlerted.delete(burstAlerted.keys().next().value);
        audit.log({ type: 'suspicious_admin_burst', group, actor: author || null, action, result: 'flagged', details: { total, windowSeconds: 60 } });
        try { log.warn?.(`[SECURITY] ${total} removals/demotions in 60s in ${group} by ${maskId(author) || 'unknown'}`); } catch { /* ignore */ }
        return { flagged: true, total };
      }
    }
    return { flagged: false };
  }

  return { checkCommand, wrapSock, onParticipantsUpdate, classifyHandler };
}

export default { createAdminGuard, classifyHandler, isBotAdminIn, LEVELS, CATEGORY_LABELS };
