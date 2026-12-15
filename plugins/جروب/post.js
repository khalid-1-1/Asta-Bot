import { downloadContentFromMessage, prepareWAMessageMedia, generateWAMessageFromContent, proto } from "@whiskeysockets/baileys";
import { box, ASTA, rawArgs } from "../../utils/astaText.js";

export const AstaPlugin = {
  command: ["بوست", "post"],
  description: "نشر حالة (نص/صورة/فيديو/صوت) في المجموعة بجمهور وألوان مخصصة",
  usage: "بوست [عام|خاص|قائمة <ايموجي> <اسم>] [لون 0-15] <النص>",
  elite: "off",
  group: true,
  prv: false,
  lock: "on",
  dev: "off",
  cooldown: 10_000,
};

// 🎨 16 لون
const COLORS = [
  0xFFF44336, 0xFFE91E63, 0xFF9C27B0, 0xFF673AB7, 0xFF3F51B5,
  0xFF2196F3, 0xFF03A9F4, 0xFF00BCD4, 0xFF009688, 0xFF4CAF50,
  0xFF8BC34A, 0xFFCDDC39, 0xFFFFEB3B, 0xFFFFC107, 0xFFFF9800, 0xFFFF5722,
];
const MAX_MEDIA_BYTES = 30 * 1024 * 1024;

// يأخذ أول كلمة ويرجّع الباقي كما هو (بدون ما يضيّع أسطر النص)
function takeWord(s) {
  const m = String(s).match(/^(\S+)\s*([\s\S]*)$/);
  return m ? [m[1], m[2]] : ["", ""];
}

async function downloadMedia(mediaMessage, type) {
  const stream = await downloadContentFromMessage(mediaMessage, type);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_MEDIA_BYTES) throw new Error("الملف كبير جدًا (الحد 30MB)");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const helpText = () => box("🎨 بوست مُخصص", [
  "👥 *أنواع الجمهور:*",
  "• عام ← للجميع (بدون أيقونة)",
  "• خاص ← للأقارب (أيقونة ثابتة ⭐)",
  "• قائمة <ايموجي> <اسم> ← قائمة مخصصة",
  "",
  "🎨 *الألوان (0-15):* 0 أحمر، 1 وردي، 2 بنفسجي ... 15 برتقالي",
  "",
  "✏️ *أمثلة:*",
  "• {prefix}بوست عام 5 مرحبا",
  "• {prefix}بوست قائمة 💎 جواهر 12 مرحبا",
  "• رد على صورة/فيديو/صوت + بوست",
]);

export default {
  AstaPlugin,

  async execute({ sock, msg }) {
    const chatId = msg.key.remoteJid;
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {});

    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const imageMsg = quoted?.imageMessage;
    const videoMsg = quoted?.videoMessage;
    const audioMsg = quoted?.audioMessage;
    const hasMedia = Boolean(imageMsg || videoMsg || audioMsg);
    const isVoice = Boolean(audioMsg?.ptt) || String(audioMsg?.mimetype || "").includes("audio/ogg");

    // الإعدادات الافتراضية
    let audienceType = 1;
    let listEmoji = "🛸";
    let listName = ASTA;
    let colorIndex = -1;
    let rest = rawArgs(msg);

    // 1) نوع الجمهور
    const [firstRaw, afterFirst] = takeWord(rest);
    const first = firstRaw.toLowerCase();
    if (first === "عام") {
      audienceType = 0; listEmoji = ""; listName = ""; rest = afterFirst;
    } else if (first === "خاص" || first === "اقارب" || first === "اصدقاء") {
      audienceType = 2; listEmoji = "⭐"; listName = "الأقارب"; rest = afterFirst;
    } else if (first === "قائمة") {
      const [e, afterE] = takeWord(afterFirst);
      const [n, afterN] = takeWord(afterE);
      if (e && n) { audienceType = 1; listEmoji = e; listName = n; rest = afterN; }
    }

    // 2) اللون (رقم 0-15)
    const [colorRaw, afterColor] = takeWord(rest);
    if (/^\d{1,2}$/.test(colorRaw) && Number(colorRaw) <= 15) {
      colorIndex = Number(colorRaw);
      rest = afterColor;
    }

    const postText = rest.trim();
    const finalColor = colorIndex >= 0 ? COLORS[colorIndex] : COLORS[Math.floor(Math.random() * COLORS.length)];
    const audienceMeta = {
      audienceType,
      ...(listEmoji && { listEmoji }),
      ...(listName && { listName }),
    };

    if (!postText && !hasMedia) {
      return sock.sendMessage(chatId, { text: helpText() }, { quoted: msg });
    }

    try {
      // ⭐ وسائط (صورة/فيديو/صوت)
      if (hasMedia) {
        const mediaType = imageMsg ? "image" : videoMsg ? "video" : "audio";
        const mediaObj = imageMsg || videoMsg || audioMsg;
        const buffer = await downloadMedia(mediaObj, mediaType);
        const mediaOptions = isVoice && audioMsg
          ? { audio: buffer, mimetype: "audio/ogg; codecs=opus", ptt: false }
          : { [mediaType]: buffer };

        const prepared = await prepareWAMessageMedia(mediaOptions, { upload: sock.waUploadToServer });
        const messageKey = imageMsg ? "imageMessage" : videoMsg ? "videoMessage" : "audioMessage";

        const content = {
          [messageKey]: {
            ...prepared[messageKey],
            caption: postText || "",
            contextInfo: {
              isGroupStatus: true,
              pairedMediaType: "NOT_PAIRED_MEDIA",
              statusAudienceMetadata: audienceMeta,
            },
          },
        };

        const waMsg = generateWAMessageFromContent(chatId, proto.Message.fromObject(content), {
          userJid: sock.user?.id,
          quoted: msg,
        });
        await sock.relayMessage(chatId, waMsg.message, { messageId: waMsg.key.id });
        await react("✅");
        return;
      }

      // ⭐ نص (Group Status)
      const groupMetadata = await sock.groupMetadata(chatId);
      const statusJidList = groupMetadata.participants.map((p) => p.id);

      await sock.relayMessage(chatId, {
        statusJidList,
        messageContextInfo: {
          messageSecret: Buffer.from(Array.from({ length: 32 }, () => Math.floor(Math.random() * 256))),
        },
        groupStatusMessageV2: {
          message: {
            extendedTextMessage: {
              text: `${ASTA}\n\n${postText}`,
              textArgb: 4294967040,
              backgroundArgb: finalColor,
              font: 5,
              previewType: 0,
              contextInfo: {
                statusAttributions: [{ type: 10 }],
                featureEligibilities: { canBeReshared: true, canReceiveMultiReact: true },
                statusSourceType: 4,
                statusAudienceMetadata: audienceMeta,
              },
              inviteLinkGroupTypeV2: 0,
            },
          },
        },
      }, {});

      await react("✅");
    } catch (e) {
      console.error("[post]", e?.message || e);
      await react("❌");
      await sock.sendMessage(chatId, { text: `❌ حصل خطأ: ${e?.message || "غير معروف"}` }, { quoted: msg });
    }
  },
};
