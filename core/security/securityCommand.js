/**
 * core/security/securityCommand.js - logic of the Arabic command ".حماية ..."
 * -----------------------------------------------------------------------
 * Pure function: takes the parsed arguments, the sender's rank and the
 * account's own stores, returns the Arabic reply text. It never reads the
 * account from the arguments - the stores it receives were built from the
 * running process's account data dir, so a command can only ever change
 * the settings of the bot it was sent to.
 *
 * Ranks (same numbers as handlers/permissions.js):
 *   USER 0 < ELITE 1 < OWNER 2 < DEVELOPER 3
 * Viewing (عرض / سجل / مساعدة) needs ELITE (the plugin's own level);
 * every change needs OWNER.
 */

import { MAX_LIST, MAX_TRUSTED, resolveSettings, sanitizeTrusted } from './securityConfig.js';
import { normalizeDomain } from './linkGuard.js';
import { maskId } from './auditLog.js';

const LEVEL = { ELITE: 1, OWNER: 2 };

/** Arabic text normalizer for sub-command matching: hamza forms, ta marbuta, diacritics, case. */
export function norm(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .toLowerCase()
    .trim();
}

const ON = new Set(['تفعيل', 'تشغيل', 'فعل', 'شغل', 'on']);
const OFF = new Set(['ايقاف', 'تعطيل', 'وقف', 'اغلاق', 'off', 'ايقاف']);
const normSet = (set) => new Set([...set].map(norm));
const ON_N = normSet(ON);
const OFF_N = normSet(OFF);

const HELP = [
  '🛡️ *نظام الحماية*',
  '',
  '*عرض وإدارة عامة:*',
  '• `{prefix}حماية عرض` — الإعدادات الحالية',
  '• `{prefix}حماية تفعيل` / `{prefix}حماية ايقاف` — تشغيل/إيقاف الحماية كلها',
  '• `{prefix}حماية سجل [عدد]` — آخر الأحداث الأمنية',
  '',
  '*الروابط:*',
  '• `{prefix}حماية روابط <ايقاف|مشبوهه|الكل>`',
  '• `{prefix}حماية دعوات <منع|سماح>` — روابط دعوات الواتساب',
  '• `{prefix}حماية سماح <نطاق>` / `{prefix}حماية حظر <نطاق>` / `{prefix}حماية ازالة <نطاق>`',
  '',
  '*باقي الحمايات:*',
  '• `{prefix}حماية جهات <منع|سماح>` — جهات الاتصال',
  '• `{prefix}حماية سبام <تفعيل|ايقاف>` و `{prefix}حماية سبام حد <رسائل> <ثواني>`',
  '• `{prefix}حماية تكرار <تفعيل|ايقاف>` و `{prefix}حماية تكرار حد <مرات> <ثواني>`',
  '• `{prefix}حماية اوامر <تفعيل|ايقاف>` — منع إغراق البوت بالأوامر',
  '• `{prefix}حماية ادارية <تفعيل|ايقاف>` — حماية أوامر الإشراف/الزرف',
  '• `{prefix}حماية جماعي <تفعيل|ايقاف>` — السماح بالعمليات الجماعية',
  '• `{prefix}حماية طرد <عدد المخالفات>` — طرد تلقائي بعد تكرار المخالفة (0 = بدون طرد)',
  '• `{prefix}حماية اشعار <تفعيل|ايقاف>` — رسالة سبب الحذف',
  '• `{prefix}حماية نطاق <النشطه|الكل>` — الجروبات اللي تتطبق عليها',
  '• `{prefix}حماية موثوق <رقم>` / `{prefix}حماية الغاء_موثوق <رقم>` — استثناء رقم',
  '',
  '*قفل الشات وتطبيق الحماية على الرتب:*',
  '• `{prefix}حماية قفل <تفعيل|ايقاف>` — أول ما تحصل مخالفة البوت يقفل الشات، وبعدين يحذف/ينبه/يطرد',
  '• `{prefix}حماية اعادة_فتح <تفعيل|ايقاف>` — يفتح الشات تاني بعد ما يخلص (تفعيل = يفتح)',
  '• `{prefix}حماية نخبة <تفعيل|ايقاف>` — تفعيل الحماية على النخبة',
  '• `{prefix}حماية اونر <تفعيل|ايقاف>` — تفعيل الحماية على الأونر',
  '• `{prefix}حماية ادمن <تفعيل|ايقاف>` — تفعيل الحماية على أدمن الجروب',
  '(المطور والأرقام الموثوقة مستثنيين دايمًا)',
  '',
  '*لجروب واحد فقط:* ابدأ بـ `هنا`',
  '• `{prefix}حماية هنا روابط الكل` · `{prefix}حماية هنا ايقاف` · `{prefix}حماية هنا افتراضي`',
  '',
  'التعديل للأونر فأعلى. الحماية متوقفة افتراضيًا لحد ما تفعّلها.',
].join('\n');

