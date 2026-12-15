import fs from "node:fs";
import path from "node:path";

const DEFAULT_INFO = Object.freeze({ ceiling: "𝑨𝒔𝒕𝒂", name: "𝐀𝐒𝐓𝐀 𝐯𝟒", description: "𝑲𝑼𝑹𝑨𝑴𝑨 𝑽𝑬𝑹", verification: true, media: true });

export function loadAstaInfo(cwd = process.cwd()) {
  let info = { ...DEFAULT_INFO };
  try {
    const content = fs.readFileSync(path.join(cwd, "asta", "config.js"), "utf8");
    const match = content.match(/astaInfo:\s*({[\s\S]*?})(,|$)/);
    if (match) info = { ...info, ...new Function("return " + match[1])() };
  } catch {}
  return info;
}

export function loadChannel(cwd = process.cwd(), env = process.env) {
  let channel = {};
  try {
    const raw = fs.readFileSync(path.join(cwd, "asta", "channel.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") channel = parsed;
  } catch {}
  const pick = (values, valid) => values.map((v) => String(v || "").trim()).find((v) => v && valid(v)) || "";
  return {
    jid: pick([env.ASTA_CHANNEL_JID, channel.jid], (v) => /^[0-9]+@newsletter$/.test(v)),
    name: pick([env.ASTA_CHANNEL_NAME, channel.name], () => true),
    url: pick([env.ASTA_CHANNEL_URL, channel.url], (v) => /^https:\/\/(www\.)?whatsapp\.com\/channel\/[A-Za-z0-9_-]+/.test(v)),
  };
}

let resolveTried = false;

export async function resolveChannelJid(sock, { cwd = process.cwd(), env = process.env, timeoutMs = 4000 } = {}) {
  if (resolveTried || typeof sock?.newsletterMetadata !== "function") return null;
  const channel = loadChannel(cwd, env);
  if (channel.jid || !channel.url) return null;
  const code = channel.url.split("/channel/")[1]?.split(/[/?#]/)[0];
  if (!code) return null;
  resolveTried = true;
  try {
    const meta = await Promise.race([sock.newsletterMetadata("invite", code), new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), timeoutMs))]);
    const jid = String(meta?.id || "");
    if (!/^[0-9]+@newsletter$/.test(jid)) return null;
    const file = path.join(cwd, "asta", "channel.json");
    let saved = {};
    try {
      saved = JSON.parse(fs.readFileSync(file, "utf8")) || {};
    } catch {}
    fs.writeFileSync(file, JSON.stringify({ ...saved, jid, name: saved.name || meta?.name || meta?.thread_metadata?.name?.text || "", url: channel.url }, null, 2));
    return jid;
  } catch {
    resolveTried = false;
    return null;
  }
}

export function buildCard({ cwd = process.cwd(), dataDir = null, env = process.env } = {}) {
  const info = loadAstaInfo(cwd);
  const channel = loadChannel(cwd, env);
  const card = {};

  if (info.media !== false) {
    let thumbnail = null;
    try {
      const own = dataDir ? path.join(dataDir, "image.jpeg") : null;
      const img = own && fs.existsSync(own) ? own : path.join(cwd, "asta", "image.jpeg");
      if (fs.existsSync(img)) thumbnail = fs.readFileSync(img);
    } catch {}
    card.externalAdReply = {
      title: info.name,
      body: info.description,
      mediaType: 1,
      renderLargerThumbnail: true,
      showAdAttribution: true,
      ...(thumbnail ? { thumbnail } : {}),
    };
  }

  if (info.verification === true) {
    card.quoted = {
      key: { fromMe: false, participant: "0@s.whatsapp.net", remoteJid: "0@s.whatsapp.net" },
      message: { conversation: info.ceiling || "" },
    };
  }

  if (channel.jid) {
    card.forwardedNewsletterMessageInfo = { newsletterJid: channel.jid, newsletterName: channel.name || info.name, serverMessageId: -1 };
  }
  if (channel.url) card.cta = { label: "📢 قناة البوت", url: channel.url };

  return Object.keys(card).length ? card : null;
}

export default { loadAstaInfo, loadChannel, buildCard, resolveChannelJid };
