/**
 * core/silentRun/silentRun.js
 * -----------------------------------------------------------------------
 * Logic of the "run" command (plugins/إعدادات/Run.js is a thin wrapper):
 *
 *   run <command> [args]     -> a numbered list of every group the bot is in
 *                               (name, members, bot role, invite link when it
 *                               can be fetched), sent to YOU privately
 *   run 3,4  |  run 2-5  |  run الكل
 *                            -> executes <command> INSIDE those groups: the
 *                               command's own output is sent to each group,
 *                               and a short report ("executed in groups ...")
 *                               is sent to the chat where you typed the numbers
 *
 * The command is dispatched directly with a synthetic message that belongs to
 * the target group (it is never posted as a message, so "run ..." leaves no
 * trace in the group). Because that message does not really exist in the group,
 * quotes / reactions / deletes aimed at it are dropped by a thin wrapper
 * (createLiveSock); everything else the command sends goes to the group as usual.
 *
 * Safety: the same permission check the normal pipeline uses (canExecute) is
 * applied to the target command; private-only commands are refused; "run"
 * cannot run itself; the admin guard (core/security) applies to sensitive
 * commands; at most MAX_TARGETS groups per request; sequential execution with
 * a pause and a per-group time limit; every run is written to the audit log.
 */

import { isZarfHandler, runWithoutPrefixResolution } from '../prefix.js';
import { runWithChannelBrand, runWithoutChannelBrand } from '../channelBrand.js';

