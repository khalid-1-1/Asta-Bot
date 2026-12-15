import { sendGameKeyboard } from "../../core/buttons/index.js";
import { rpsKeyboard } from "../../core/buttons/games.js";
import { idsFromMessage } from "../../core/buttons/ButtonsEngine.js";

const CHOICES = {
  حجر: "🪨", rock: "🪨", r: "🪨",
  ورقة: "📄", paper: "📄", p: "📄",
  مقص: "✂️", scissors: "✂️", s: "✂️",
};
const NAMES = { حجر: "حجر", rock: "حجر", r: "حجر", ورقة: "ورقة", paper: "ورقة", p: "ورقة", مقص: "مقص", scissors: "مقص", s: "مقص" };
const KEYS = ["حجر", "ورقة", "مقص"];
// beats[a] = the choice that a beats
const beats = { حجر: "مقص", ورقة: "حجر", مقص: "ورقة" };

const AstaPlugin = Object.freeze({
  command: ["حجر", "rps"],
  description: "لعبة حجر ورقة مقص ضد البوت",
  usage: "حجر <حجر / ورقة / مقص>",
  elite: "off",
  group: true,
  prv: true,
  lock: "off",
  dev: "off",
});

async function execute({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

  const sub = (args[0] || "").trim().toLowerCase();

  if (!sub) {
    return reply(`❓ اكتب اختيارك: ${AstaPlugin.usage}`);
  }

  const playerChoice = NAMES[sub];
  if (!playerChoice) {
    return reply(`❌ اختيار غير معروف. ${AstaPlugin.usage}`);
  }

  const botChoice = KEYS[Math.floor(Math.random() * KEYS.length)];

  let resultLine;
  if (playerChoice === botChoice) {
    resultLine = "🤝 تعادل!";
  } else if (beats[playerChoice] === botChoice) {
    resultLine = "🎉 كسبت!";
  } else {
    resultLine = "😅 خسرت!";
  }

  const sent = await reply(
    `${CHOICES[playerChoice]} إنت اخترت *${playerChoice}*\n${CHOICES[botChoice]} البوت اختار *${botChoice}*\n\n${resultLine}`
  );
  await sendGameKeyboard(sock, chatId, rpsKeyboard({ owners: idsFromMessage(msg, sock) }));
  return sent;
}

export default { AstaPlugin, execute };
