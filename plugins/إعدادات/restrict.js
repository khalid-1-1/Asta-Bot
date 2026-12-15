import { normAr } from "../../utils/astaText.js";
import {
  digitsOf,
  uniqueDigits,
  splitTokens,
  validateTokens,
  knownCategories,
  getRestrictions,
  setGroupRestriction,
  clearGroupRestriction,
  setUserRestriction,
  clearUserRestriction,
  getUserRestriction,
  setGlobalRestriction,
  clearGlobalRestriction,
  setOwnersRestriction,
  clearOwnersRestriction,
  clearAllRestrictions,
} from "../../core/restrictions.js";

export const AstaPlugin = Object.freeze({
  command: ["حصر"],
  description: "حصر جروب أو مستخدم أو أونر أو البوت كله على فئات أو أوامر معينة (للأونر والمطور)",
  usage: "حصر جروب <فئة> | حصر مستخدم @منشن <فئة> | حصر عام <فئة> | حصر اونرز <فئة> | حصر فك ... | حصر قائمة",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  asta: "on",
  requiredLevel: "owner",
});

const HELP = [
  "🔒 *حصر — تقييد الاستخدام على فئات أو أوامر*",
  "",
  "• `{prefix}حصر جروب <فئة>` — الجروب ده (أو حط JID جروب) يتحصر على الفئة دي بس",
  "• `{prefix}حصر مستخدم @منشن <فئة>` — العضو يتحصر على الفئة دي في أي مكان (ينفع رد أو رقم)",
  "• `{prefix}حصر عام <فئة>` — البوت كله يتحصر على الفئة دي (الأونر والمطور مش بيتأثروا)",
  "• `{prefix}حصر اونرز <فئة>` — كل الأونرز يتحصروا على الفئة دي (للمطور بس)",
  "• ينفع تكتب أكتر من فئة أو أمر: `{prefix}حصر جروب العاب ادوات`",
  "",
  "🔓 *الفك:*",
  "• `{prefix}حصر فك جروب` / `{prefix}حصر فك مستخدم @منشن` / `{prefix}حصر فك عام` / `{prefix}حصر فك اونرز` / `{prefix}حصر فك الكل`",
  "",
  "📋 `{prefix}حصر قائمة` — الحصر الشغال دلوقتي",
  "📁 `{prefix}حصر الفئات` — الفئات المتاحة",
  "",
  "👑 الأونر ينفع يتحصر (`{prefix}حصر مستخدم @الأونر <فئة>` أو `{prefix}حصر اونرز <فئة>`) — بس المطور هو اللي يعمل كده.",
  "🛡️ المطور ورقم البوت مش بيتحصروا أبدًا.",
].join("\n");

const GROUP_WORDS = new Set(["جروب", "الجروب", "مجموعة", "المجموعة", "group"].map(normAr));
const USER_WORDS = new Set(["مستخدم", "المستخدم", "عضو", "العضو", "user"].map(normAr));
const GLOBAL_WORDS = new Set(["عام", "البوت", "الكل_عام", "global"].map(normAr));
const OWNERS_WORDS = new Set(["اونرز", "الاونرز", "اونر", "الاونر", "owners", "owner"].map(normAr));
const UNSET_WORDS = new Set(["فك", "الغاء", "الغا", "ازالة", "ازاله", "unset"].map(normAr));
const LIST_WORDS = new Set(["قائمة", "قايمة", "القائمة", "عرض", "list"].map(normAr));
const CATEGORY_WORDS = new Set(["الفئات", "فئات", "categories"].map(normAr));
const ALL_WORDS = new Set(["الكل", "كله", "all"].map(normAr));

// استيراد متأخر (زي get-file.js) عشان نتجنب الـ circular import مع handlers/plugins.js وقت تحميل البلجن
const loadPlugins = async () => {
  try { return (await import("../../handlers/plugins.js")).getPlugins() || {}; } catch { return {}; }
};
const loadPermissions = async () => {
  try { return (await import("../../handlers/permissions.js")).default || null; } catch { return null; }
};

// المطور = الأونر الثابت (developer.js) أو رقم البوت نفسه
const actorIsDev = (msg) => !!(msg.isHardcodedOwner || msg.key?.fromMe);

