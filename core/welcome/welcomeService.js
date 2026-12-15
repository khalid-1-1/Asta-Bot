/**
 * core/welcome/welcomeService.js
 * -----------------------------------------------------------------------
 * Handles `group-participants.update` for the welcome and reception
 * features. It replaces the inline handler that used to live in main.js and
 * keeps its behavior (same texts, same order - reception card first, then
 * welcome - and the same 1.5 s pause before each member) while fixing the
 * gaps:
 *
 *   - welcome and reception are decided independently (one can be on while
 *     the other is off);
 *   - the same join delivered twice, or two overlapping events for the same
 *     member, produce ONE message per member (per-member dedupe window);
 *   - several members added in one event are all greeted, each with its own
 *     mention; a hard cap per event stops a mass-add from turning the bot
 *     into a spammer;
 *   - a failed send (or a failed group-metadata lookup) for one member never
 *     stops the others, and a failed welcome never blocks the reception;
 *   - the account's data dir is fixed when the service is created (from the
 *     running process), never taken from the event or from chat text.
 *
 * Variables: {user} {name} {group} {count}. Group name and member count come
 * from sock.groupMetadata() and are only fetched when the text uses them.
 * Baileys' join event carries ids only, so {name} falls back to the mention
 * unless the participant object happens to include a display name.
 */

import { createWelcomeStore, renderTemplate, usesVariable } from './welcomeStore.js';

const digitsOf = (jid) => String(jid ?? '').split('@')[0].split(':')[0];

function cleanName(value) {
  const s = String(value ?? '').replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069{}]/g, '').trim();
  return s ? s.slice(0, 40) : '';
}

export function createWelcomeService({
  dataDir,
  store = null,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = console,
  delayMs = 1500,
  maxPerEvent = 25,
  dedupeMs = 20_000,
} = {}) {
  const welcomeStore = store || createWelcomeStore(dataDir);
  const recent = new Map(); // `${group}|${jid}` -> expiresAt

  function claimMember(group, jid) {
    const t = now();
    for (const [k, exp] of recent) if (exp <= t) recent.delete(k);
    const key = `${group}|${digitsOf(jid)}`;
    if (recent.has(key)) return false;
    recent.set(key, t + dedupeMs);
    if (recent.size > 2000) recent.delete(recent.keys().next().value);
    return true;
  }

  async function safeSend(sock, jid, content) {
    try {
      await sock.sendMessage(jid, content);
      return true;
    } catch (err) {
      if (err?.data === 429) {
        try { await sleep(2000); await sock.sendMessage(jid, content); return true; } catch (err2) { err = err2; }
      }
      try { log.warn?.(`[WELCOME] send failed in ${jid}: ${String(err?.message || err).slice(0, 120)}`); } catch { /* ignore */ }
      return false;
    }
  }

  /**
   * @returns {Promise<{skipped?:string, sent:{welcome:number, reception:number}, failed:number}>}
   */
  async function handleParticipantsUpdate(sock, update) {
    const result = { sent: { welcome: 0, reception: 0 }, failed: 0 };
    const { id: group, participants, action } = update || {};
    if (action !== 'add' || !group || !String(group).endsWith('@g.us')) return { ...result, skipped: 'not_a_join' };

    const welcomeOn = welcomeStore.isEnabled('welcome', group);
    const receptionOn = welcomeStore.isEnabled('reception', group);
    if (!welcomeOn && !receptionOn) return { ...result, skipped: 'disabled' };

    const members = [];
    for (const p of Array.isArray(participants) ? participants : []) {
      const jid = typeof p === 'string' ? p : p?.id;
      if (!jid || members.some((m) => digitsOf(m.jid) === digitsOf(jid))) continue;
      members.push({ jid, displayName: typeof p === 'object' ? cleanName(p.name || p.notify || p.pushName) : '' });
    }
    const fresh = members.filter((m) => claimMember(group, m.jid));
    if (!fresh.length) return { ...result, skipped: 'duplicate' };
    if (fresh.length > maxPerEvent) {
      try { log.warn?.(`[WELCOME] ${fresh.length} members joined ${group} at once; greeting only the first ${maxPerEvent}`); } catch { /* ignore */ }
      fresh.length = maxPerEvent;
    }

    const texts = {};
    if (welcomeOn) texts.welcome = welcomeStore.resolve('welcome', group).text;
    if (receptionOn) texts.reception = welcomeStore.resolve('reception', group).text;

    // group name / member count: one lookup per event, only if some text needs it
    let meta = null;
    let metaTried = false;
    const needsMeta = Object.values(texts).some((t) => usesVariable(t, 'group') || usesVariable(t, 'count'));
    async function getMeta() {
      if (metaTried) return meta;
      metaTried = true;
      try { meta = await sock.groupMetadata(group); } catch { meta = null; }
      return meta;
    }
    if (needsMeta) await getMeta();
    const groupName = cleanName(meta?.subject) || 'الجروب';
    const count = Array.isArray(meta?.participants) ? String(meta.participants.length) : '—';

    for (const member of fresh) {
      await sleep(delayMs);
      const mention = `@${digitsOf(member.jid)}`;
      const values = { user: mention, name: member.displayName || mention, group: groupName, count };
      for (const kind of ['reception', 'welcome']) {
        if (!texts[kind]) continue;
        const ok = await safeSend(sock, group, { text: renderTemplate(texts[kind], values), mentions: [member.jid] });
        if (ok) result.sent[kind] += 1; else result.failed += 1;
      }
    }
    return result;
  }

  return { handleParticipantsUpdate, store: welcomeStore };
}

export default createWelcomeService;
