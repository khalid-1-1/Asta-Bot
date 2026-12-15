import permissions from "../../handlers/permissions.js";
import { identityOf } from "../../handlers/identity.js";

export const AstaPlugin = {
    command: "طرد",
    description: "طرد (إزالة) عضو محدد من المجموعة بصمت (للنخبة فما فوق - الأعلى رتبة يطرد الأقل).",
    elite: "on",
    group: true, 
    prv: false,
    lock: "off",
    dev: "off",
};

export default {
    AstaPlugin,
    async execute({ sock, msg, args, BIDS, sender }) {
        try {
            const chat = msg.key.remoteJid;
            

            const ctx = msg.message?.extendedTextMessage?.contextInfo;
            const mentioned = ctx?.mentionedJid?.[0]; 
            const replied = ctx?.participant; 
            
            let targetJID;

            if (mentioned) {
                targetJID = mentioned;
            } else if (replied) {
                targetJID = replied;
            } else if (args[0]) {
                
                const number = args[0].replace(/[^0-9]/g, "");
                if (number.length > 0) {
                    targetJID = number + "@s.whatsapp.net";
                }
            }

            if (!targetJID) {

                return;
            }


            const pure = targetJID.split('@')[0];
            const cleanJID = pure + "@s.whatsapp.net";


            const groupMetadata = await sock.groupMetadata(chat);
            

            const participant = groupMetadata.participants.find(p =>
                identityOf(p.id, p.lid, p.phoneNumber, p.jid).digits.has(pure) || p.id === cleanJID
            );

            if (!participant) {
               
                 return sock.sendMessage(chat, { text: "❌ العضو غير موجود في المجموعة." }, { quoted: msg });
            }

            // Rank rule (permissions.canPunish): the sender must outrank the target; nobody kicks
            // themselves, an equal/higher rank, or the bot's own account.
            const verdict = await permissions.canPunish({ sock, msg, targetId: participant.id, chatId: chat });
            if (!verdict.allowed) {
                return sock.sendMessage(chat, { react: { text: "🚫", key: msg.key } });
            }

            await sock.groupParticipantsUpdate(chat, [participant.id], "remove");

        } catch (err) {
            console.error("❌ خطأ أثناء تنفيذ أمر الطرد الصامت (طرد):", err);

            if (String(err).includes('401') || String(err).includes('not a group admin')) {
                console.log("⚠️ البوت ليس مشرفاً لطرد العضو.");
            }
        }
    }
};