const yn = (v) => (v ? '✅' : '❌');
const MODE_AR = { off: 'متوقفة', suspicious: 'المشبوهة فقط', all: 'كل الروابط' };

function summary(cfg, eff, scopeLabel) {
  const lines = [
    `🛡️ *الحماية ${scopeLabel}*`,
    `الحالة العامة: ${yn(eff.enabled)}`,
    `النطاق: ${cfg.scope === 'all-groups' ? 'كل الجروبات' : 'الجروبات النشطة فقط'}`,
    `الروابط: ${MODE_AR[eff.links.mode]} | دعوات واتساب: ${eff.links.blockInvites ? 'ممنوعة' : 'مسموحة'}`,
    `جهات الاتصال: ${eff.contacts.mode === 'block' ? 'ممنوعة' : 'مسموحة'}`,
    `سبام: ${yn(eff.spam.enabled)} (${eff.spam.maxMessages} رسالة/${eff.spam.windowSeconds}ث)`,
    `تكرار: ${yn(eff.repeat.enabled)} (${eff.repeat.maxRepeats} مرات/${eff.repeat.windowSeconds}ث)`,
    `حد الأوامر: ${yn(cfg.commands.enabled)} (${cfg.commands.maxPerWindow}/${cfg.commands.windowSeconds}ث)`,
    `حماية الأوامر الإدارية: ${yn(cfg.adminGuard.enabled)} | عمليات جماعية: ${yn(cfg.adminGuard.massOps)}`,
    `إشعار سبب الحذف: ${yn(cfg.notify)}`,
    `طرد تلقائي: ${cfg.punishments.kickAt > 0 ? `بعد ${cfg.punishments.kickAt} مخالفات` : 'متوقف'}`,
    `قفل الشات عند المخالفة: ${yn(cfg.lockChat.enabled)} | يفتح بعدها: ${yn(cfg.lockChat.reopen)}`,
    `الحماية على: النخبة ${yn(cfg.enforceOn.elite)} | الأونر ${yn(cfg.enforceOn.owner)} | أدمن الجروب ${yn(cfg.enforceOn.admins)}`,
    `نطاقات مسموحة: ${eff.links.allowDomains.length} | محظورة: ${eff.links.blockDomains.length} | أرقام موثوقة: ${cfg.exempt.trusted.length}`,
  ];
  return lines.join('\n');
}

function parseOnOff(word) {
  const w = norm(word);
  if (ON_N.has(w)) return true;
  if (OFF_N.has(w)) return false;
  return null;
}

const bad = (text) => ({ ok: false, text });
const good = (text) => ({ ok: true, text });
const denied = () => bad('🚫 تعديل إعدادات الحماية للأونر فأعلى بس.');