// تصنيف الهدف: "dev" (مطور / رقم البوت — محمي) | "owner" (أونر عادي) | "normal"
async function classifyTarget({ sock, jids }) {
  const permissions = await loadPermissions();
  const botDigits = uniqueDigits([sock?.user?.id, sock?.user?.lid, sock?.user?.jid]);
  let kind = "normal";
  for (const jid of jids) {
    const d = digitsOf(jid);
    if (d && botDigits.includes(d)) return "dev";
    const who = String(jid).endsWith("@lid") ? { lid: jid } : { pn: jid };
    try { if (permissions?.isHardcodedOwner?.(who)) return "dev"; } catch {}
    try { if (permissions?.isOwner?.(who)) kind = "owner"; } catch {}
  }
  return kind;
}

const jidFromDigits = (d) => `${d}@s.whatsapp.net`;

function normalizeJid(jid) {
  if (!jid) return "";
  const value = String(jid).trim();
  if (value.includes("@")) {
    const [user, server] = value.split("@");
    return user && server ? `${user.split(":")[0]}@${server}` : "";
  }
  const digits = value.replace(/\D/g, "");
  return digits ? jidFromDigits(digits) : "";
}

async function getTargetJid({ sock, msg, args }) {
  try {
    const replied = await sock.replyedJid?.(msg);
    if (Array.isArray(replied) && replied[0]) return normalizeJid(replied[0]);
    if (replied) return normalizeJid(replied);
  } catch {}
  try {
    const mentioned = await sock.mentionnedJids?.(msg);
    if (Array.isArray(mentioned) && mentioned[0]) return normalizeJid(mentioned[0]);
    if (mentioned) return normalizeJid(mentioned);
  } catch {}
  // fallback: منشن/رد من contextInfo مباشرة
  try {
    const ctx = msg.message?.extendedTextMessage?.contextInfo;
    const m = ctx?.mentionedJid?.[0] || ctx?.participant;
    if (m) return normalizeJid(m);
  } catch {}
  const arg = (args || []).find((a) => String(a).startsWith("@") || /^\+?\d{6,}$/.test(String(a)));
  return arg ? normalizeJid(String(arg).replace(/^[@+]/, "")) : "";
}

const isTargetToken = (a) => String(a).startsWith("@") || /^\+?\d{6,}$/.test(String(a));

async function resolveTarget({ sock, chatId, jid }) {
  const jids = new Set([jid]);
  const wanted = digitsOf(jid);
  if (chatId.endsWith("@g.us") && typeof sock.groupMetadata === "function") {
    try {
      const meta = await sock.groupMetadata(chatId);
      for (const p of meta?.participants || []) {
        const forms = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean);
        if (forms.some((f) => digitsOf(f) === wanted)) {
          for (const f of forms) jids.add(normalizeJid(f));
          break;
        }
      }
    } catch {}
  }
  const list = [...jids].filter(Boolean);
  return { jids: list, ids: uniqueDigits(list) };
}

async function punishVerdict({ sock, msg, jids }) {
  const permissions = await loadPermissions();
  // لو permissions.canPunish مش موجودة في النسخة دي، منوقفش الأمر
  if (typeof permissions?.canPunish !== "function") return { allowed: true };
  for (const jid of jids) {
    const verdict = await permissions.canPunish({ sock, msg, targetId: jid });
    if (!verdict?.allowed) return verdict || { allowed: false };
  }
  return { allowed: true };
}

const allowText = (allow) => allow.map((a) => `*${a}*`).join("، ");

function unknownText(unknown, categories) {
  const cats = [...categories.keys()].map((c) => `• ${c}`).join("\n");
  return `❌ مش موجود: ${unknown.join("، ")}\n\n📁 الفئات المتاحة:\n${cats}\n\nوتقدر تكتب اسم أمر بدل الفئة.`;
}

