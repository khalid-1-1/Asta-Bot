import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { resolveDataDir } from "../dashboard/lib/data-dir.js";

const GROUP_RE = /^\d{5,}(-\d+)?@g\.us$/;

export function getDevGroupJid() {
  const jid = String(process.env.DEV_GROUP_JID || "").trim();
  return GROUP_RE.test(jid) ? jid : "";
}

const eventsDir = (dataDir) => path.join(dataDir || resolveDataDir(), "dev-events");

export function notifyDevGroup(text, { dataDir } = {}) {
  try {
    const dir = eventsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    const name = `${Date.now()}_${crypto.randomBytes(4).toString("hex")}.json`;
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ text: String(text).slice(0, 2000) }), { mode: 0o600 });
    return true;
  } catch (err) {
    console.error("[DevGroup] queue failed:", err?.message || err);
    return false;
  }
}

export async function flushDevEvents(sock, group, { dataDir } = {}) {
  const dir = eventsDir(dataDir);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().slice(0, 10);
  } catch {
    return 0;
  }
  let sent = 0;
  for (const f of files) {
    const file = path.join(dir, f);
    try {
      const { text } = JSON.parse(fs.readFileSync(file, "utf8"));
      await sock.sendMessage(group, { text });
      fs.unlinkSync(file);
      sent += 1;
    } catch {
      break;
    }
  }
  return sent;
}
