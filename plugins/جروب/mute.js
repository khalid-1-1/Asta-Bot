import permissions from "../../handlers/permissions.js";
import { expandIdentity, isBotGroupAdmin } from "../../handlers/identity.js";
import { isMutedAny, setMutedAll, getGroupMutes } from "../../core/group/muteStore.js";

export const AstaPlugin = {
  command: ["كتم", "المكتومين", "فك"],
  description: "كتم/فك كتم عضو - أي رسالة يبعتها المكتوم تتحذف تلقائيًا للجميع",
  usage: "كتم @منشن | فك الكتم @منشن | فك المكتومين | المكتومين",
  elite: "on",
  group: true,
  prv: false,
  lock: "off",
  dev: "off",
};

const normalizeJid = (jid) => {
  if (!jid) return "";
  const value = String(jid).trim();
  if (value.includes("@")) {
    const [user, server] = value.split("@");
    return user && server ? `${user.split(":")[0]}@${server}` : "";
  }
  const digits = value.replace(/\D/g, "");
  return digits.length >= 5 ? `${digits}@s.whatsapp.net` : "";
};

function targetFromMessage(msg, args) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo;
  if (ctx?.mentionedJid?.length) return normalizeJid(ctx.mentionedJid[0]);
  if (ctx?.participant && ctx?.quotedMessage) return normalizeJid(ctx.participant);
  const arg = (args || []).find((a) => /^@?\d{6,}$/.test(String(a)));
  return arg ? normalizeJid(String(arg).replace(/^@/, "")) : "";
}

const DENY_TEXT = {
  target_is_bot: "🚫 مينفعش تكتم حساب البوت نفسه.",
  target_is_self: "🚫 مينفعش تكتم نفسك.",
  target_rank_not_lower: "🚫 رتبتك لازم تكون أعلى من رتبة العضو عشان تكتمه.",
  target_rank_higher: "🚫 العضو ده رتبته أعلى من رتبتك، مينفعش تفك كتمه.",
  sender_rank_too_low: "🚫 رتبتك مش بتسمح بالأمر ده.",
  no_target: "⚠️ منشن العضو أو رد على رسالته.",
};

export default {
  AstaPlugin,

  async execute({ sock, msg, args }) {
    const groupJid = msg.key.remoteJid;
    const command = msg.command;
    const reply = (text, options = {}) => sock.sendMessage(groupJid, { text, ...options }, { quoted: msg });

    if (!groupJid.endsWith("@g.us")) return reply("❌ هذا الأمر يعمل فقط داخل المجموعات.");

    try {
      if ((command === "كتم" || command === "فك") && !(await isBotGroupAdmin(sock, groupJid))) {
        return reply("🚫 لازم أكون أدمن في الجروب الأول عشان أنفّذ الكتم أو فك الكتم. ارفعني أدمن وجرّب تاني.");
      }
      if (command === "كتم") {
        const target = targetFromMessage(msg, args);
        if (!target) return reply(DENY_TEXT.no_target);
        const verdict = await permissions.canPunish({ sock, msg, targetId: target, chatId: groupJid });
        if (!verdict.allowed) return reply(DENY_TEXT[verdict.reason] || "🚫 غير مسموح.");
        const identity = await expandIdentity(sock, [target], { chatId: groupJid });
        setMutedAll(groupJid, [target, ...identity.pns, ...identity.lids], true);
        if (!isMutedAny(groupJid, [target])) return reply("❌ تعذر تسجيل الكتم، حاول مرة تانية.");
        return reply(`🔇 تم كتم @${target.split("@")[0]} - أي رسالة هتبعتها هتتحذف تلقائي`, { mentions: [target] });
      }

      if (command === "المكتومين") {
        const list = getGroupMutes(groupJid);
        if (!list.length) return reply("📭 لا يوجد مكتومين في هذه المجموعة.");
        const seen = new Set();
        const unique = list.filter((j) => {
          const d = j.split("@")[0];
          if (seen.has(d)) return false;
          seen.add(d);
          return true;
        });
        const text = unique.map((jid, i) => `『 ${i + 1} 』 @${jid.split("@")[0]}`).join("\n");
        return sock.sendMessage(groupJid, { text: `🔇 *قائمة المكتومين:*\n\n${text}`, mentions: unique }, { quoted: msg });
      }

      if (command === "فك") {
        const sub = String(args[0] || "").trim();

        if (sub === "المكتومين") {
          const muted = getGroupMutes(groupJid);
          if (!muted.length) return reply("📭 لا يوجد مكتومين أصلًا.");
          const { allowed, denied } = await permissions.splitLiftTargets({ sock, msg, ids: muted });
          if (!allowed.length) return reply("🚫 مفيش حد من المكتومين رتبتك تسمح لك بفك كتمه.");
          for (const jid of allowed) {
            const identity = await expandIdentity(sock, [jid], { chatId: groupJid });
            setMutedAll(groupJid, [jid, ...identity.pns, ...identity.lids], false);
          }
          return reply(`🔊 تم فك الكتم عن ${allowed.length} عضو.` + (denied.length ? `\n🚫 تم استثناء ${denied.length} (رتبتهم أعلى من رتبتك).` : ""));
        }

        if (sub === "الكتم" || sub === "كتم") {
          const target = targetFromMessage(msg, args.slice(1));
          if (!target) return reply("⚠️ منشن العضو أو رد على رسالته عشان يتفك كتمه.");
          const identity = await expandIdentity(sock, [target], { chatId: groupJid });
          const forms = [target, ...identity.pns, ...identity.lids];
          if (!isMutedAny(groupJid, forms)) return reply("ℹ️ العضو ده مش مكتوم أصلًا.");
          const verdict = await permissions.canLiftPunishment({ sock, msg, targetId: target, chatId: groupJid });
          if (!verdict.allowed) return reply(DENY_TEXT[verdict.reason] || "🚫 غير مسموح.");
          setMutedAll(groupJid, forms, false);
          if (isMutedAny(groupJid, forms)) return reply("❌ تعذر فك الكتم، حاول مرة تانية.");
          return reply(`🔊 تم فك الكتم عن @${target.split("@")[0]}.`, { mentions: [target] });
        }

        return reply("⚠️ الاستخدام:\n{prefix}فك المكتومين\n{prefix}فك الكتم (مع منشن/رد)");
      }
    } catch (err) {
      console.error("❌ خطأ في أمر الكتم:", err);
      return reply(`❌ حدث خطأ:\n${err.message}`);
    }
  },
};
