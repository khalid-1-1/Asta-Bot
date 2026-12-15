import permissions from "../../handlers/permissions.js";

const digitsOf = id => String(id ?? "").split("@")[0].split(":")[0].replace(/\D/g, "");

async function execute({ sock, msg, args }) {

    const chatId = msg.key.remoteJid;

    const react = async (emoji) => {
        if (chatId.endsWith("@g.us")) {
            return sock.sendMessage(chatId,{
                react:{ text: emoji, key: msg.key }
            });
        }
    };

    try {

        if (!chatId.endsWith("@g.us")) {
            return await react("❌");
        }

        const quoted = msg.message?.extendedTextMessage?.contextInfo;

        

        if (!quoted || !quoted.stanzaId || !quoted.participant) {
            return await react("❌");
        }

        // Who may delete what:
        //  - anyone allowed to use the command may delete THEIR OWN message (and when the bot
        //    itself types "حذف" on its own message, that message is deleted too);
        //  - the bot's messages can be deleted by the Developer only;
        //  - someone else's message follows the rank rule (permissions.canPunish): Developer may
        //    delete anyone's, Owner anyone below Owner, Elite plain Users only.
        const senderIds = [msg.sender?.pn, msg.sender?.lid, msg.key?.participant, msg.key?.participantAlt]
            .map(digitsOf).filter(Boolean);
        const botIds = [sock.user?.id, sock.user?.lid, sock.user?.jid].map(digitsOf).filter(Boolean);
        const authorDigits = digitsOf(quoted.participant);
        const isBotMessage = botIds.includes(authorDigits);
        const isOwnMessage = msg.key?.fromMe === true
            ? isBotMessage
            : senderIds.includes(authorDigits);
        const senderLevel = await permissions.getSenderLevel({ sock, msg });
        const isDeveloper = senderLevel >= permissions.LEVELS.DEVELOPER;

        if (isBotMessage) {
            if (!isOwnMessage && !isDeveloper) return await react("🚫");
        } else if (!isOwnMessage) {
            const verdict = await permissions.canPunish({ sock, msg, targetId: quoted.participant, senderLevel });
            if (!verdict.allowed) return await react("🚫");
        }

        await sock.sendMessage(chatId,{
            delete:{
                remoteJid: chatId,
                fromMe: isBotMessage,
                id: quoted.stanzaId,
                participant: quoted.participant
            }
        });

        await sock.sendMessage(chatId,{
            delete:{
                remoteJid: chatId,
                fromMe: msg.key.fromMe,
                id: msg.key.id,
                participant: msg.key.participant || chatId
            }
        });

        await react("✅");

    } catch (err){

        console.log("Delete Error:",err);
        await react("❌");

    }

}

export const AstaPlugin = {
    command: ["حذف"],
    description: "حذف رسالة عند الرد عليها",
    elite: "off",
  requiredLevel: "elite",
    group: true,
    prv: false,
    lock: "off",
  dev: "off",
};

export default { AstaPlugin, execute };