export async function execute({ sock, msg, args, sender }) {
  const chatId = msg.key.remoteJid;
  const isGroup = chatId.endsWith("@g.us");
  const reply = (text, options = {}) => sock.sendMessage(chatId, { text, ...options }, { quoted: msg });
  const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } });
  const by = sender?.pn || sender?.lid || msg.key.participant || null;
  const isDev = actorIsDev(msg);

  // للأونر والمطور بس (messages.js بيحط msg.isOwner قبل ما ينده الأمر)
  if (!msg.isOwner && !msg.key.fromMe) return react("🚫");

  try {
    args = Array.isArray(args) ? args : [];
    if (!args.length) return await reply(HELP);

    const rest = args.map(String);
    const sub = normAr(rest[0]);
    const plugins = await loadPlugins();

    if (LIST_WORDS.has(sub)) return await showList({ sock, reply });

    if (CATEGORY_WORDS.has(sub)) {
      const cats = knownCategories(plugins);
      return await reply("📁 *الفئات المتاحة:*\n\n" + [...cats.entries()].map(([c, n]) => `• ${c} (${n})`).join("\n"));
    }

    // ───────── الفك ─────────
    if (UNSET_WORDS.has(sub)) {
      const what = normAr(rest[1] || "");

      if (ALL_WORDS.has(what)) {
        if (!isDev) return await reply("🚫 فك كل الحصر للمطور بس.");
        const count = clearAllRestrictions();
        return await reply(count ? `🔓 تم فك كل الحصر (${count}).` : "ℹ️ مفيش حصر شغال أصلًا.");
      }
      if (GLOBAL_WORDS.has(what)) {
        return await reply(clearGlobalRestriction() ? "🔓 تم فك الحصر العام عن البوت." : "ℹ️ مفيش حصر عام شغال.");
      }
      if (OWNERS_WORDS.has(what)) {
        if (!isDev) return await reply("🚫 فك حصر الأونرز للمطور بس.");
        return await reply(clearOwnersRestriction() ? "🔓 تم فك الحصر عن الأونرز." : "ℹ️ مفيش حصر على الأونرز.");
      }
      if (GROUP_WORDS.has(what)) {
        const explicit = rest.slice(2).find((t) => t.endsWith("@g.us"));
        const groupJid = explicit || (isGroup ? chatId : null);
        if (!groupJid) return await reply("⚠️ اكتب الأمر جوه الجروب أو حط JID الجروب.");
        return await reply(clearGroupRestriction(groupJid) ? "🔓 تم فك الحصر عن الجروب." : "ℹ️ الجروب ده مش متحصر أصلًا.");
      }
      if (USER_WORDS.has(what)) {
        const jid = await getTargetJid({ sock, msg, args: rest.slice(2) });
        if (!jid) return await reply("⚠️ منشن العضو أو رد على رسالته أو اكتب رقمه.");
        const target = await resolveTarget({ sock, chatId, jid });
        if (!getUserRestriction(target.ids)) return await reply("ℹ️ العضو ده مش متحصر أصلًا.");
        const kind = await classifyTarget({ sock, jids: target.jids });
        if (kind === "owner") {
          if (!isDev) return await reply("🚫 فك الحصر عن أونر للمطور بس.");
        } else {
          const verdict = await punishVerdict({ sock, msg, jids: target.jids });
          if (!verdict.allowed) return await react("🚫");
        }
        clearUserRestriction(target.ids);
        return await reply(`🔓 تم فك الحصر عن @${digitsOf(jid)}.`, { mentions: [jid] });
      }
      return await reply("⚠️ الاستخدام:\n{prefix}حصر فك جروب\n{prefix}حصر فك مستخدم @منشن\n{prefix}حصر فك عام\n{prefix}حصر فك اونرز\n{prefix}حصر فك الكل");
    }

    // ───────── حصر جروب ─────────
    if (GROUP_WORDS.has(sub)) {
      const explicit = rest.slice(1).find((t) => t.endsWith("@g.us"));
      const groupJid = explicit || (isGroup ? chatId : null);
      if (!groupJid) return await reply("⚠️ اكتب الأمر جوه الجروب أو حط JID الجروب (…@g.us).");
      const tokens = splitTokens(rest.slice(1).filter((t) => !t.endsWith("@g.us")));
      if (!tokens.length) return await reply("⚠️ اكتب الفئة أو الأمر اللي الجروب يتحصر عليه، مثال: `{prefix}حصر جروب العاب`");
      const { allow, unknown, categories } = validateTokens(tokens, plugins);
      if (unknown.length) return await reply(unknownText(unknown, categories));
      setGroupRestriction(groupJid, allow, by);
      return await reply(`🔒 تم حصر الجروب على: ${allowText(allow)}\nأي حد غير الأونر والمطور هيقدر يستخدم دول بس.\nللفك: \`{prefix}حصر فك جروب\``);
    }

    // ───────── حصر مستخدم (ينفع أونر، بس المطور هو اللي يحصره) ─────────
    if (USER_WORDS.has(sub)) {
      const targetArgs = rest.slice(1);
      const jid = await getTargetJid({ sock, msg, args: targetArgs });
      if (!jid) return await reply("⚠️ منشن العضو أو رد على رسالته أو اكتب رقمه، مثال: `{prefix}حصر مستخدم @منشن العاب`");
      const tokens = splitTokens(targetArgs.filter((t) => !isTargetToken(t)));
      if (!tokens.length) return await reply("⚠️ اكتب الفئة أو الأمر اللي العضو يتحصر عليه.");
      const { allow, unknown, categories } = validateTokens(tokens, plugins);
      if (unknown.length) return await reply(unknownText(unknown, categories));
      const target = await resolveTarget({ sock, chatId, jid });
      const kind = await classifyTarget({ sock, jids: target.jids });
      if (kind === "dev") return await reply("🛡️ المطور ورقم البوت مينفعش يتحصروا.");
      if (kind === "owner") {
        if (!isDev) return await reply("🚫 حصر الأونر للمطور بس.");
      } else {
        const verdict = await punishVerdict({ sock, msg, jids: target.jids });
        if (!verdict.allowed) return await react("🚫");
      }
      setUserRestriction(target.ids, allow, by);
      return await reply(`🔒 تم حصر ${kind === "owner" ? "الأونر " : ""}@${digitsOf(jid)} على: ${allowText(allow)}\nللفك: \`{prefix}حصر فك مستخدم @منشن\``, { mentions: [jid] });
    }

    // ───────── حصر كل الأونرز (للمطور بس) ─────────
    if (OWNERS_WORDS.has(sub)) {
      if (!isDev) return await reply("🚫 حصر الأونرز للمطور بس.");
      const tokens = splitTokens(rest.slice(1));
      if (!tokens.length) return await reply("⚠️ اكتب الفئة أو الأمر، مثال: `{prefix}حصر اونرز العاب`");
      const { allow, unknown, categories } = validateTokens(tokens, plugins);
      if (unknown.length) return await reply(unknownText(unknown, categories));
      setOwnersRestriction(allow, by);
      return await reply(`🔒 تم حصر كل الأونرز على: ${allowText(allow)}\nالمطور ورقم البوت مش متأثرين.\nللفك: \`{prefix}حصر فك اونرز\``);
    }

    // ───────── حصر عام ─────────
    if (GLOBAL_WORDS.has(sub)) {
      const tokens = splitTokens(rest.slice(1));
      if (!tokens.length) return await reply("⚠️ اكتب الفئة أو الأمر، مثال: `{prefix}حصر عام العاب`");
      const { allow, unknown, categories } = validateTokens(tokens, plugins);
      if (unknown.length) return await reply(unknownText(unknown, categories));
      setGlobalRestriction(allow, by);
      return await reply(`🔒 تم حصر البوت كله على: ${allowText(allow)}\nغير الأونر والمطور مش هيقدروا يستخدموا غير دول.\nللأونرز حصر لوحده: \`{prefix}حصر اونرز\`\nللفك: \`{prefix}حصر فك عام\``);
    }

    return await reply(HELP);
  } catch (err) {
    console.error("❌ خطأ في أمر الحصر:", err);
    return reply(`❌ حصل خطأ:\n${err.message}`);
  }
}

