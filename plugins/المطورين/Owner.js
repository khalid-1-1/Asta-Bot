import { sendDeveloperCard } from "../../core/developers/index.js";

const AstaPlugin = Object.freeze({
  command: "المطور",
  description: "عرض معلومات المطور",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  asta: "on"
});

// الكارت نفسه جاي من core/developers: نفس البيانات ونفس المنشن ونفس الزراير
// اللي أوامر الزرف بتبعتها، عشان مفيش نسختين تفرّقوا عن بعض.
async function execute({ sock, msg }) {
  const from = msg.key.remoteJid;

  try {
    await sendDeveloperCard({ sock, chatId: from, quoted: msg });
  } catch (error) {
    console.error("❌ خطأ:", error);
    await sock.sendMessage(from, {
      text: `❌ حصل خطأ:\n${error.message}`
    }, { quoted: msg });
  }
}

export default {
  AstaPlugin,
  execute
};
