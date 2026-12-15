import permissions from "../../handlers/permissions.js";

export const AstaPlugin = {
  command: "خفض",
  description: "إزالة الإشراف من عضو محدد.",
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

    if (!user || !server) return "";

    return `${user}@${server}`;
  }

  const digits = value.replace(/\D/g, "");

  return digits
    ? `${digits}@s.whatsapp.net`
    : "";
};

const jidUser = (jid) =>
  String(jid || "").split("@")[0];

const unique = (items) =>
  [...new Set(items.filter(Boolean))];

const getParticipant = (participants, target) => {
  const normalized = normalizeJid(target);
  const number = jidUser(normalized);

  return participants.find((p) => {
    const id = normalizeJid(p.id);

    if (id === normalized) return true;

    if (
      number &&
      jidUser(id) === number
    ) {
      return true;
    }

    if (
      p.lid &&
      normalizeJid(p.lid) === normalized
    ) {
      return true;
    }

    return false;
  });
};

const getTargetJids = async ({
  sock,
  msg,
  args,
  sender,
}) => {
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
    const mentioned =
      await sock.mentionnedJids(msg);

    if (Array.isArray(mentioned)) {
      targets.push(...mentioned);
    } else if (mentioned) {
      targets.push(mentioned);
    }
  } catch {}

  if (
    targets.length === 0 &&
    Array.isArray(args)
  ) {
    for (const arg of args) {
      const value = String(arg || "").trim();

      if (
        value.startsWith("@") ||
        /^\d{6,}$/.test(value)
      ) {
        targets.push(
          value.replace(/^@/, "")
        );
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

  return unique(
    targets.map(normalizeJid)
  );
};

export default {
  AstaPlugin,

  async execute({
    sock,
    msg,
    args,
    sender,
  }) {
    const groupJid =
      msg?.key?.remoteJid || "";

    if (!groupJid.endsWith("@g.us")) {
      return sock.sendMessage(
        groupJid,
        {
          text:
            "⚠️ أمر خفض يعمل داخل المجموعات فقط.",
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
      const targets =
        await getTargetJids({
          sock,
          msg,
          args,
          sender,
        });

      if (targets.length === 0) {
        return sock.sendMessage(
          groupJid,
          {
            text:
              "⚠️ منشن العضو أو قم بالرد على رسالته.",
          },
          { quoted: msg }
        );
      }

      const metadata =
        await sock.groupMetadata(groupJid);

      const participants =
        metadata?.participants || [];

      const resolvedTargets = [];
      const notFound = [];

      for (const target of targets) {
        const participant =
          getParticipant(
            participants,
            target
          );

        if (!participant) {
          notFound.push(target);
          continue;
        }

        resolvedTargets.push(
          participant.id
        );
      }

      // Rank rule (permissions.canPunish): Developer demotes anyone, Owner anyone
      // below Owner, Elite plain Users only.
      const {
        allowed: demotable,
        denied: protectedTargets,
      } =
        await permissions.splitPunishTargets({
          sock,
          msg,
          ids: unique(resolvedTargets),
        });

      const demotedMembers = [];
      const notAdmins = [];

      for (const member of demotable) {
        const participant =
          getParticipant(
            participants,
            member
          );

        if (!participant) {
          notFound.push(member);
          continue;
        }

        if (
          participant.admin === "admin" ||
          participant.admin === "superadmin"
        ) {
          demotedMembers.push(
            participant.id
          );
        } else {
          notAdmins.push(
            participant.id
          );
        }
      }

      if (demotedMembers.length > 0) {
        try {
          await sock.groupParticipantsUpdate(
            groupJid,
            unique(demotedMembers),
            "demote"
          );
        } catch (e) {
          const errorText =
            String(e || "").toLowerCase();

          const status =
            e?.data ||
            e?.output?.statusCode ||
            e?.status;

          if (
            status === 403 ||
            errorText.includes(
              "not-authorized"
            ) ||
            errorText.includes(
              "forbidden"
            ) ||
            errorText.includes(
              "not authorized"
            )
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
            "Error demoting members:",
            e
          );

          return sock.sendMessage(
            groupJid,
            {
              text:
                "❌ حصل خطأ أثناء خفض العضو. راجع سجل البوت.",
            },
            { quoted: msg }
          );
        }
      }

      const mentions = unique([
        senderJid,
        ...demotedMembers,
        ...notAdmins,
        ...protectedTargets,
        ...notFound,
      ]);

      const lines = [];

      if (demotedMembers.length > 0) {
        lines.push("✅ *تم الخفض بنجاح:*");

        for (const jid of demotedMembers) {
          lines.push(
            `• العضو: @${jidUser(jid)}`
          );
        }
      }

      if (notAdmins.length > 0) {
        if (lines.length) lines.push("");

        lines.push("⚠️ *ليس مشرفاً:*");

        for (const jid of notAdmins) {
          lines.push(
            `• العضو: @${jidUser(jid)} ليس مشرفاً بالفعل.`
          );
        }
      }

      if (protectedTargets.length > 0) {
        if (lines.length) lines.push("");

        lines.push(
          "🚫 *رتبته أعلى أو مساوية لرتبتك - تم الاستثناء:*"
        );

        for (const jid of protectedTargets) {
          lines.push(
            `• العضو: @${jidUser(jid)}`
          );
        }
      }

      if (notFound.length > 0) {
        if (lines.length) lines.push("");

        lines.push(
          "⚠️ *لم يتم العثور على:*"
        );

        for (const jid of unique(notFound)) {
          lines.push(
            `• @${jidUser(jid)}`
          );
        }
      }

      if (lines.length === 0) {
        lines.push(
          "⚠️ لم يتم العثور على عضو صالح لتنفيذ الأمر عليه."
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
      console.error(
        "Error in خفض:",
        e
      );

      return sock.sendMessage(
        groupJid,
        {
          text:
            "❌ حصل خطأ أثناء تشغيل أمر خفض.",
        },
        { quoted: msg }
      );
    }
  },
};