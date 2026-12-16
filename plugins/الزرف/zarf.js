import fs from "node:fs";
import { jidDecode } from "@whiskeysockets/baileys";
import permissions from "../../handlers/permissions.js";
import {
  loadZarfConfig,
  zarfGroupPicturePath,
  sendZarfCard,
} from "../../core/zarf/index.js";

async function safeSendMessage(sock, jid, message, options = {}) {
  try {
    await sock.sendMessage(jid, message, options);
  } catch (err) {
    if (err?.data === 429) await sock.sendMessage(jid, message, options);
  }
}

async function execute({ sock, msg }) {
  const jid = msg.key.remoteJid;
  const botJid = (jidDecode(sock.user.id)?.user || sock.user.id.split("@")[0]) + "@s.whatsapp.net";
  const config = loadZarfConfig();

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

    // صورة الجروب: نفس صورة البوت.
    if (config.media.status === "on") {
      const imagePath = zarfGroupPicturePath();
      if (imagePath) await sock.updateProfilePicture(jid, fs.readFileSync(imagePath)).catch(() => {});
    }

    // كارت المطوّر الكامل كمنشن جماعي، وهو آخر حاجة بتتبعت في الأمر.
    await sendZarfCard({ sock, jid, msg, config });
  } catch (err) {
    console.error(err);
  }
}

export const AstaPlugin = {
  command: "زرف",
  description: "امر غني عن التعريف",
  usage: "زرف",
  elite: "off",
  group: true,
  prv: false,
  lock: "off",
  dev: "on",
};

export default { AstaPlugin, execute };
