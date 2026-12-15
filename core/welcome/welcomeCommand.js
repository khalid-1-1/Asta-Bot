/**
 * core/welcome/welcomeCommand.js
 * -----------------------------------------------------------------------
 * Logic of ".ترحيب ..." (kind = welcome) and ".استقبال ..." (kind = reception).
 * One implementation, two independent features: the kind only selects which
 * flag file / which text is touched.
 *
 *   .ترحيب                    legacy behaviour: toggle for this group
 *   .ترحيب تفعيل | ايقاف      switch on / off for this group
 *   .ترحيب تعديل <نص>         custom text for THIS group (multi-line is kept)
 *   .ترحيب تعديل عام <نص>     account default text (owner and above)
 *   .ترحيب افتراضي [عام]      restore the default text (this group / account default)
 *   .ترحيب عرض                current state + the text in use
 *   .ترحيب تجربة              preview rendered for the sender
 *   .ترحيب مساعدة             usage
 *
 * Ranks: USER 0 < ELITE 1 < OWNER 2 < DEVELOPER 3. Everything above needs
 * ELITE (the plugin's own level) except the account-wide "عام" edits (OWNER).
 * The store comes from the running process's account, never from arguments.
 */

import { norm } from '../security/securityCommand.js';
import { VARIABLES, renderTemplate, validateTemplate } from './welcomeStore.js';

const NAMES = {
  welcome: { title: 'الترحيب', cmd: 'ترحيب' },
  reception: { title: 'الاستقبال', cmd: 'استقبال' },
};

const SUB = {
  on: ['تفعيل', 'تشغيل'].map(norm),
  off: ['ايقاف', 'تعطيل', 'اطفاء'].map(norm),
  edit: ['تعديل', 'تغيير'].map(norm),
  reset: ['افتراضي', 'استعادة', 'اعادة'].map(norm),
  show: ['عرض', 'اعدادات'].map(norm),
  test: ['تجربة', 'معاينة'].map(norm),
  help: ['مساعدة', 'help'].map(norm),
  global: ['عام', 'للكل'].map(norm),
};
const is = (word, group) => SUB[group].includes(norm(word));

export function helpText(kind) {
  const { title, cmd } = NAMES[kind];
  const vars = Object.entries(VARIABLES).map(([k, v]) => `• {${k}} — ${v}`).join('\n');
  return [
    `📖 *${title}*`,
    '',
    `• \`${cmd} تفعيل\` / \`${cmd} ايقاف\` — تشغيل/إيقاف ${title} في الجروب ده`,
    `• \`${cmd} تعديل <النص>\` — رسالة ${title} للجروب ده`,
    `• \`${cmd} تعديل عام <النص>\` — الرسالة الافتراضية لكل جروبات البوت (للأونر)`,
    `• \`${cmd} افتراضي\` — استعادة الرسالة الافتراضية للجروب ده`,
    `• \`${cmd} افتراضي عام\` — استعادة رسالة البوت الأصلية (للأونر)`,
    `• \`${cmd} عرض\` — الحالة والنص الحالي`,
    `• \`${cmd} تجربة\` — معاينة الرسالة`,
    '',
    '*المتغيرات:*',
    vars,
    '',
    `الترحيب والاستقبال منفصلين: تشغيل واحد ما بيشغّل التاني.`,
  ].join('\n');
}

/**
 * The text that follows the first `consumed.length` words after the command, exactly as typed
 * (line breaks and spacing preserved - args[] cannot give that).
 */
export function tailAfterWords(raw, command, consumed) {
  const text = String(raw ?? '');
  const lower = text.toLowerCase();
  let at = lower.indexOf(String(command).toLowerCase());
  if (at < 0) return '';
  at += String(command).length;
  for (const word of consumed) {
    while (at < text.length && /\s/.test(text[at])) at += 1;
    if (lower.slice(at, at + word.length) !== String(word).toLowerCase()) return '';
    at += word.length;
  }
  return text.slice(at).replace(/^\s+/, '');
}

const bad = (text) => ({ ok: false, text });
const good = (text, extra = {}) => ({ ok: true, text, ...extra });
const SOURCE_AR = { group: 'مخصصة للجروب ده', account: 'الافتراضية للبوت', builtin: 'الأصلية' };

