import { normAr } from "../../utils/astaText.js";
import { splitTokens, knownCategories, getRestrictions } from "../../core/restrictions.js";
import { resolveBanTokens, getBans, getGroupBan, addGroupBan, removeGroupBan } from "../../core/bans.js";

export const AstaPlugin = Object.freeze({
  command: ["حظر"],
  description: "منع فئات أو أوامر معينة في جروب (عكس حصر: بيمنع المحدد بس ويسيب الباقي شغال)",
  usage: "حظر جروب <فئة|أمر> ... | حظر فك جروب [فئة] | حظر قائمة | حظر الفئات",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  asta: "on",
  requiredLevel: "owner",
});

const HELP = [
  "⛔ *حظر — منع فئات أو أوامر في جروب*",
  "",
  "• `{prefix}حظر جروب <فئة>` — الفئة دي تتمنع في الجروب ده وباقي الفئات تفضل شغالة",
  "• ينفع أكتر من فئة أو أمر: `{prefix}حظر جروب العاب ترفيه`",
  "• ممكن JID جروب بدل ما تكتب جوه الجروب: `{prefix}حظر جروب العاب 1203...@g.us`",
  "• الإضافة بتتراكم مع اللي اتحظر قبل كده (مفيش حاجة بتتمسح)",
  "",
  "🔓 *الفك:*",
  "• `{prefix}حظر فك جروب` — يفك كل الحظر عن الجروب",
  "• `{prefix}حظر فك جروب العاب` — يفك الفئة دي بس",
  "",
  "📋 `{prefix}حظر قائمة` — المحظور دلوقتي",
  "📁 `{prefix}حظر الفئات` — الفئات المتاحة",
  "",
  "ℹ️ الحظر لكل جروب لوحده. الأونر والمطور ورقم البوت مش بيتأثروا.",
  "🔒 الحصر والحظر يشتغلوا مع بعض: الأمر لازم يعدّي من الاتنين.",
].join("\n");

const GROUP_WORDS = new Set(["جروب", "الجروب", "مجموعة", "المجموعة", "group"].map(normAr));
const UNSET_WORDS = new Set(["فك", "الغاء", "الغا", "ازالة", "ازاله", "unset"].map(normAr));
const LIST_WORDS = new Set(["قائمة", "قايمة", "القائمة", "عرض", "list"].map(normAr));
const CATEGORY_WORDS = new Set(["الفئات", "فئات", "categories"].map(normAr));

// استيراد متأخر (زي restrict.js) لتجنب الـ circular import؛ قابل للاستبدال في الاختبارات.
export const deps = {
  loadPlugins: async () => {
    try { return (await import("../../handlers/plugins.js")).getPlugins() || {}; } catch { return {}; }
  },
};

const list = (items) => items.map((a) => `*${a}*`).join("، ");