/** True if the bot's own account is an admin in this group (matches pn / lid / device-suffixed ids). Self-contained on purpose. */
function isBotAdminIn(meta, botUser) {
  const dig = (id) => String(id ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');
  const bot = new Set([botUser?.id, botUser?.lid, botUser?.jid].map(dig).filter(Boolean));
  if (!bot.size || !Array.isArray(meta?.participants)) return false;
  return meta.participants.some((p) => (p?.admin === 'admin' || p?.admin === 'superadmin') && [p.id, p.lid, p.jid, p.phoneNumber].some((x) => bot.has(dig(x))));
}

export const MAX_TARGETS = 25;
export const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 50;
const CHUNK_LIMIT = 3300;

// ------------------------------------------------------------------ parsing

/** Arabic-Indic digits and Arabic comma/dashes to their ASCII forms. */
export function normalizeDigits(input) {
  return String(input ?? '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[،؛;]/g, ',')
    .replace(/[–—−]/g, '-');
}

const ALL_WORDS = new Set(['الكل', 'كلهم', 'all', '*']);
const CANCEL_WORDS = new Set(['الغاء', 'إلغاء', 'الغا', 'cancel', 'stop']);

const MODE_WORDS = {
  silent: new Set(['صمت', 'صامت', 'بصمت', 'silent']),
  group: new Set(['جروب', 'الجروب', 'group']),
  here: new Set(['هنا', 'here']),
};
const MODE_DIGITS = { 1: 'silent', 2: 'group', 3: 'here' };

export function parseMode(word, { digits = false } = {}) {
  const w = normalizeDigits(word).trim().toLowerCase();
  for (const [mode, words] of Object.entries(MODE_WORDS)) if (words.has(w)) return mode;
  if (digits && MODE_DIGITS[w]) return MODE_DIGITS[w];
  return null;
}

export function splitSelectionAndMode(text) {
  const tokens = normalizeDigits(text).trim().split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const mode = parseMode(tokens[tokens.length - 1]);
    if (mode) return { selection: tokens.slice(0, -1).join(' '), mode };
  }
  return { selection: tokens.join(' '), mode: null };
}

export function formatModeChoice({ count, hereLabel }) {
  return [
    `⚙️ *اختار طريقة التنفيذ* (${count} جروب)`,
    '━━━━━━━━━━━━━━',
    '*1.* 🤫 بصمت — يتنفذ من غير ما يتبعت أي ناتج',
    '*2.* 📤 يتنفذ والناتج يتبعت في الجروب المختار',
    `*3.* 📍 يتنفذ والناتج يتبعت هنا (${hereLabel})`,
    '━━━━━━━━━━━━━━',
    '✍️ اكتب `{prefix}run 1` أو `{prefix}run 2` أو `{prefix}run 3`',
    '(أو `{prefix}run صمت` / `{prefix}run جروب` / `{prefix}run هنا`)',
  ].join('\n');
}

export const isCancelWord = (w) => CANCEL_WORDS.has(String(w ?? '').trim().toLowerCase());

/** True when the text looks like a group selection ("3,4", "2-5", "١،٢", "الكل") rather than a command name. */
export function looksLikeSelection(text) {
  const t = normalizeDigits(text).trim().toLowerCase();
  return ALL_WORDS.has(t) || /^[\d,\s-]+$/.test(t) && /\d/.test(t);
}

/**
 * @returns {{ok:true, indexes:number[]}|{ok:false, error:string}}  indexes are 0-based, unique, in the order given
 */
export function parseSelection(input, total) {
  const t = normalizeDigits(input).trim().toLowerCase();
  if (!t) return { ok: false, error: 'اكتب أرقام الجروبات، مثال: 1,3 أو 2-5 أو الكل' };
  if (ALL_WORDS.has(t)) return { ok: true, indexes: Array.from({ length: total }, (_, i) => i) };

  const picked = [];
  const bad = [];
  for (const token of t.split(/[,\s]+/).filter(Boolean)) {
    const range = token.match(/^(\d+)-(\d+)$/);
    const single = token.match(/^(\d+)$/);
    if (range) {
      const a = Number(range[1]); const b = Number(range[2]);
      if (a < 1 || b < a || b > total) { bad.push(token); continue; }
      for (let n = a; n <= b; n++) picked.push(n - 1);
    } else if (single) {
      const n = Number(single[1]);
      if (n < 1 || n > total) bad.push(token); else picked.push(n - 1);
    } else bad.push(token);
  }
  if (bad.length) return { ok: false, error: `أرقام غير صالحة: ${bad.join(' ')} (المتاح من 1 إلى ${total})` };
  const unique = [...new Set(picked)];
  if (!unique.length) return { ok: false, error: 'مفيش أرقام صالحة.' };
  return { ok: true, indexes: unique };
}

// --------------------------------------------------------------- formatting

/**
 * Builds the numbered group list as one or more messages (WhatsApp limits one message's length).
 * @param {Array<{subject:string,size:number,admin:boolean,active?:boolean,link?:string|null}>} groups
 */
export function formatGroupList(groups, { commandLabel } = {}) {
  const head = [
    '📋 *اختر الجروبات*',
    `⚙️ الأمر: \`${commandLabel}\``,
    `👥 عدد الجروبات: ${groups.length}`,
    '━━━━━━━━━━━━━━',
  ].join('\n');
  const foot = [
    '━━━━━━━━━━━━━━',
    '✍️ اكتب أرقام الجروبات:',
    '• `{prefix}run 1,3` — جروبين',
    '• `{prefix}run 2-5` — من 2 لـ 5',
    '• `{prefix}run الكل` — كل الجروبات',
    '• زوّد في الآخر `صمت` أو `جروب` أو `هنا` لو عايز تحدد طريقة التنفيذ على طول، مثال: `{prefix}run 1,3 صمت`',
    '• `{prefix}run الغاء` — إلغاء',
    `📤 ناتج الأمر هيتبعت في الجروبات اللي تختارها (الحد ${MAX_TARGETS} جروب في المرة).`,
  ].join('\n');

  const blocks = groups.map((g, i) => {
    const bits = [`👥 ${g.size ?? '?'} عضو`, g.admin ? '🛡️ البوت مشرف' : '👤 البوت عضو'];
    if (g.active === true) bits.push('🟢 مفعّل'); else if (g.active === false) bits.push('🔴 غير مفعّل');
    const lines = [`*${i + 1}.* ${String(g.subject || 'بدون اسم').slice(0, 80)}`, `     ${bits.join(' · ')}`];
    if (g.link) lines.push(`     🔗 ${g.link}`);
    return lines.join('\n');
  });

  const messages = [];
  let current = head;
  for (const b of blocks) {
    if ((current + '\n\n' + b).length > CHUNK_LIMIT) { messages.push(current); current = b; } else current += `\n\n${b}`;
  }
  messages.push(current);
  if ((messages[messages.length - 1] + '\n\n' + foot).length > CHUNK_LIMIT) messages.push(foot);
  else messages[messages.length - 1] += `\n\n${foot}`;
  return messages;
}

// -------------------------------------------------------------- live socket

const SYNTHETIC_PREFIX = 'ASTA-RUN-';
const isSynthetic = (key) => String(key?.id ?? '').startsWith(SYNTHETIC_PREFIX);

/**
 * A copy of `sock` for running a command inside `groupJid`. The command talks to the group normally
 * (its output is really sent there). The only thing removed is whatever points at the synthetic
 * command message, which does not exist in the group: quotes are stripped, reactions / edits /
 * deletes / read receipts on it are dropped.
 */
export function createLiveSock(sock, { groupJid, mode = 'group', reportJid = null, label = '', groupName = '' }) {
  const live = { ...sock };
  const fakeResult = () => ({ key: { remoteJid: groupJid, fromMe: true, id: `RUN${Math.random().toString(36).slice(2, 10).toUpperCase()}` } });
  let announced = false;

  live.sendMessage = async (jid, content = {}, options) => {
    const target = content?.react?.key || content?.delete || content?.edit;
    if (isSynthetic(target)) return fakeResult();
    if (mode === 'silent') return fakeResult();
    let opts = options;
    if (isSynthetic(opts?.quoted?.key)) { const { quoted, ...rest } = opts; opts = rest; }
    if (mode === 'here' && reportJid && jid === groupJid) {
      if (reportJid !== groupJid && !announced) {
        announced = true;
        await sock.sendMessage(reportJid, { text: `📍 ناتج \`${label}\` من جروب *${String(groupName || 'بدون اسم').slice(0, 80)}*` });
      }
      if (opts?.quoted) { const { quoted, ...rest } = opts; opts = rest; }
      return sock.sendMessage(reportJid, content, opts);
    }
    return sock.sendMessage(jid, content, opts);
  };
  live.sendPresenceUpdate = async (state, jid) => {
    if (mode === 'silent') return undefined;
    if (mode === 'here' && reportJid && jid === groupJid) return sock.sendPresenceUpdate?.(state, reportJid);
    return sock.sendPresenceUpdate?.(state, jid);
  };
  live.readMessages = async (keys) => {
    const real = (keys || []).filter((k) => !isSynthetic(k));
    return real.length ? sock.readMessages?.(real) : undefined;
  };
  return live;
}

// --------------------------------------------------------------------- runner

const digitsOf = (id) => String(id ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');
const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'RUN_TIMEOUT' })), ms);
  Promise.resolve(promise).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});

