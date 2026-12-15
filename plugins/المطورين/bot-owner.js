import permissions from "../../handlers/permissions.js";
import { getBotOwnerStore } from "../../handlers/bot-owner.js";
import { expandIdentity, identityOf, digitsOf } from "../../handlers/identity.js";
import { getAccountId } from "../../core/account/paths.js";

export const AstaPlugin = {
  command: "مالك",
  description: "إدارة مالك البوت (مالك واحد فقط لكل بوت)",
  usage: "مالك [ اضف | حذف | تأكيد <الكود> ] [ منشن | رد | رقم ]",
  category: "المطورين",
  requiredLevel: "bot_owner",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  asta: "on",
};

const USAGE =
  "الأوامر المتاحة:\n" +
  "• {prefix}مالك — عرض مالك البوت\n" +
  "• {prefix}مالك اضف [منشن/رد/رقم]\n" +
  "• {prefix}مالك حذف\n" +
  "• {prefix}مالك تأكيد <الكود>";

const DENY = {
  owner_exists: "🚫 البوت ده له مالك بالفعل. احذف المالك الحالي الأول ({prefix}مالك حذف).",
  no_owner: "ℹ️ مفيش مالك متسجل للبوت ده.",
  not_authorized: "🚫 غير مصرح لك بإدارة ملكية البوت.",
  unknown_action: USAGE,
};

function targetOf(msg, args) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo;
  if (ctx?.mentionedJid?.length) return ctx.mentionedJid[0];
  if (ctx?.participant && ctx?.quotedMessage) return ctx.participant;
  const raw = (args || []).find((a) => /^@?\+?\d{6,}$/.test(String(a)));
  return raw ? `${String(raw).replace(/\D/g, "")}@s.whatsapp.net` : null;
}

async function execute({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  const reply = (text, options = {}) => sock.sendMessage(chatId, { text, ...options }, { quoted: msg });
  const store = getBotOwnerStore();
  const action = String(args?.[0] || "").trim();

  const manage = await permissions.canManageOwners({ sock, msg });
  if (!manage.allowed) return reply(DENY.not_authorized);

  const actor = await expandIdentity(sock, permissions.senderIdsOf(sock, msg), { chatId });

  if (!action) {
    const record = store.get();
    const kind = getAccountId() === "default" ? "أساسي" : "فرعي";
    if (!record) return reply(`👑 *مالك البوت*\n\nنوع البوت : ${kind}\nالمالك : غير محدد (صاحب رقم التشغيل هو المسؤول)\n\n${USAGE}`);
    const who = record.pn || record.lid;
    return reply(`👑 *مالك البوت*\n\nنوع البوت : ${kind}\nالمالك : @${who.split("@")[0]}\nتاريخ التعيين : ${String(record.setAt).slice(0, 10)}`, { mentions: [who] });
  }

  if (action === "اضف") {
    const verdict = await permissions.canManageOwnership({ sock, msg, action: "add" });
    if (!verdict.allowed) return reply(DENY[verdict.reason] || DENY.not_authorized);
    const raw = targetOf(msg, args.slice(1));
    if (!raw) return reply("⚠️ منشن الشخص أو رد على رسالته أو اكتب رقمه مع كود الدولة.");
    const identity = await expandIdentity(sock, [raw], { chatId });
    let pn = [...identity.pns][0] || null;
    const lid = [...identity.lids][0] || null;
    if (!pn && !lid) return reply("❌ تعذر تحديد الشخص.");
    if (pn && !lid && typeof sock.onWhatsApp === "function") {
      try {
        const [info] = (await sock.onWhatsApp(pn)) || [];
        if (!info?.exists) return reply("❌ الرقم ده غير مسجل في واتساب.");
      } catch {}
    }
    const challenge = store.createChallenge({ actorDigits: actor.digits, action: "add", target: { pn, lid } });
    if (!challenge) return reply("❌ تعذر بدء التأكيد.");
    return reply(`⚠️ تأكيد تعيين مالك البوت:\n@${(pn || lid).split("@")[0]}\n\nللتأكيد اكتب خلال دقيقتين:\n*{prefix}مالك تأكيد ${challenge.code}*`, { mentions: [pn || lid] });
  }

  if (action === "حذف") {
    const verdict = await permissions.canManageOwnership({ sock, msg, action: "remove" });
    if (!verdict.allowed) return reply(DENY[verdict.reason] || DENY.not_authorized);
    const challenge = store.createChallenge({ actorDigits: actor.digits, action: "remove", target: null });
    if (!challenge) return reply("❌ تعذر بدء التأكيد.");
    return reply(`⚠️ تأكيد حذف مالك البوت.\n\nللتأكيد اكتب خلال دقيقتين:\n*{prefix}مالك تأكيد ${challenge.code}*`);
  }

  if (action === "تأكيد" || action === "تاكيد") {
    const consumed = store.consumeChallenge({ actorDigits: actor.digits, code: args[1] });
    if (!consumed.ok) return reply("❌ كود التأكيد غير صحيح أو منتهي.");
    const by = [...actor.digits][0] || null;
    if (consumed.action === "add") {
      const verdict = await permissions.canManageOwnership({ sock, msg, action: "add" });
      if (!verdict.allowed) return reply(DENY[verdict.reason] || DENY.not_authorized);
      const res = store.set({ pn: consumed.target?.pn, lid: consumed.target?.lid, by });
      if (!res.ok) return reply(DENY[res.reason] || "❌ تعذر تعيين المالك.");
      const who = res.record.pn || res.record.lid;
      return reply(`✅ تم تعيين @${who.split("@")[0]} مالكًا للبوت.`, { mentions: [who] });
    }
    if (consumed.action === "remove") {
      const verdict = await permissions.canManageOwnership({ sock, msg, action: "remove" });
      if (!verdict.allowed) return reply(DENY[verdict.reason] || DENY.not_authorized);
      const res = store.clear({ by });
      if (!res.ok) return reply(DENY[res.reason] || "❌ تعذر حذف المالك.");
      return reply("✅ تم حذف مالك البوت.");
    }
    return reply(USAGE);
  }

  return reply(USAGE);
}

export default { AstaPlugin, execute };