function positiveInt(v, min, max) {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/**
 * @param {object} p
 * @param {string[]} p.args          words after the command name
 * @param {number}   p.level         sender rank 0..3
 * @param {string|null} p.groupJid   the chat when it is a group
 * @param {{read:Function, updateSync:Function}} p.store
 * @param {{readRecent:Function}} p.audit
 * @returns {{ok:boolean, text:string}}
 */
export function runSecurityCommand({ args = [], level = 0, groupJid = null, store, audit }) {
  if (level < LEVEL.ELITE) return bad('🚫 غير مصرح لك بتنفيذ هذا الأمر.');

  let words = args.map((a) => String(a ?? ''));
  const sub = norm(words[0] || 'عرض');
  const isHere = sub === norm('هنا');
  if (isHere) {
    if (!groupJid) return bad('❗ "هنا" بتشتغل جوه جروب بس.');
    words = words.slice(1);
  }
  const cmd = norm(words[0] || 'عرض');
  const rest = words.slice(1);

  const cfg = store.read();

  // ---------------------------------------------------------------- read-only
  if (cmd === norm('مساعده') || cmd === 'help') return good(HELP);
  if (cmd === norm('عرض') || cmd === norm('الاعدادات')) {
    const eff = resolveSettings(cfg, isHere ? groupJid : null);
    return good(summary(cfg, eff, isHere ? '(الجروب ده)' : ''));
  }
  if (cmd === norm('سجل')) {
    const n = positiveInt(rest[0], 1, 30) || 8;
    const entries = audit.readRecent(n);
    if (!entries.length) return good('📭 مفيش أحداث أمنية مسجلة لسه.');
    const lines = entries.map((e) => {
      const time = String(e.ts || '').slice(5, 16).replace('T', ' ');
      const who = e.actor ? ` · ${maskId(e.actor)}` : '';
      return `• ${time} · ${e.type}${e.action ? `/${e.action}` : ''}${who} · ${e.result || ''}`;
    });
    return good(`🧾 *آخر ${entries.length} أحداث أمنية:*\n${lines.join('\n')}`);
  }

  // ------------------------------------------------------------------ changes
  if (level < LEVEL.OWNER) return denied();

  const apply = (mutator, okText) => {
    try {
      store.updateSync(mutator);
      return good(okText);
    } catch (e) {
      return bad('❌ معرفتش أحفظ الإعدادات. جرّب تاني.');
    }
  };

  // helper to edit either the account defaults or this group's override
  const editScope = (mutator) => (draft) => {
    if (isHere) {
      draft.groups[groupJid] = draft.groups[groupJid] || {};
      mutator(draft.groups[groupJid], true);
    } else {
      mutator(draft, false);
    }
  };

  const where = isHere ? 'للجروب ده' : 'للبوت كله';

  if (isHere && (cmd === norm('افتراضي'))) {
    return apply((d) => { delete d.groups[groupJid]; }, '♻️ رجّعت إعدادات الجروب ده للإعدادات العامة.');
  }

  if (ON_N.has(cmd) || OFF_N.has(cmd)) {
    const on = ON_N.has(cmd);
    return apply(editScope((t) => { t.enabled = on; }), `${on ? '✅ تم تفعيل' : '❌ تم إيقاف'} الحماية ${where}.`);
  }

  if (cmd === norm('روابط')) {
    const m = norm(rest[0] || '');
    const map = { [norm('ايقاف')]: 'off', [norm('مشبوهه')]: 'suspicious', [norm('المشبوهه')]: 'suspicious', [norm('الكل')]: 'all' };
    const mode = map[m];
    if (!mode) return bad('❗ الاستخدام: `{prefix}حماية روابط <ايقاف|مشبوهه|الكل>`');
    return apply(editScope((t, group) => { (t.links = t.links || {}).mode = mode; }), `🔗 حماية الروابط ${where}: ${MODE_AR[mode]}.`);
  }

  if (cmd === norm('دعوات')) {
    const m = norm(rest[0] || '');
    if (m !== norm('منع') && m !== norm('سماح')) return bad('❗ الاستخدام: `{prefix}حماية دعوات <منع|سماح>`');
    const block = m === norm('منع');
    return apply(editScope((t) => { (t.links = t.links || {}).blockInvites = block; }), `📨 روابط دعوات الواتساب ${where}: ${block ? 'ممنوعة' : 'مسموحة'}.`);
  }

  if (cmd === norm('جهات') || cmd === norm('جهه')) {
    const m = norm(rest[0] || '');
    if (m !== norm('منع') && m !== norm('سماح')) return bad('❗ الاستخدام: `{prefix}حماية جهات <منع|سماح>`');
    const block = m === norm('منع');
    return apply(editScope((t) => { t.contacts = { mode: block ? 'block' : 'off' }; }), `📇 جهات الاتصال ${where}: ${block ? 'ممنوعة' : 'مسموحة'}.`);
  }

  if (cmd === norm('سبام') || cmd === norm('تكرار')) {
    const key = cmd === norm('سبام') ? 'spam' : 'repeat';
    const label = key === 'spam' ? 'مكافحة السبام' : 'مكافحة التكرار';
    const first = norm(rest[0] || '');
    if (first === norm('حد')) {
      const a = key === 'spam' ? positiveInt(rest[1], 2, 100) : positiveInt(rest[1], 2, 50);
      const b = positiveInt(rest[2], key === 'spam' ? 2 : 5, key === 'spam' ? 600 : 3600);
      if (!a || !b) return bad(`❗ الاستخدام: \`{prefix}حماية ${words[0]} حد <عدد> <ثواني>\` (أرقام صحيحة في الحدود المسموحة)`);
      return apply(editScope((t) => {
        t[key] = { ...(t[key] || {}), ...(key === 'spam' ? { maxMessages: a, windowSeconds: b } : { maxRepeats: a, windowSeconds: b }) };
      }), `⏱️ ${label} ${where}: ${a} خلال ${b} ثانية.`);
    }
    const on = parseOnOff(rest[0]);
    if (on === null) return bad(`❗ الاستخدام: \`{prefix}حماية ${words[0]} <تفعيل|ايقاف>\` أو \`{prefix}حماية ${words[0]} حد <عدد> <ثواني>\``);
    return apply(editScope((t) => { t[key] = { ...(t[key] || {}), enabled: on }; }), `${on ? '✅' : '❌'} ${label} ${where}.`);
  }

  // account-wide only from here on
  if (isHere) return bad('❗ الإعداد ده للبوت كله، استخدمه من غير "هنا".');

  if (cmd === norm('اوامر')) {
    const on = parseOnOff(rest[0]);
    if (on === null) return bad('❗ الاستخدام: `{prefix}حماية اوامر <تفعيل|ايقاف>`');
    return apply((d) => { d.commands.enabled = on; }, `${on ? '✅' : '❌'} حد معدل الأوامر.`);
  }
  if (cmd === norm('اداريه') || cmd === norm('اداري')) {
    const on = parseOnOff(rest[0]);
    if (on === null) return bad('❗ الاستخدام: `{prefix}حماية ادارية <تفعيل|ايقاف>`');
    return apply((d) => { d.adminGuard.enabled = on; }, `${on ? '✅' : '❌'} حماية الأوامر الإدارية.`);
  }
  if (cmd === norm('جماعي')) {
    const on = parseOnOff(rest[0]);
    if (on === null) return bad('❗ الاستخدام: `{prefix}حماية جماعي <تفعيل|ايقاف>`');
    return apply((d) => { d.adminGuard.massOps = on; }, `${on ? '✅ العمليات الجماعية مسموحة (للمطور)' : '🛑 العمليات الجماعية موقوفة'}.`);
  }
  if (cmd === norm('قفل') || cmd === norm('اعاده_فتح') || cmd === norm('اعادة_فتح')) {
    const on = parseOnOff(rest[0]);
    const usage = `❗ الاستخدام: \`{prefix}حماية ${words[0]} <تفعيل|ايقاف>\``;
    if (on === null) return bad(usage);
    if (cmd === norm('قفل')) {
      return apply((d) => { d.lockChat.enabled = on; }, on ? '🔒 تم التفعيل: أول ما تحصل مخالفة البوت هيقفل الشات الأول وبعدين ينفذ باقي الإجراءات (لازم البوت يكون مشرف).' : '❌ قفل الشات عند المخالفة متوقف.');
    }
    return apply((d) => { d.lockChat.reopen = on; }, on ? '🔓 البوت هيفتح الشات تاني بعد ما يخلص الإجراءات.' : '🔒 الشات هيفضل مقفول بعد المخالفة لحد ما أدمن يفتحه.');
  }

  const ENFORCE_KEYS = {
    [norm('نخبه')]: ['elite', 'النخبة'], [norm('النخبه')]: ['elite', 'النخبة'],
    [norm('اونر')]: ['owner', 'الأونر'], [norm('الاونر')]: ['owner', 'الأونر'], [norm('اونرز')]: ['owner', 'الأونر'],
    [norm('ادمن')]: ['admins', 'أدمن الجروب'], [norm('ادمنز')]: ['admins', 'أدمن الجروب'], [norm('الادمن')]: ['admins', 'أدمن الجروب'], [norm('المشرفين')]: ['admins', 'أدمن الجروب'],
  };
  if (ENFORCE_KEYS[cmd]) {
    const [key, label] = ENFORCE_KEYS[cmd];
    const on = parseOnOff(rest[0]);
    if (on === null) return bad(`❗ الاستخدام: \`{prefix}حماية ${words[0]} <تفعيل|ايقاف>\``);
    return apply((d) => { d.enforceOn[key] = on; }, on ? `🛡️ الحماية بقت شغالة على ${label} (أي مخالفة منهم هتتعامل زي أي عضو).` : `✅ ${label} مستثنيين من الحماية.`);
  }

  if (cmd === norm('اشعار')) {
    const on = parseOnOff(rest[0]);
    if (on === null) return bad('❗ الاستخدام: `{prefix}حماية اشعار <تفعيل|ايقاف>`');
    return apply((d) => { d.notify = on; }, `${on ? '✅' : '❌'} رسالة سبب الحذف.`);
  }
  if (cmd === norm('طرد')) {
    const n = positiveInt(rest[0], 0, 50);
    if (n === null) return bad('❗ الاستخدام: `{prefix}حماية طرد <عدد المخالفات>` (0 = بدون طرد تلقائي)');
    return apply((d) => { d.punishments.kickAt = n; }, n === 0 ? '✅ الطرد التلقائي متوقف.' : `⚠️ الطرد التلقائي بعد ${n} مخالفات خلال ${cfg.punishments.strikeWindowMinutes} دقيقة (لازم البوت يكون مشرف).`);
  }
  if (cmd === norm('نطاق')) {
    const m = norm(rest[0] || '');
    const scope = m === norm('النشطه') ? 'active-groups' : m === norm('الكل') ? 'all-groups' : null;
    if (!scope) return bad('❗ الاستخدام: `{prefix}حماية نطاق <النشطه|الكل>`');
    return apply((d) => { d.scope = scope; }, `✅ الحماية هتتطبق على ${scope === 'all-groups' ? 'كل الجروبات' : 'الجروبات النشطة فقط'}.`);
  }

  if (cmd === norm('سماح') || cmd === norm('حظر') || cmd === norm('ازاله')) {
    const domain = (normalizeDomain(rest[0]) || null);
    if (!domain) return bad('❗ اكتب نطاق صحيح، مثال: `{prefix}حماية سماح youtube.com`');
    if (cmd === norm('ازاله')) {
      return apply((d) => {
        d.links.allowDomains = d.links.allowDomains.filter((x) => x !== domain);
        d.links.blockDomains = d.links.blockDomains.filter((x) => x !== domain);
      }, `🗑️ اتشال ${domain} من القوايم.`);
    }
    const isAllow = cmd === norm('سماح');
    const list = isAllow ? 'allowDomains' : 'blockDomains';
    const other = isAllow ? 'blockDomains' : 'allowDomains';
    if (cfg.links[list].includes(domain)) return good(`ℹ️ ${domain} موجود بالفعل.`);
    if (cfg.links[list].length >= MAX_LIST) return bad(`❌ القايمة وصلت للحد (${MAX_LIST}).`);
    return apply((d) => {
      d.links[other] = d.links[other].filter((x) => x !== domain);
      d.links[list].push(domain);
    }, `${isAllow ? '✅ اتضاف للمسموح' : '⛔ اتضاف للمحظور'}: ${domain}`);
  }

  if (cmd === norm('موثوق') || cmd === norm('الغاء_موثوق') || cmd === norm('الغاء')) {
    const digits = sanitizeTrusted([rest[0]])[0];
    if (!digits) return bad('❗ اكتب الرقم بصيغة دولية بالأرقام، مثال: `{prefix}حماية موثوق 201000000000`');
    if (cmd === norm('موثوق')) {
      if (cfg.exempt.trusted.length >= MAX_TRUSTED) return bad(`❌ وصلت للحد (${MAX_TRUSTED}).`);
      return apply((d) => { if (!d.exempt.trusted.includes(digits)) d.exempt.trusted.push(digits); }, `✅ ${maskId(digits)} موثوق ومستثنى من الحماية.`);
    }
    return apply((d) => { d.exempt.trusted = d.exempt.trusted.filter((x) => x !== digits); }, `🗑️ اتشال ${maskId(digits)} من الموثوقين.`);
  }

  return bad('❓ أمر غير معروف. اكتب `{prefix}حماية مساعدة` لعرض الأوامر.');
}

export default { runSecurityCommand, norm };
