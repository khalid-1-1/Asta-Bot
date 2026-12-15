import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { splitText, normAr } from "../../utils/astaText.js";

const DEFAULT_PLUGINS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_SEND_AT_ONCE = 10;
const MAX_TEXT_BYTES = 200 * 1024;

export const AstaPlugin = Object.freeze({
  command: ["هات", "هات_ملف"],
  description: "عرض ملفات أوامر البوت مرقّمة وإرسال أي ملف في الشات (للمطور فقط)",
  usage: "هات | هات 3 | هات اسم_الملف | هات 3 نص",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "on",
  asta: "on",
});

const HELP = [
  "📂 *هات — ملفات أوامر البوت*",
  "",
  "• `{prefix}هات` — قايمة كل الملفات مرقّمة بترتيب تحميلها في البوت",
  "• `{prefix}هات 3` — يبعتلك الملف رقم 3",
  "• `{prefix}هات 3,5,8` أو `{prefix}هات 3-6` — أكتر من ملف (لحد 10)",
  "• `{prefix}هات اسم_الملف` أو `{prefix}هات اسم_الأمر` أو `{prefix}هات الفئة/الملف`",
  "• زوّد كلمة `نص` في الآخر لو عايزه كرسالة نصية بدل ملف: `{prefix}هات 3 نص`",
].join("\n");

export function walkPluginFiles(dir) {
  const out = [];
  let list;
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const item of list) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) out.push(...walkPluginFiles(full));
    else if (item.isFile() && item.name.endsWith(".js")) out.push(full);
  }
  return out;
}

const samePath = (a, b) => a && b && path.resolve(a) === path.resolve(b);

export function listPluginFiles(pluginsDir, loadedPlugins = {}) {
  const entries = Object.entries(loadedPlugins || {});
  return walkPluginFiles(pluginsDir).map((full, i) => {
    const rel = path.relative(pluginsDir, full);
    const parts = rel.split(path.sep);
    let size = 0;
    try {
      size = fs.statSync(full).size;
    } catch {}
    return {
      index: i + 1,
      full,
      rel: parts.join("/"),
      category: parts.length > 1 ? parts[0] : "عام",
      file: path.basename(full),
      size,
      commands: [...new Set(entries.filter(([, h]) => samePath(h?.filePath, full)).map(([k]) => k))],
    };
  });
}

