import fs from "fs";
import path from "path";
import { getAccountDataDir } from "../../core/account/paths.js";

// Stage 2: moved from ./groups.json (project root, global) to this
// account's data dir.
const GROUPS_FILE = path.join(getAccountDataDir(path.join(process.cwd(), "asta", "data")), "groups.json");

const AstaPlugin = Object.freeze({
  command: "add",
  description: "امر خاص بالـ Owner - يضيف جروب برقم يستخدمه أمر steal",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "on",
  asta: "on"
});

async function execute({ sock, msg, args }) {
  try {
    if (!args[0]) {
      return sock.sendMessage(msg.key.remoteJid, {
        text: "MISUSE ❌"
      });
    }

    const link = args[0];
    const code = link.split("chat.whatsapp.com/")[1];

    if (!code) {
      return sock.sendMessage(msg.key.remoteJid, {
        text: "MISUSE 1 ❌"
      });
    }

    
    const res = await sock.groupGetInviteInfo(code);

    const groupId = res.id;

    
    let groups = {};
    if (fs.existsSync(GROUPS_FILE)) {
      groups = JSON.parse(fs.readFileSync(GROUPS_FILE));
    }

    
    const newIndex = Object.keys(groups).length + 1;

    groups[newIndex] = groupId;

    fs.writeFileSync(GROUPS_FILE, JSON.stringify(groups, null, 2));

    await sock.sendMessage(msg.key.remoteJid, {
      text: `DONE ${newIndex} ✅ - استخدمه بـ: steal ${newIndex}`
    });

  } catch (err) {
    console.error(err);

    await sock.sendMessage(msg.key.remoteJid, {
      text: "ERROR ❌"
    });
  }
}

export { AstaPlugin, execute };