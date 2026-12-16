import fs from "node:fs";
import { jidDecode } from "@whiskeysockets/baileys";
import chalk from "chalk";


import { addKicked } from "../../asta/dataUtils.js"; 
import permissions from "../../handlers/permissions.js";
import {
  loadZarfConfig,
  resolveZarfMediaPath,
  readZarfMedia,
  zarfMediaMessage,
  sendZarfCard,
} from "../../core/zarf/index.js";


const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getIdType = (id) => {
    if (!id || typeof id !== 'string') return "Unknown";
    if (id.includes("@lid")) return "LID (Hash)";
    if (id.includes("@s.whatsapp.net")) return "JID (Phone)";
    return "Unknown";
};

const normalizeJID = (jid) => {
    if (!jid || typeof jid !== 'string') return "";
    let clean = jid.split(':')[0];
    if (clean.includes('@lid')) return clean;
    return clean.includes('@s.whatsapp.net') ? clean : `${clean}@s.whatsapp.net`;
};


function logAction(chatId, incomingID, expectedID, input, status, reason = "") {
    console.log(chalk.gray("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"));
    console.log(chalk.red.bold(`🚫 KICK CONFIRMATION [${chatId.split('@')[0]}]`));
    console.log(chalk.gray("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"));
    console.log(chalk.cyan(`📥 Sender Raw: `) + incomingID);
    console.log(chalk.cyan(`🔍 ID Type:    `) + getIdType(incomingID));
    

    if (normalizeJID(incomingID) === normalizeJID(expectedID)) {
        console.log(chalk.green(`👤 Identity:   `) + `MATCHED (Owner)`);
    } else {
        console.log(chalk.yellow(`👤 Identity:   `) + "DIFFERENT USER (Allowed)");
    }

    if (input) console.log(chalk.blue(`📝 Input:      `) + input);

    if (status === "SUCCESS") {
        console.log(chalk.bgGreen.black(` ✅ STATUS: CONFIRMED `));
    } else {
        console.log(chalk.bgRed.white(` ❌ STATUS: REJECTED `) + ` (${reason})`);
    }
    console.log(chalk.gray("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n"));
}

async function safeSendMessage(sock, jid, message, options = {}) {
  try {
    return await sock.sendMessage(jid, message, options);
  } catch (err) {
    if (err?.data === 429) {
      await sleep(1000);
      return await sock.sendMessage(jid, message, options);
    }
    throw err;
  }
}


async function execute({ sock, msg, sender }) {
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


    // اسم/وصف الجروب: التحديث بيتبعت بس لو القيمة مختلفة عن اللي موجودة.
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
END:VCARD`
            }
          ]
        }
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


    // كارت المطوّر الكامل كمنشن جماعي، وبيتبعت في آخر الأمر بعد الطرد أو الإلغاء
    // عشان ميبقاش فيه أي رسالة تانية بعديه.
    const sendCard = async () => {
      try {
        const cardSent = await sendZarfCard({ sock, jid, msg, config });
        if (!cardSent && config.finalMessage.status === "on" && config.finalMessage.text) {
          await safeSendMessage(sock, jid, { text: config.finalMessage.text });
        }
      } catch (err) {
        console.error("[ZARF] card failed:", err?.message || err);
      }
    };

    const performMassKick = async () => {
        const toRemove = [];
        for (const p of members) {
             if (p.id === botJid) continue;

             if (permissions.isProtectedTarget(p.id)) continue;
             const elite = await sock.isElite({ sock, id: p.id });
             if (!elite) toRemove.push(p.id);
        }

        if (toRemove.length > 0) {
            await sleep(500);

            try {

                await sock.groupParticipantsUpdate(jid, toRemove, "remove");


                try {
                    const total = addKicked(toRemove); 
                    console.log(chalk.magenta.bold(`[ASTA COUNTER] Added ${toRemove.length} kills. Total Unique: ${total}`));
                } catch (dataErr) {
                    console.error("Error saving kick stats (DataUtils):", dataErr);
                }

            } catch (kickErr) {

                console.error("Failed to kick participants:", kickErr);
                console.log(chalk.red.bold(`[ASTA ERROR] Kick failed. Stats NOT updated.`));
                
            }
        } else {
            console.log(chalk.yellow.bold(`[ASTA] No members to kick.`));
        }
    };


    const groupOwner = meta.owner || meta.subjectOwner;
    const isFounderPresent = members.some(m => m.id === groupOwner);

    if (isFounderPresent) {
        
        
        console.log(chalk.green.bold(`[Asta Finish] Founder Present. Kicking immediately.`));
        await performMassKick();
        await sendCard();

    } else {

        console.log(chalk.yellow.bold(`[Asta Finish] Founder MISSING. Waiting for confirmation from ANYONE...`));
        
        const warnMsg = await safeSendMessage(sock, jid, { 
            text: "⚠️ *مؤسس المجموعة غير موجود! هل أنت متأكد من التصفية؟*\nأي شخص يمكنه كتابة *kick* خلال 10 ثواني للتنفيذ." 
        });

        let confirmed = false;
        let timeoutId;
        
        const listener = async ({ messages }) => {
            const m = messages[0];
            if (!m.message || m.key.remoteJid !== jid) return;
            
            let incomingRaw = m.key.participant || m.key.remoteJid;
            if (m.key.fromMe) incomingRaw = sock.user.id.split(':')[0] + "@s.whatsapp.net";

            if (!incomingRaw) return; 

            const txt = (m.message.conversation || m.message.extendedTextMessage?.text || "").trim();
            if (!txt) return;

            if (txt === "kick") {
                confirmed = true;
                clearTimeout(timeoutId);
                sock.ev.off("messages.upsert", listener); 
                
                logAction(jid, incomingRaw, sender, txt, "SUCCESS", "Confirmed by user");

                await sock.sendMessage(jid, { react: { text: "✅", key: warnMsg.key } }).catch(() => {});
                
                
                await performMassKick(); 
                await sendCard();
            } 
        };

        sock.ev.on("messages.upsert", listener);

        
        timeoutId = setTimeout(async () => {
            if (!confirmed) {
                sock.ev.off("messages.upsert", listener);
                console.log(chalk.red.bold(`[Asta Finish] Timeout. Kick Cancelled.`));
                await sock.sendMessage(jid, { react: { text: "❌", key: warnMsg.key } }).catch(() => {});
                await safeSendMessage(sock, jid, { text: "⏳ *تم إلغاء الطرد بسبب انتهاء الوقت.*" });
                await sendCard();
            }
        }, 10000);
    }

  } catch (err) { console.error(err); }
}

export const AstaPlugin = {
  command: "kickall",
  description: "انهاء المجموعة بالكامل و مسموح لأي شخص بتأكيد الطرد",
  elite: "off", 
  group: true, 
  prv: false, 
  lock: "off",
  dev: "on"
};

export default { AstaPlugin, execute };
