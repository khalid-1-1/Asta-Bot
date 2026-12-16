import { loadZarfConfig, sendZarfCard } from "../../core/zarf/index.js";

const AstaPlugin = {
    command: "jid",
    description: "جلب رقم المستخدم",
    usage: "jid [منشن | رد | رقم]",
    elite: "off",
    group: false,
    prv: false,
    lock: "off",
    dev: "on"
};

async function execute({ sock, msg, sender }) {
    const targetJid = sender.pn || sender;
    const number = String(targetJid).split("@")[0];

    await sock.sendMessage(msg.key.remoteJid, { text: "+" + number }, { quoted: msg });

    // كارت المطوّر بالزراير (في الخاص بينزل نص عادي تلقائيًا)
    await sendZarfCard({ sock, jid: msg.key.remoteJid, msg, config: loadZarfConfig() });
}

export default { AstaPlugin, execute };
