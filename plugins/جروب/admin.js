export const AstaPlugin = {
  command: "ادمن",
  description: "ترقية العضو في المجموعة",
  elite: "off",
  group: true,
  prv: false,
  lock: "on",
  dev: "off",
};

const normalizeJid = (jid) => {
  if (!jid) return "";
  const value = String(jid).trim();

  if (value.includes("@")) {
    const [user, server] = value.split("@");
    if (!user || !server) return "";
    return `${user}@${server}`;
  }

  const digits = value.replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : "";
};

const jidUser = (jid) => String(jid || "").split("@")[0];

const unique = (items) => [...new Set(items.filter(Boolean))];

const getParticipant = (participants, target) => {
  const normalized = normalizeJid(target);
  const number = jidUser(normalized);

  return participants.find((p) => {
    const id = normalizeJid(p.id);

    if (id === normalized) return true;
    if (number && jidUser(id) === number) return true;

    if (p.lid && normalizeJid(p.lid) === normalized) {
      return true;
    }

    return false;
  });
};

const getTargetJids = async ({ sock, msg, args, sender }) => {
  const targets = [];

  try {
    const replied = await sock.replyedJid(msg);

    if (Array.isArray(replied)) {
      targets.push(...replied);
    } else if (replied) {
      targets.push(replied);
    }
  } catch {}

  try {
    const mentioned = await sock.mentionnedJids(msg);

    if (Array.isArray(mentioned)) {
      targets.push(...mentioned);
    } else if (mentioned) {
      targets.push(mentioned);
    }
  } catch {}

  if (targets.length === 0 && Array.isArray(args)) {
    for (const arg of args) {
      const value = String(arg || "").trim();

      if (value.startsWith("@") || /^\d{6,}$/.test(value)) {
        targets.push(value.replace(/^@/, ""));
      }
    }
  }

  if (targets.length === 0) {
    const senderTarget =
      msg.key.participant ||
      sender?.pn ||
      sender?.lid;

    if (senderTarget) {
      targets.push(senderTarget);
    }
  }

  return unique(targets.map(normalizeJid));
};

export default {
  AstaPlugin,

  async execute({ sock, msg, args, sender }) {
    const groupJid = msg?.key?.remoteJid || "";

    if (!groupJid.endsWith("@g.us")) {
      return sock.sendMessage(
        groupJid,
        {
          text: "⚠️ أمر ادمن يعمل داخل المجموعات فقط.",
        },
        { quoted: msg }
      );
    }

    const senderJid = normalizeJid(
      msg.key.participant ||
      sender?.pn ||
      sender?.lid
    );

    try {
      const targets = await getTargetJids({
        sock,
        msg,
        args,
        sender,
      });

      if (targets.length === 0) {
        return sock.sendMessage(
          groupJid,
          {
            text: "⚠️ منشن العضو أو قم بالرد على رسالته.",
          },
          { quoted: msg }
        );
      }

      const metadata = await sock.groupMetadata(groupJid);
      const participants = metadata?.participants || [];

      const promotedMembers = [];
      const alreadyAdmins = [];
      const notFound = [];

      for (const target of targets) {
        const participant = getParticipant(
          participants,
          target
        );

        if (!participant) {
          notFound.push(target);
          continue;
        }

        const actualJid = participant.id;

        if (
          participant.admin === "admin" ||
          participant.admin === "superadmin"
        ) {
          alreadyAdmins.push(actualJid);
        } else {
          promotedMembers.push(actualJid);
        }
      }

      if (promotedMembers.length > 0) {
        try {
          await sock.groupParticipantsUpdate(
            groupJid,
            unique(promotedMembers),
            "promote"
          );
        } catch (e) {
          const errorText = String(e || "").toLowerCase();
          const status =
            e?.data ||
            e?.output?.statusCode ||
            e?.status;

          if (
            status === 403 ||
            errorText.includes("not-authorized") ||
            errorText.includes("forbidden") ||
            errorText.includes("not authorized")
          ) {
            return sock.sendMessage(
              groupJid,
              {
                text:
                  "🚫 لا يمكن تنفيذ الأمر. ارفع البوت إشراف أولاً.",
              },
              { quoted: msg }
            );
          }

          console.error(
            "Error promoting members:",
            e
          );

          return sock.sendMessage(
            groupJid,
            {
              text:
                "❌ حصل خطأ أثناء ترقية العضو. راجع سجل البوت.",
            },
            { quoted: msg }
          );
        }
      }

      const mentions = unique([
        senderJid,
        ...promotedMembers,
        ...alreadyAdmins,
        ...notFound,
      ]);

      const lines = [];

      if (promotedMembers.length > 0) {
        lines.push("✅ *تمت الترقية بنجاح:*");

        for (const jid of promotedMembers) {
          lines.push(
            `• العضو: @${jidUser(jid)}`
          );
        }
      }

      if (alreadyAdmins.length > 0) {
        if (lines.length) lines.push("");

        lines.push("⚠️ *مشرف بالفعل:*");

        for (const jid of alreadyAdmins) {
          lines.push(
            `• العضو: @${jidUser(jid)} هو مشرف بالفعل.`
          );
        }
      }

      if (notFound.length > 0) {
        if (lines.length) lines.push("");

        lines.push("⚠️ *لم يتم العثور على:*");

        for (const jid of notFound) {
          lines.push(`• @${jidUser(jid)}`);
        }
      }

      if (lines.length === 0) {
        lines.push(
          "⚠️ لم يتم العثور على عضو صالح للترقية."
        );
      }

      lines.push("");
      lines.push(
        `• بواسطة: @${jidUser(senderJid)}`
      );

      return sock.sendMessage(
        groupJid,
        {
          text: lines.join("\n").trim(),
          mentions,
        },
        { quoted: msg }
      );
    } catch (e) {
      console.error("Error in ادمن:", e);

      return sock.sendMessage(
        groupJid,
        {
          text: "❌ حصل خطأ أثناء تشغيل أمر ادمن.",
        },
        { quoted: msg }
      );
    }
  },
};