export async function execute({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  const isGroup = chatId.endsWith("@g.us");
  const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });
  const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } });

  // owner / developer only (handlers/messages.js sets msg.isOwner before calling the command)
  if (!msg.isOwner && !msg.key.fromMe) return react("🚫");

  try {
    const rest = (Array.isArray(args) ? args : []).map(String);
    if (!rest.length) return await reply(HELP);
    const sub = normAr(rest[0]);
    const plugins = await deps.loadPlugins();

    if (CATEGORY_WORDS.has(sub)) {
      const cats = knownCategories(plugins);
      return await reply("📁 *الفئات المتاحة للحظر:*\n\n" + [...cats.entries()].map(([c, n]) => `• ${c} (${n} أمر)`).join("\n") + "\n\nوتقدر تكتب اسم أمر بدل الفئة.");
    }

    if (LIST_WORDS.has(sub)) {
      const { groups } = getBans();
      const entries = Object.entries(groups);
      if (!entries.length) return await reply("📭 مفيش أي حظر شغال.");
      const lines = ["⛔ *المحظور دلوقتي:*", ""];
      const here = isGroup ? groups[chatId] : null;
      if (here) lines.push(`📍 *الجروب ده* ← ${list(here.deny)}`, "");
      const others = entries.filter(([jid]) => jid !== chatId);
      if (others.length) {
        lines.push("👥 *جروبات تانية:*");
        for (const [jid, entry] of others.slice(0, 20)) {
          let name = jid.split("@")[0].slice(-6);
          try { name = (await sock.groupMetadata?.(jid))?.subject || name; } catch {}
          lines.push(`• ${name} ← ${list(entry.deny)}`);
        }
        if (others.length > 20) lines.push(`… و${others.length - 20} كمان`);
      }
      return await reply(lines.join("\n").trim());
    }

    const targetGroup = (words) => {
      const explicit = words.find((t) => t.endsWith("@g.us"));
      return { jid: explicit || (isGroup ? chatId : null), rest: words.filter((t) => !t.endsWith("@g.us")) };
    };

    // ───────── فك ─────────
    if (UNSET_WORDS.has(sub)) {
      if (!GROUP_WORDS.has(normAr(rest[1] || ""))) return await reply("⚠️ الاستخدام:\n{prefix}حظر فك جروب\n{prefix}حظر فك جروب <فئة>");
      const { jid, rest: words } = targetGroup(rest.slice(2));
      if (!jid) return await reply("⚠️ اكتب الأمر جوه الجروب أو حط JID الجروب (…@g.us).");
      const tokens = splitTokens(words);
      let resolved = [];
      if (tokens.length) {
        // names are matched against what is actually banned, so a category/command that no longer exists can still be lifted
        const current = getGroupBan(jid)?.deny || [];
        const byNorm = new Map(current.map((t) => [normAr(t), t]));
        const unknown = [];
        for (const t of tokens) {
          const hit = byNorm.get(normAr(t));
          if (hit) resolved.push(hit); else unknown.push(t);
        }
        if (unknown.length) return await reply(`ℹ️ مش محظور أصلًا في الجروب ده: ${unknown.join("، ")}\n\nاللي محظور: ${current.length ? list(current) : "مفيش"}`);
      }
      const res = removeGroupBan(jid, resolved);
      if (!res.found) return await reply("ℹ️ الجروب ده مفيهوش حظر أصلًا.");
      if (!resolved.length) return await reply(`🔓 تم فك كل الحظر عن الجروب (${list(res.removed)}).`);
      return await reply(`🔓 تم فك حظر: ${list(res.removed)}\n${res.deny.length ? `لسه محظور: ${list(res.deny)}` : "مفيش حظر متبقي على الجروب."}`);
    }

    // ───────── حظر جروب ─────────
    if (GROUP_WORDS.has(sub)) {
      const { jid, rest: words } = targetGroup(rest.slice(1));
      if (!jid) return await reply("⚠️ اكتب الأمر جوه الجروب أو حط JID الجروب (…@g.us).");
      const tokens = splitTokens(words);
      if (!tokens.length) return await reply("⚠️ اكتب الفئة أو الأمر اللي عايز تمنعه، مثال: `{prefix}حظر جروب العاب`\n📁 الفئات: `{prefix}حظر الفئات`");
      const { tokens: ok, unknown, categories } = resolveBanTokens(tokens, plugins);
      if (unknown.length) {
        const cats = [...categories.keys()].map((c) => `• ${c}`).join("\n");
        return await reply(`❌ مش موجود: ${unknown.join("، ")}\n\n📁 الفئات المتاحة:\n${cats}\n\nوتقدر تكتب اسم أمر بدل الفئة.`);
      }
      const { deny, added } = addGroupBan(jid, ok, msg.key.participant || null);
      const lines = [];
      lines.push(added.length ? `⛔ تم حظر ${list(added)} في الجروب.` : `ℹ️ ${list(ok)} كانوا محظورين بالفعل.`);
      lines.push(`📋 المحظور دلوقتي: ${list(deny)}`);
      lines.push("باقي الفئات والأوامر شغالة زي ما هي. الأونر والمطور مش متأثرين.");
      lines.push("للفك: `{prefix}حظر فك جروب` (الكل) أو `{prefix}حظر فك جروب <فئة>`");
      const restriction = getRestrictions().groups?.[jid];
      if (restriction?.allow?.length) lines.push(`⚠️ الجروب ده كمان متحصر على ${list(restriction.allow)} — الحصر والحظر شغالين مع بعض، ولو اتحظر شيء من المسموح هيتمنع.`);
      return await reply(lines.join("\n"));
    }

    return await reply(HELP);
  } catch (err) {
    console.error("❌ خطأ في أمر الحظر:", err);
    return reply("❌ حصل خطأ في أمر الحظر، جرّب تاني.");
  }
}

export default { AstaPlugin, execute };