/**
 * @param {object} deps
 * @param {() => Record<string, any>} deps.getPlugins       command -> handler (handlers/plugins.js)
 * @param {object} deps.permissions                         handlers/permissions.js (canExecute, isElite)
 * @param {() => Promise<object>} [deps.getProtection]      core/security getProtection (admin guard + audit)
 * @param {(jid:string) => boolean} [deps.isGroupActive]
 */
export function createSilentRunner({
  getPlugins,
  permissions,
  getProtection = null,
  isGroupActive = () => undefined,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = console,
  pauseMs = 1000,
  perGroupTimeoutMs = 60_000,
  linkBudgetMs = 20_000,
  linkConcurrency = 3,
  askMode = false,
} = {}) {
  const pending = new Map();      // sender digits -> { command, args, groups, expiresAt }
  const inviteCache = new Map();  // group jid -> { code, at }

  function pruneStore() {
    const t = now();
    for (const [k, v] of pending) if (v.expiresAt <= t) pending.delete(k);
    while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
  }

  async function fetchLinks(sock, groups) {
    const started = now();
    const queue = [...groups].sort((a, b) => Number(b.admin) - Number(a.admin)); // admins first: most likely to succeed
    async function worker() {
      while (queue.length && now() - started < linkBudgetMs) {
        const g = queue.shift();
        const cached = inviteCache.get(g.id);
        if (cached && now() - cached.at < 10 * 60_000) { g.link = `https://chat.whatsapp.com/${cached.code}`; continue; }
        try {
          const code = await withTimeout(sock.groupInviteCode(g.id), 6000);
          if (code && /^[\w-]{8,64}$/.test(String(code))) {
            inviteCache.set(g.id, { code, at: now() });
            if (inviteCache.size > 500) inviteCache.delete(inviteCache.keys().next().value);
            g.link = `https://chat.whatsapp.com/${code}`;
          }
        } catch { /* link not available for this group: simply omitted */ }
      }
    }
    await Promise.all(Array.from({ length: linkConcurrency }, worker));
  }

  /** Resolves "test" / ".test" / "test arg" to a registered, runnable handler. */
  function resolveCommand(text) {
    const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return { ok: false, error: 'اكتب الأمر، مثال: {prefix}run test' };
    const plugins = getPlugins();
    let name = words[0].toLowerCase();
    if (!plugins[name] && /^[^\p{L}\p{N}]/u.test(name)) name = name.replace(/^[^\p{L}\p{N}]+/u, ''); // user typed the prefix
    const handler = plugins[name];
    if (!handler) return { ok: false, error: `❌ مفيش أمر اسمه \`${words[0]}\`.` };
    if (handler === plugins.run || name === 'run') return { ok: false, error: '❌ مينفعش تشغّل run من جوه run.' };
    if (handler.prv === true) return { ok: false, error: '❌ الأمر ده للخاص بس، مينفعش يتنفذ في جروب.' };
    return { ok: true, name, handler, args: words.slice(1) };
  }

  /** Step 1: `run <command>` -> list the groups (to the sender's private chat). */
  async function start({ sock, reportJid, senderKey, commandText }) {
    const resolved = resolveCommand(commandText);
    if (!resolved.ok) { await sock.sendMessage(reportJid, { text: resolved.error }); return { ok: false, reason: 'bad_command' }; }

    let all;
    try { all = await sock.groupFetchAllParticipating(); } catch (e) {
      await sock.sendMessage(reportJid, { text: '❌ معرفتش أجيب قايمة الجروبات دلوقتي، جرّب تاني.' });
      return { ok: false, reason: 'groups_unavailable' };
    }
    const groups = Object.values(all || {})
      .filter((g) => g?.id && String(g.id).endsWith('@g.us'))
      .map((g) => ({
        id: g.id,
        subject: g.subject || 'بدون اسم',
        size: g.size ?? (Array.isArray(g.participants) ? g.participants.length : undefined),
        admin: isBotAdminIn(g, sock.user),
        active: isGroupActive(g.id),
        link: null,
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject, 'ar'));
    if (!groups.length) { await sock.sendMessage(reportJid, { text: '📭 البوت مش في أي جروب.' }); return { ok: false, reason: 'no_groups' }; }

    await fetchLinks(sock, groups);
    pruneStore();
    pending.set(senderKey, { command: resolved.name, args: resolved.args, groups, expiresAt: now() + PENDING_TTL_MS });
    pruneStore();

    const label = [resolved.name, ...resolved.args].join(' ');
    for (const text of formatGroupList(groups, { commandLabel: label })) await sock.sendMessage(reportJid, { text });
    return { ok: true, groups: groups.length };
  }

  function cancel(senderKey) { return pending.delete(senderKey); }
  function hasPending(senderKey) { pruneStore(); return pending.has(senderKey); }
  function awaitingMode(senderKey) { pruneStore(); return pending.get(senderKey)?.stage === 'mode'; }

  /** Step 2: `run 3,4` -> run the pending command inside the chosen groups; the report goes to `reportJid`. */
  async function execute({ sock, msg, reportJid, senderKey, selection, mode, BIDS, account }) {
    pruneStore();
    const job = pending.get(senderKey);
    if (!job) {
      await sock.sendMessage(reportJid, { text: '⌛ مفيش أمر مستني (أو انتهت المهلة). اكتب `{prefix}run <الأمر>` الأول.' });
      return { ok: false, reason: 'no_pending' };
    }
    let indexes;
    if (selection) {
      const parsed = parseSelection(selection, job.groups.length);
      if (!parsed.ok) { await sock.sendMessage(reportJid, { text: `❌ ${parsed.error}` }); return { ok: false, reason: 'bad_selection' }; }
      if (parsed.indexes.length > MAX_TARGETS) {
        await sock.sendMessage(reportJid, { text: `❌ الحد الأقصى ${MAX_TARGETS} جروب في المرة (اخترت ${parsed.indexes.length}).` });
        return { ok: false, reason: 'too_many' };
      }
      indexes = parsed.indexes;
    } else if (job.selected) {
      indexes = job.selected;
    } else {
      await sock.sendMessage(reportJid, { text: '❌ اختار أرقام الجروبات الأول، مثال: `{prefix}run 1,3`' });
      return { ok: false, reason: 'no_selection' };
    }

    if (!mode) {
      if (askMode) {
        job.selected = indexes;
        job.stage = 'mode';
        job.expiresAt = now() + PENDING_TTL_MS;
        await sock.sendMessage(reportJid, { text: formatModeChoice({ count: indexes.length, hereLabel: String(reportJid).endsWith('@g.us') ? 'الجروب اللي كتبت فيه الأمر' : 'الخاص' }) });
        return { ok: true, awaiting: 'mode' };
      }
      mode = 'group';
    }

    const handler = getPlugins()[job.command];
    if (!handler) {
      pending.delete(senderKey);
      await sock.sendMessage(reportJid, { text: `❌ الأمر \`${job.command}\` مبقاش موجود.` });
      return { ok: false, reason: 'command_gone' };
    }
    pending.delete(senderKey);

    const flags = {
      isOwner: Boolean(msg.isOwner),
      isHardcodedOwner: Boolean(msg.isHardcodedOwner),
      isElite: await permissions.isElite({ sock, id: msg.sender?.pn || msg.sender?.lid || msg.key.participant }).catch(() => false),
      isBypass: false,
    };
    const allowed = permissions.canExecute(handler, flags);
    const level = flags.isHardcodedOwner ? 3 : flags.isOwner ? 2 : flags.isElite ? 1 : 0;
    const label = [job.command, ...job.args].join(' ');
    await sock.sendMessage(reportJid, { text: `⏳ جاري تنفيذ \`${label}\` في ${indexes.length} جروب${mode === 'silent' ? ' (بصمت)' : mode === 'here' ? ' (الناتج هنا)' : ''}...` });

    let protection = null;
    try { protection = getProtection ? await getProtection() : null; } catch { protection = null; }

    const results = [];
    for (const [n, idx] of indexes.entries()) {
      const group = job.groups[idx];
      const row = { number: idx + 1, name: group.subject };
      if (n > 0 && pauseMs > 0) await sleep(pauseMs);
      try {
        if (!allowed.allowed) throw Object.assign(new Error('permission'), { userMessage: 'مش مسموح لك بالأمر ده' });

        const groupMsg = {
          key: { remoteJid: group.id, fromMe: false, id: `ASTA-RUN-${Math.random().toString(36).slice(2, 12).toUpperCase()}`, participant: msg.key.participant || msg.sender?.pn },
          message: { conversation: `.${label}` },
          messageTimestamp: Math.floor(now() / 1000),
          pushName: msg.pushName,
          chat: group.id, args: job.args, command: job.command, sender: msg.sender,
          isOwner: flags.isOwner, isHardcodedOwner: flags.isHardcodedOwner, silentRun: true,
        };

        let execSock = sock;
        if (protection) {
          const guard = await protection.checkAdminCommand({ sock, msg: groupMsg, handler, command: job.command, senderLevel: level });
          if (!guard.allowed) throw Object.assign(new Error(guard.reason), { userMessage: String(guard.message || 'الحماية منعت التنفيذ').replace(/^[^\p{L}\p{N}]+/u, '') });
          if (guard.category) execSock = protection.wrapSock(sock, { command: job.command, chatId: group.id, actor: groupMsg.key.participant, category: guard.category });
        }
        const live = createLiveSock(execSock, { groupJid: group.id, mode, reportJid, label, groupName: group.subject });
        await withTimeout((isZarfHandler(handler) ? (fn) => runWithoutChannelBrand(() => runWithoutPrefixResolution(fn)) : (handler.fajr === true ? runWithoutChannelBrand : runWithChannelBrand))(() => handler.execute({ sock: live, msg: groupMsg, args: job.args, BIDS, sender: msg.sender, account })), perGroupTimeoutMs);
        row.ok = true;
      } catch (e) {
        row.ok = false;
        row.reason = e?.userMessage || (e?.code === 'RUN_TIMEOUT' ? 'انتهت المهلة' : 'حصل خطأ أثناء التنفيذ');
        try { log.warn?.(`[RUN] ${job.command} failed in ${group.id}: ${String(e?.message || e).slice(0, 120)}`); } catch { /* ignore */ }
      }
      try {
        protection?.audit?.log({ type: 'silent_run', group: group.id, actor: msg.key.participant || msg.sender?.pn, action: job.command, result: row.ok ? 'ok' : `failed:${row.reason}` });
      } catch { /* auditing must never break the run */ }
      results.push(row);
    }

    const okCount = results.filter((r) => r.ok).length;
    const lines = results.map((r) => `${r.ok ? '✅' : '❌'} *${r.number}.* ${r.name}${r.ok ? '' : ` — ${r.reason}`}`);
    await sock.sendMessage(reportJid, { text: `📤 *تم تنفيذ الأمر في الجروبات* (${okCount}/${results.length})\n⚙️ \`${label}\`\n\n${lines.join('\n')}` });
    return { ok: okCount > 0, results };
  }

  return { start, execute, cancel, hasPending, awaitingMode, resolveCommand, _pending: pending };
}

export { digitsOf };
export default { createSilentRunner, createLiveSock, parseSelection, formatGroupList, looksLikeSelection, isCancelWord, parseMode, splitSelectionAndMode, formatModeChoice };