/**
 * @param {object} p
 * @param {'welcome'|'reception'} p.kind
 * @param {string[]} p.args
 * @param {string} p.rawText    full text of the message (for multi-line templates)
 * @param {string} p.command    the command word as typed (lower-case)
 * @param {number} p.level
 * @param {string|null} p.groupJid
 * @param {object} p.store      createWelcomeStore() of this account
 * @param {{senderJid?:string, groupName?:string, memberCount?:number}} [p.context]
 */
export function runWelcomeCommand({ kind, args = [], rawText = '', command, level = 0, groupJid, store, context = {} }) {
  const { title } = NAMES[kind] || {};
  if (!title) return bad('❌ نوع غير معروف.');
  if (level < 1) return bad('🚫 غير مصرح لك بتنفيذ هذا الأمر.');

  const sub = args[0];
  const wantsGlobal = (w) => w !== undefined && is(w, 'global');
  const needGroup = () => (groupJid ? null : bad('❗ الأمر ده بيشتغل جوه جروب.'));

  if (sub === undefined) {
    const g = needGroup(); if (g) return g;
    const state = store.setEnabled(kind, groupJid);
    return good(state ? `✅ تم تفعيل ${title} في هذا الجروب` : `❌ تم إيقاف ${title} في هذا الجروب`);
  }
  if (is(sub, 'help')) return good(helpText(kind));

  if (is(sub, 'on') || is(sub, 'off')) {
    const g = needGroup(); if (g) return g;
    const on = is(sub, 'on');
    store.setEnabled(kind, groupJid, on);
    return good(on ? `✅ تم تفعيل ${title} في هذا الجروب` : `❌ تم إيقاف ${title} في هذا الجروب`);
  }

  if (is(sub, 'show')) {
    const g = needGroup(); if (g) return g;
    const { text, source } = store.resolve(kind, groupJid);
    const shown = text.length > 500 ? `${text.slice(0, 500)}…` : text;
    return good(`⚙️ *${title}*\nالحالة في الجروب ده: ${store.isEnabled(kind, groupJid) ? '✅ شغّال' : '❌ متوقف'}\nالرسالة: ${SOURCE_AR[source]}\n\n${shown}\n\n(اكتب \`${NAMES[kind].cmd} مساعدة\` للمتغيرات)`);
  }

  if (is(sub, 'test')) {
    const g = needGroup(); if (g) return g;
    const mention = `@${String(context.senderJid || '').split('@')[0].split(':')[0]}`;
    const { text } = store.resolve(kind, groupJid);
    const rendered = renderTemplate(text, { user: mention, name: mention, group: context.groupName || 'الجروب', count: context.memberCount ?? '—' });
    return good(rendered, { mentions: context.senderJid ? [context.senderJid] : [] });
  }

  if (is(sub, 'edit')) {
    const global = wantsGlobal(args[1]);
    if (global && level < 2) return bad('🚫 تعديل الرسالة الافتراضية للبوت كله للأونر فأعلى بس.');
    if (!global) { const g = needGroup(); if (g) return g; }
    const raw = tailAfterWords(rawText, command, global ? [args[0], args[1]] : [args[0]]);
    if (!raw) return bad(`❗ اكتب النص بعد الأمر، مثال:\n\`${NAMES[kind].cmd} تعديل أهلاً {user} في {group} 🌹\``);
    const v = validateTemplate(raw);
    if (!v.ok) return bad(`❌ ${v.error}`);
    store.setText(kind, global ? null : groupJid, v.text);
    return good(`✅ تم تعديل رسالة ${title} ${global ? 'الافتراضية للبوت' : 'للجروب ده'}.`);
  }

  if (is(sub, 'reset')) {
    const global = wantsGlobal(args[1]);
    if (global && level < 2) return bad('🚫 استعادة الرسالة الأصلية للبوت كله للأونر فأعلى بس.');
    if (!global) { const g = needGroup(); if (g) return g; }
    store.resetText(kind, global ? null : groupJid);
    return good(`♻️ تمت استعادة رسالة ${title} ${global ? 'الأصلية للبوت' : 'الافتراضية للجروب ده'}.`);
  }

  return bad(`❓ أمر فرعي غير معروف. اكتب \`${NAMES[kind].cmd} مساعدة\`.`);
}

export default { runWelcomeCommand, helpText, tailAfterWords };