export default { AstaPlugin, execute };

async function showList({ sock, reply }) {
  const data = getRestrictions();
  const lines = ["🔒 *الحصر الشغال دلوقتي:*", ""];
  const mentions = [];

  if (data.global) lines.push(`🌐 البوت كله ← ${allowText(data.global.allow)}`, "");
  if (data.owners) lines.push(`👑 كل الأونرز ← ${allowText(data.owners.allow)}`, "");

  const groups = Object.entries(data.groups);
  if (groups.length) {
    lines.push("👥 *جروبات:*");
    for (const [jid, entry] of groups.slice(0, 20)) {
      let name = digitsOf(jid).slice(-6);
      try { name = (await sock.groupMetadata?.(jid))?.subject || name; } catch {}
      lines.push(`• ${name} ← ${allowText(entry.allow)}`);
    }
    if (groups.length > 20) lines.push(`… و${groups.length - 20} كمان`);
    lines.push("");
  }

  const users = Object.entries(data.users);
  if (users.length) {
    lines.push("👤 *مستخدمين:*");
    for (const [key, entry] of users.slice(0, 30)) {
      const jid = jidFromDigits(entry.ids?.[0] || key);
      mentions.push(jid);
      lines.push(`• @${digitsOf(jid)} ← ${allowText(entry.allow)}`);
    }
    if (users.length > 30) lines.push(`… و${users.length - 30} كمان`);
  }

  if (lines.length === 2) return reply("📭 مفيش أي حصر شغال.");
  return reply(lines.join("\n").trim(), { mentions });
}
