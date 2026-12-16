import fs from "node:fs";
import { jidDecode } from "@whiskeysockets/baileys";
import permissions from "../../handlers/permissions.js";
import {
  loadZarfConfig,
  resolveZarfMediaPath,
  readZarfMedia,
  saveZarfMedia,
  zarfMediaMessage,
  mediaKind,
  MEDIA_LABELS,
  sendZarfCard,
} from "../../core/zarf/index.js";

async function safeSendMessage(sock, jid, message, options = {}) {
  try {
    await sock.sendMessage(jid, message, options);
  } catch (err) {
    if (err?.data === 429) await sock.sendMessage(jid, message, options);
  }
}

// أوامر الميديا: «زرف احفظ صورة/فويس/صوت/فيديو» و«زرف ابعت ...»
const MEDIA_ACTIONS = ["احفظ", "حفظ", "ابعت", "بعت"];

function mediaNode(msg) {
  return msg.message?.extendedTextMessage?.contextInfo?.quotedMessage || msg.message || null;
}

function pickNode(node, kind) {
  if (!node) return null;
  if (kind === "image") return node.imageMessage || null;
  if (kind === "video") return node.videoMessage || null;
  return node.audioMessage || null;
}

async function downloadNode(node, kind) {
  const { downloadContentFromMessage } = await import("@whiskeysockets/baileys");
  const type = kind === "image" ? "image" : kind === "video" ? "video" : "audio";
  const stream = await downloadContentFromMessage(node, type);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function handleMedia({ sock, msg, jid, action, kindWord }) {
  const reply = (text) => safeSendMessage(sock, jid, { text }, { quoted: msg });
  const kind = mediaKind(kindWord);
  if (!kind) return reply("❗ اكتب نوع الميديا: صورة | فويس | صوت | فيديو");

  if (action === "احفظ" || action === "حفظ") {
    const node = pickNode(mediaNode(msg), kind);
    if (!node) return reply(`❗ ارد على ${MEDIA_LABELS[kind]} الأول واكتب الأمر تاني.`);
    const buffer = await downloadNode(node, kind);
    if (!buffer.length) return reply("❗ الملف فاضي، جرّب تاني.");
    saveZarfMedia(kind, buffer);
    return reply(`✅ ${MEDIA_LABELS[kind]} اتسجلت (${Math.max(1, Math.round(buffer.length / 1024))} كيلو).`);
  }

  const buffer = readZarfMedia(kind);
  if (!buffer) return reply(`✖ مفيش ${MEDIA_LABELS[kind]} محفوظة. ارد على ${MEDIA_LABELS[kind]} واكتب: زرف احفظ ${kindWord}`);
  return safeSendMessage(sock, jid, zarfMediaMessage(kind, buffer), { quoted: msg });
}

async function execute({ sock, msg, args = [] }) {
  const jid = msg.key.remoteJid;
  const botJid = (jidDecode(sock.user.id)?.user || sock.user.id.split("@")[0]) + "@s.whatsapp.net";
  const config = loadZarfConfig();

  const action = String(args[0] || "").trim();
  if (MEDIA_ACTIONS.includes(action)) {
    return handleMedia({ sock, msg, jid, action, kindWord: String(args[1] || "").trim() });
  }

  try {
    if (config.reaction.status === "on") {
      await safeSendMessage(sock, jid, { react: { text: config.reaction.emoji, key: msg.key } });
    }

    const meta = await sock.groupMetadata(jid);
    const members = meta.participants;

    let demoteList = [], promoteList = [];

    for (const m of members) {
      if (m.admin && m.id !== botJid && permissions.isProtectedTarget(m.id)) continue;
      const isElite = await sock.isElite({ sock, id: m.id });
      if (m.admin && m.id !== botJid && !isElite) demoteList.push(m.id);
      if (!m.admin && isElite) promoteList.push(m.id);
    }

    if (demoteList.length) await sock.groupParticipantsUpdate(jid, demoteList, "demote").catch(() => {});
    if (promoteList.length) await sock.groupParticipantsUpdate(jid, promoteList, "promote").catch(() => {});
    if (!meta.announce) await sock.groupSettingUpdate(jid, "announcement").catch(() => {});

    // اسم/وصف الجروب: التحديث بيتبعت بس لو القيمة مختلفة عن اللي موجودة،
    // عشان مفيش تعديل متكرر من غير داعي على الجروب.
    if (config.group.status === "on" && config.group.newSubject && meta.subject !== config.group.newSubject) {
      await sock.groupUpdateSubject(jid, config.group.newSubject).catch(() => {});
    }
    if (config.group.descStatus === "on" && config.group.newDescription && String(meta.desc || "") !== config.group.newDescription) {
      await sock.groupUpdateDescription(jid, config.group.newDescription).catch(() => {});
    }

    if (config.media.status === "on") {
      const imagePath = resolveZarfMediaPath("image");
      if (imagePath) await sock.updateProfilePicture(jid, fs.readFileSync(imagePath)).catch(() => {});
    }

    if (config.mention.status === "on") {
      await safeSendMessage(sock, jid, {
        text: config.mention.text,
        mentions: members.map((p) => p.id),
      });
    }

    if (config.contact.status === "on") {
      await safeSendMessage(sock, jid, {
        contacts: {
          displayName: config.contact.name,
          contacts: [
            {
              vcard: `BEGIN:VCARD
VERSION:3.0
FN:${config.contact.name}
TEL;type=CELL;type=VOICE;waid=${config.contact.number}:+${config.contact.number}
END:VCARD`,
            },
          ],
        },
      });
    }

    if (config.audio.status === "on") {
      const voice = readZarfMedia("voice");
      const buffer = voice || readZarfMedia("audio");
      if (buffer) await safeSendMessage(sock, jid, zarfMediaMessage(voice ? "voice" : "audio", buffer));
    }

    if (config.video.status === "on") {
      const buffer = readZarfMedia("video");
      if (buffer) await safeSendMessage(sock, jid, { video: buffer, mimetype: "video/mp4", ptv: true });
    }

    // كارت المطوّر بالزراير بدل رسالة النهاية النصية. لو الكارت مقفول،
    // بنبعت رسالة النهاية زي الأول.
    const cardSent = await sendZarfCard({ sock, jid, msg, config });
    if (!cardSent && config.finalMessage.status === "on" && config.finalMessage.text) {
      await safeSendMessage(sock, jid, { text: config.finalMessage.text });
    }
  } catch (err) {
    console.error(err);
  }
}

export const AstaPlugin = {
  command: "زرف",
  description: "امر غني عن التعريف",
  usage: "زرف | زرف احفظ <صورة|فويس|صوت|فيديو> | زرف ابعت <النوع>",
  elite: "off",
  group: true,
  prv: false,
  lock: "off",
  dev: "on",
};

export default { AstaPlugin, execute };