const sizeText = (bytes) => (bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`);

export function formatList(files) {
  if (!files.length) return "📭 مفيش ملفات أوامر.";
  const lines = [`📂 *ملفات أوامر البوت (${files.length})*`, "بالترتيب اللي بتتحمّل بيه. اكتب `{prefix}هات <رقم>` لأي ملف.", ""];
  let category = null;
  for (const f of files) {
    if (f.category !== category) {
      category = f.category;
      lines.push("", `📁 *${category}*`);
    }
    const cmds = f.commands.length ? ` ← ${f.commands.slice(0, 3).join("، ")}${f.commands.length > 3 ? "…" : ""}` : " ⚠️";
    lines.push(`${f.index}. ${f.file}${cmds}`);
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

export function parseIndexes(text, max) {
  const cleaned = String(text).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).trim();
  if (!/^[\d\s,،\-–]+$/.test(cleaned) || !/\d/.test(cleaned)) return null;
  const set = new Set();
  for (const part of cleaned.split(/[\s,،]+/).filter(Boolean)) {
    const range = part.match(/^(\d+)[-–](\d+)$/);
    if (range) {
      let a = Number(range[1]);
      let b = Number(range[2]);
      if (a > b) [a, b] = [b, a];
      if (b - a > 50) return { error: "range" };
      for (let n = a; n <= b; n++) set.add(n);
    } else if (/^\d+$/.test(part)) {
      set.add(Number(part));
    } else {
      return null;
    }
  }
  const list = [...set];
  const bad = list.filter((n) => n < 1 || n > max);
  if (bad.length) return { error: "out_of_range", bad };
  return { indexes: list };
}

export function findByName(files, query) {
  const clean = String(query).trim();
  const q = normAr(clean).replace(/\.js$/i, "");
  if (!q) return [];
  const exact = files.filter((f) => {
    const name = normAr(f.file).replace(/\.js$/i, "");
    return name === q || normAr(f.rel).replace(/\.js$/i, "") === q || f.commands.some((c) => normAr(c) === q);
  });
  if (exact.length) return exact;
  return files.filter((f) => normAr(f.rel).includes(q) || f.commands.some((c) => normAr(c).includes(q)));
}

export function createGetCommand({
  pluginsDir = DEFAULT_PLUGINS_DIR,
  getLoaded = async () => (await import("../../handlers/plugins.js")).getPlugins(),
  readFile = (full) => fs.readFileSync(full),
} = {}) {
  async function execute({ sock, msg, args }) {
    const chatId = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

    let loaded = {};
    try {
      loaded = await getLoaded();
    } catch {}
    const files = listPluginFiles(pluginsDir, loaded);

    const rest = (args || []).map(String);
    const asText = rest.some((a) => normAr(a) === "نص" || normAr(a) === "text");
    const query = rest.filter((a) => !(normAr(a) === "نص" || normAr(a) === "text")).join(" ").trim();

    if (!query) {
      for (const part of splitText(formatList(files), 3800)) await reply(part);
      return;
    }
    if (normAr(query) === "مساعدة" || normAr(query) === "help") return reply(HELP);

    let chosen;
    const parsed = parseIndexes(query, files.length);
    if (parsed?.error === "out_of_range") return reply(`❌ رقم غير موجود: ${parsed.bad.join("، ")} (الملفات من 1 لـ ${files.length}).`);
    if (parsed?.error === "range") return reply("❌ المدى كبير. الحد الأقصى 10 ملفات في المرة.");
    if (parsed?.indexes) {
      chosen = parsed.indexes.map((n) => files[n - 1]);
    } else {
      const matches = findByName(files, query);
      if (!matches.length) return reply(`❌ مفيش ملف أو أمر بالاسم "${query}". اكتب \`{prefix}هات\` لعرض القايمة.`);
      if (matches.length > 1) {
        const list = matches.slice(0, 15).map((f) => `${f.index}. ${f.rel}${f.commands.length ? ` ← ${f.commands.slice(0, 2).join("، ")}` : ""}`).join("\n");
        return reply(`🔎 لقيت ${matches.length} ملفات، اختار بالرقم:\n\n${list}\n\nمثال: \`{prefix}هات ${matches[0].index}\``);
      }
      chosen = matches;
    }

    if (chosen.length > MAX_SEND_AT_ONCE) return reply(`❌ الحد الأقصى ${MAX_SEND_AT_ONCE} ملفات في المرة.`);

    let sentCount = 0;
    for (const f of chosen) {
      let buffer;
      try {
        buffer = readFile(f.full);
      } catch (e) {
        await reply(`❌ معرفتش أقرا ${f.rel}: ${String(e?.message || e).slice(0, 120)}`);
        continue;
      }
      const caption = `📄 ${f.rel} (${sizeText(f.size)})${f.commands.length ? `\n⚙️ ${f.commands.join("، ")}` : ""}`;
      if (asText) {
        if (buffer.length > MAX_TEXT_BYTES) {
          await reply(`❌ ${f.rel} كبير على الإرسال كنص (${sizeText(buffer.length)}). ابعتهولك كملف: \`{prefix}هات ${f.index}\``);
          continue;
        }
        await reply(caption);
        for (const part of splitText(buffer.toString("utf8"), 3500)) await reply("```\n" + part + "\n```");
      } else {
        await sock.sendMessage(chatId, { document: buffer, mimetype: "text/javascript", fileName: f.file, caption }, { quoted: msg });
      }
      sentCount++;
    }
    return sentCount;
  }

  return { execute };
}

export const { execute } = createGetCommand();

export default { AstaPlugin, execute };
