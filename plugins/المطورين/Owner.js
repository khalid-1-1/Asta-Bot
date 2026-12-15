import fs from "node:fs";
import path from "node:path";
import { buildCard as buildCardInfo, loadChannel } from "../../core/buttons/card.js";
import { createTransport } from "../../core/buttons/transport.js";

const DEFAULT_SITE = "https://khalid-hisham.vercel.app/";

// Developers come from the Developer Center list (dashboard/data/developers.json), so a developer added
// or edited there shows up here with a real @mention.
function readDevelopers() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), "dashboard", "data", "developers.json"), "utf8"));
    return (Array.isArray(raw?.developers) ? raw.developers : []).filter((d) => d && (d.name || d.alias));
  } catch {
    return [];
  }
}

function siteFrom(devs) {
  for (const d of devs) {
    const hit = (d.links || []).find((l) => /portfolio|website|site|موقع/i.test(String(l?.label || "")) && /^https?:\/\//i.test(String(l?.url || "")));
    if (hit) return hit.url;
  }
  return DEFAULT_SITE;
}

function dashboardUrl() {
  const raw = String(process.env.PUBLIC_URL || "").trim();
  if (!raw) return "";
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

// The card: title, the developers (real @mentions) and the "not a bot" notice.
function buildCard(devs) {
  const mentions = [];
  const people = [];
  for (const d of devs) {
    const digits = String(d.whatsapp || "").replace(/\D/g, "");
    const head = [`• *${d.name || d.alias}*`, d.alias && d.name ? `• ${d.alias}` : ""].filter(Boolean).join(" ");
    people.push(digits ? `${head}\n  @${digits}` : head);
    if (digits) mentions.push(`${digits}@s.whatsapp.net`);
  }
  const text = [
    "📌 𝕎𝕖𝕝𝕔𝕠𝕞𝕖 𝕥𝕠 『 𝐀𝐒𝐓𝐀 』 𝔹𝕠𝕥 🩸",
    ...(people.length ? ["👥 *مطورين البوت*\n" + people.join("\n\n")] : []),
    "╔═════════════════╗\n║ ⚠️ This number isn't\n║ a bot. Don't send\n║ commands or\n║ you will be blocked.\n╚═════════════════╝",
  ].join("\n\n");
  return { text, mentions };
}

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

async function execute({ sock, msg }) {
  const from = msg.key.remoteJid;

  try {
    const devs = readDevelopers();
    const { text, mentions } = buildCard(devs);

    // Buttons: personal site, bot channel and dashboard link. If the chat cannot show native buttons the
    // same info is sent as a normal message (the channel header is added to every command reply).
    const channel = loadChannel();
    const ctas = [
      { label: "🌐 موقعي الشخصي", url: siteFrom(devs) },
      ...(channel.url ? [{ label: "📢 قناة البوت", url: channel.url }] : []),
      ...(dashboardUrl() ? [{ label: "🖥️ لوحة التحكم", url: dashboardUrl() }] : []),
    ];
    try {
      await createTransport().sendNative(sock, from, { text, footer: "Asta", ctas, mentions, card: buildCardInfo() }, { quoted: msg });
    } catch (err) {
      const links = ctas.map((c) => `${c.label}: ${c.url}`).join("\n");
      await sock.sendMessage(from, { text: `${text}\n\n${links}`, mentions }, { quoted: msg });
    }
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