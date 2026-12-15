import fs from "fs";
import path from "path";
import { getAccountAuthDir } from "../../core/account/paths.js";
import { rawArgs } from "../../utils/astaText.js";

export const AstaPlugin = Object.freeze({
  command: ["ليد", "lid", "رقم_ليد"],
  description: "تحويل LID (مثل 123@lid أو رابط wa.me/…@lid) إلى رقم الهاتف الحقيقي (للمطور فقط)",
  usage: "ليد <الـ lid أو الرابط> | ليد (بالرد أو المنشن)",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "on",
  asta: "on",
});

const MAX_ITEMS = 10;

const HELP = [
  "🔎 *ليد — تحويل LID إلى رقم*",
  "",
  "• `{prefix}ليد 000000000000000@lid`",
  "• `{prefix}ليد https://wa.me/000000000000000@lid`",
  "• `{prefix}ليد` بالرد على رسالة الشخص أو منشنه (في جروب)",
  "• ينفع تكتب أكتر من واحد (لحد 10)",
  "",
  "البحث بيتم في خريطة واتساب اللي البوت شايفها، وبيانات الجروبات، وملفات الجلسة.",
].join("\n");

const digitsOnly = (value) => String(value ?? "").split("@")[0].split(":")[0].replace(/\D/g, "");

export function extractLids(text) {
  const raw = String(text ?? "").replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  const found = [];
  for (const match of raw.matchAll(/(\d{5,})(?::\d+)?@lid/gi)) found.push({ lid: match[1], explicit: true });
  if (!found.length) {
    for (const match of raw.matchAll(/(?<![\d])(\d{8,20})(?![\d])/g)) found.push({ lid: match[1], explicit: false });
  }
  const seen = new Set();
  return found.filter((f) => (seen.has(f.lid) ? false : (seen.add(f.lid), true)));
}

export function readLidMappingFile(authDir, lid) {
  const candidates = [`lid-mapping-${lid}_reverse.json`, `lid-mapping-${lid}-reverse.json`];
  for (const name of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(authDir, name), "utf8"));
      const value = typeof raw === "object" && raw !== null ? raw.pn ?? raw.value ?? raw.user : raw;
      const digits = digitsOnly(value);
      if (digits.length >= 8 && digits.length <= 15) return digits;
    } catch {}
  }
  return null;
}

async function fromMappingStore(sock, lid) {
  const repo = sock?.signalRepository;
  const jid = `${lid}@lid`;
  const fn = repo?.lidMapping?.getPNForLID?.bind(repo.lidMapping) || repo?.getPNForLID?.bind(repo);
  if (!fn) return null;
  try {
    const pn = await fn(jid);
    const digits = digitsOnly(pn);
    return digits.length >= 8 && digits.length <= 15 ? digits : null;
  } catch {
    return null;
  }
}

function pnFromParticipant(p, lid) {
  const forms = [p?.id, p?.lid, p?.phoneNumber, p?.jid, p?.pn].filter(Boolean).map(String);
  if (!forms.some((f) => digitsOnly(f) === lid)) return null;
  for (const f of forms) {
    if (f.endsWith("@s.whatsapp.net")) {
      const digits = digitsOnly(f);
      if (digits && digits !== lid) return digits;
    }
  }
  return null;
}

async function fromGroups(sock, lid, chatId) {
  const scan = (participants) => {
    for (const p of participants || []) {
      const pn = pnFromParticipant(p, lid);
      if (pn) return pn;
    }
    return null;
  };
  if (chatId && chatId.endsWith("@g.us") && typeof sock?.groupMetadata === "function") {
    try {
      const hit = scan((await sock.groupMetadata(chatId))?.participants);
      if (hit) return hit;
    } catch {}
  }
  if (typeof sock?.groupFetchAllParticipating === "function") {
    try {
      const all = await sock.groupFetchAllParticipating();
      for (const meta of Object.values(all || {})) {
        const hit = scan(meta?.participants);
        if (hit) return hit;
      }
    } catch {}
  }
  return null;
}

export function createLidCommand({
  getAuthDir = () => getAccountAuthDir(path.join(process.cwd(), "accounts", "default", "auth")),
} = {}) {
  async function resolveLid(sock, lid, chatId) {
    const viaStore = await fromMappingStore(sock, lid);
    if (viaStore) return { pn: viaStore, source: "خريطة واتساب" };
    const viaGroups = await fromGroups(sock, lid, chatId);
    if (viaGroups) return { pn: viaGroups, source: "بيانات الجروبات" };
    const viaFile = readLidMappingFile(getAuthDir(), lid);
    if (viaFile) return { pn: viaFile, source: "ملفات الجلسة" };
    return null;
  }

  async function execute({ sock, msg }) {
    const chatId = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

    const ctx = msg.message?.extendedTextMessage?.contextInfo;
    let items = extractLids(rawArgs(msg));
    if (!items.length) {
      const extra = [...(Array.isArray(ctx?.mentionedJid) ? ctx.mentionedJid : []), ctx?.participant].filter(Boolean).map(String);
      items = extractLids(extra.filter((j) => j.includes("@lid")).join(" "));
    }
    if (!items.length) return reply(HELP);
    if (items.length > MAX_ITEMS) items = items.slice(0, MAX_ITEMS);

    const lines = ["🔎 *نتيجة البحث*", ""];
    let found = 0;
    for (const item of items) {
      const result = await resolveLid(sock, item.lid, chatId);
      if (result) {
        found++;
        lines.push(`🆔 ${item.lid}@lid`, `📞 *+${result.pn}*`, `🔗 https://wa.me/${result.pn}`, `📚 المصدر: ${result.source}`, "");
      } else {
        lines.push(`🆔 ${item.lid}${item.explicit ? "@lid" : ""}`, "❌ مش لاقي رقم ليه", "");
      }
    }
    if (found < items.length) {
      lines.push("💡 واتساب مش دايمًا بيكشف الرقم. جرّب ترد على رسالة الشخص ده أو تمنشنه في جروب فيه البوت وبعدها اكتب `{prefix}ليد` تاني، فالبوت وقتها بيشوف رقمه.");
    }
    return reply(lines.join("\n").trim());
  }

  return { execute, resolveLid };
}

export const { execute } = createLidCommand();

export default { AstaPlugin, execute };