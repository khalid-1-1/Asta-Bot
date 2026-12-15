import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { fileURLToPath } from "url";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { getAccountDataDir } from "../../core/account/paths.js";
import { rawArgs, normAr } from "../../utils/astaText.js";

const DEFAULT_PLUGINS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_CODE_BYTES = 400 * 1024;
const KEEP_BACKUPS = 10;
const FILE_RE = /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.js$/u;
const CATEGORY_RE = /^[\p{L}\p{N}_-]{1,40}$/u;

const HELP = [
  "📥 *اضف — إضافة أو تحديث ملف أمر من الشات*",
  "",
  "`{prefix}اضف <الفئة> <اسم الملف.js> <الكود>`",
  "مثال:",
  "`{prefix}اضف ادوات search.js",
  "export const AstaPlugin = { ... }",
  "export async function execute() { ... }`",
  "",
  "• ينفع تكتب اسم الملف قبل الفئة.",
  "• ينفع تحط الكود جوه ``` ``` أو تعمل رد على رسالة فيها الكود أو على ملف .js.",
  "• لو الملف موجود بنفس الاسم بيتحدّث، والنسخة القديمة بتتحفظ احتياطي.",
  "• الفئة لازم تكون فولدر موجود، ولو عايز فئة جديدة اكتبها كده: `+اسم_الفئة`",
  "• البوت بيفحص الكود قبل الحفظ، وبيعمل تحديث للأوامر لوحده من غير إعادة تشغيل.",
].join("\n");

export const AstaPlugin = Object.freeze({
  command: ["اضف", "أضف", "اضف_ملف"],
  description: "إضافة أو تحديث ملف أمر داخل فئة من الشات (للمطور فقط)",
  usage: "اضف <الفئة> <اسم الملف.js> <الكود>",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "on",
  asta: "on",
});

export function stripFences(text) {
  const t = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (!t) return "";
  const m = t.match(/^```(?:[\w-]*[ \t]*\n)?([\s\S]*?)\n?```$/);
  const body = (m ? m[1] : t).replace(/^\n+/, "").replace(/\s+$/, "");
  return body ? `${body}\n` : "";
}

export function parseAddArgs(raw) {
  let rest = String(raw ?? "").replace(/\r\n/g, "\n").replace(/^\s+/, "");
  const tokens = [];
  for (let i = 0; i < 2; i++) {
    const m = rest.match(/^(\S+)([\s\S]*)$/);
    if (!m) break;
    tokens.push(m[1]);
    rest = m[2].replace(/^[ \t]*\n?/, "");
  }
  if (!tokens.length) return { error: "usage" };

  const isJs = (t) => /\.js$/i.test(t);
  const jsTokens = tokens.filter(isJs);
  if (jsTokens.length > 1) return { error: "ambiguous" };

  let file = null;
  let categoryToken = null;
  let codeText = rest;

  if (tokens.length === 1) {
    if (isJs(tokens[0])) return { error: "missing_category" };
    categoryToken = tokens[0];
  } else if (jsTokens.length === 1) {
    file = jsTokens[0];
    categoryToken = tokens.find((t) => t !== file);
  } else {
    return { error: "missing_js", tokens };
  }

  let createCategory = false;
  if (categoryToken.startsWith("+")) {
    createCategory = true;
    categoryToken = categoryToken.slice(1);
  }
  return { file, category: categoryToken, createCategory, code: stripFences(codeText) };
}

function listCategories(pluginsDir) {
  try {
    return fs.readdirSync(pluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

export function resolveCategory(pluginsDir, category, createCategory) {
  const dirs = listCategories(pluginsDir);
  if (dirs.includes(category)) return { ok: true, dir: category, created: false };
  const loose = dirs.filter((d) => normAr(d) === normAr(category));
  if (loose.length === 1) return { ok: true, dir: loose[0], created: false };
  if (createCategory) {
    if (!CATEGORY_RE.test(category) || category === "." || category === "..") return { ok: false, error: "bad_category", categories: dirs };
    return { ok: true, dir: category, created: true };
  }
  return { ok: false, error: "unknown_category", categories: dirs };
}

export function checkSyntax(code) {
  return new Promise((resolve) => {
    let dir;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "asta-add-"));
    } catch (e) {
      return resolve({ ok: false, message: "تعذر إنشاء ملف مؤقت لفحص الكود" });
    }
    const file = path.join(dir, "check.mjs");
    const done = (result) => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      resolve(result);
    };
    try {
      fs.writeFileSync(file, code, "utf8");
    } catch {
      return done({ ok: false, message: "تعذر كتابة الملف المؤقت" });
    }
    execFile(process.execPath, ["--check", file], { timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (err, _out, stderr) => {
      if (!err) return done({ ok: true });
      const text = String(stderr || err.message || "")
        .split(file).join("الملف")
        .split("\n")
        .filter((l) => l.trim() && !/^Node\.js v/.test(l.trim()))
        .slice(0, 6)
        .join("\n");
      done({ ok: false, message: text || "خطأ في صياغة الكود" });
    });
  });
}

function pruneBackups(dir, base) {
  try {
    const mine = fs.readdirSync(dir).filter((f) => f.startsWith(`${base}.`) && f.endsWith(".bak")).sort();
    for (const f of mine.slice(0, Math.max(0, mine.length - KEEP_BACKUPS))) fs.rmSync(path.join(dir, f), { force: true });
  } catch {}
}

const stamp = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");

export async function installPlugin({ pluginsDir = DEFAULT_PLUGINS_DIR, backupDir, category, createCategory = false, file, code, now = () => new Date() }) {
  if (!file || !FILE_RE.test(file) || file.includes("..")) return { ok: false, error: "bad_file" };
  if (!String(code ?? "").trim()) return { ok: false, error: "empty_code" };
  if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) return { ok: false, error: "too_big" };
  if (code.includes("\u0000")) return { ok: false, error: "bad_code" };

  const cat = resolveCategory(pluginsDir, category, createCategory);
  if (!cat.ok) return cat;

  const dirPath = path.join(pluginsDir, cat.dir);
  const target = path.join(dirPath, file);
  const rel = path.relative(pluginsDir, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return { ok: false, error: "bad_file" };

  const syntax = await checkSyntax(code);
  if (!syntax.ok) return { ok: false, error: "syntax", message: syntax.message, smartQuotes: /[“”‘’]/.test(code) };

  fs.mkdirSync(dirPath, { recursive: true });
  const replaced = fs.existsSync(target);
  let backupPath = null;
  if (replaced && backupDir) {
    const bdir = path.join(backupDir, cat.dir);
    fs.mkdirSync(bdir, { recursive: true });
    backupPath = path.join(bdir, `${file}.${stamp(now())}.bak`);
    fs.copyFileSync(target, backupPath);
    pruneBackups(bdir, file);
  }

  const tmp = path.join(dirPath, `.${file}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, code, "utf8");
  fs.renameSync(tmp, target);

  return {
    ok: true,
    replaced,
    categoryCreated: cat.created,
    category: cat.dir,
    file,
    target,
    backupPath,
    bytes: Buffer.byteLength(code, "utf8"),
    lines: code.split("\n").length - 1,
  };
}

const samePath = (a, b) => a && b && path.resolve(a) === path.resolve(b);
const sizeText = (bytes) => (bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`);

function errorText(res, parsedFile) {
  switch (res.error) {
    case "bad_file":
      return "❌ اسم الملف غير صالح. لازم ينتهي بـ .js ومن غير مسارات (مثال: search.js).";
    case "empty_code":
      return "❌ مفيش كود. اكتب الكود بعد اسم الملف، أو اعمل رد على رسالة فيها الكود أو على ملف .js.";
    case "too_big":
      return `❌ الكود كبير (الحد ${MAX_CODE_BYTES / 1024}KB).`;
    case "bad_code":
      return "❌ الكود فيه رموز غير صالحة.";
    case "unknown_category": {
      const list = res.categories.length ? `\n\n📁 الفئات الموجودة:\n${res.categories.map((c) => `• ${c}`).join("\n")}` : "";
      return `❌ مفيش فئة بالاسم ده.${list}\n\nلو عايز فئة جديدة اكتبها كده: \`+اسم_الفئة\``;
    }
    case "bad_category":
      return "❌ اسم الفئة غير صالح (حروف وأرقام و _ و - فقط).";
    case "syntax":
      return `❌ في خطأ في الكود، ومحفظتش حاجة${parsedFile ? ` (${parsedFile})` : ""}:\n\n${res.message}${res.smartQuotes ? "\n\n💡 الكود فيه علامات تنصيص منحنية (“ ” ‘ ’) — غالبًا الكيبورد غيّرها. استبدلها بعلامات عادية (\" '). أو ابعت الكود كملف .js واعمل عليه رد." : ""}`;
    default:
      return "❌ حصل خطأ غير متوقع.";
  }
}

export function createAddCommand({
  pluginsDir = DEFAULT_PLUGINS_DIR,
  getBackupDir = () => path.join(getAccountDataDir(path.join(process.cwd(), "asta", "data")), "plugin-backups"),
  loadPluginsApi = () => import("../../handlers/plugins.js"),
  getAudit = async () => {
    try {
      return (await (await import("../../core/security/index.js")).getProtection())?.audit || null;
    } catch {
      return null;
    }
  },
  downloadDocument = async (doc) => {
    const stream = await downloadContentFromMessage(doc, "document");
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > MAX_CODE_BYTES) throw Object.assign(new Error("too_big"), { code: "too_big" });
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  },
} = {}) {
  async function execute({ sock, msg, sender }) {
    const chatId = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

    const parsed = parseAddArgs(rawArgs(msg));
    if (parsed.error === "usage") return reply(HELP);
    if (parsed.error === "ambiguous") return reply("❌ كتبت اسمين ملفات .js. اكتب فئة واحدة واسم ملف واحد.");
    if (parsed.error === "missing_category") return reply("❌ ناقص اسم الفئة.\n\n" + HELP);
    if (parsed.error === "missing_js") return reply("❌ اسم الملف لازم ينتهي بـ .js (مثال: search.js).\n\n" + HELP);

    let { file, code } = parsed;
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;

    if (!code.trim() && quoted) {
      const doc = quoted.documentMessage || quoted.documentWithCaptionMessage?.message?.documentMessage;
      if (doc) {
        try {
          code = stripFences(await downloadDocument(doc));
        } catch (e) {
          return reply(e?.code === "too_big" ? errorText({ error: "too_big" }) : "❌ معرفتش أنزّل الملف المرد عليه.");
        }
        if (!file && /\.js$/i.test(doc.fileName || "")) file = path.basename(doc.fileName);
      } else {
        const text = quoted.conversation || quoted.extendedTextMessage?.text || "";
        code = stripFences(text);
      }
    }

    if (!file) return reply("❌ اكتب اسم الملف (مثال: search.js).\n\n" + HELP);

    let result;
    try {
      result = await installPlugin({ pluginsDir, backupDir: getBackupDir(), category: parsed.category, createCategory: parsed.createCategory, file, code });
    } catch (e) {
      console.error("[اضف]", e);
      return reply("❌ مقدرتش أحفظ الملف: " + String(e?.message || e).slice(0, 200));
    }
    if (!result.ok) return reply(errorText(result, file));

    let commands = [];
    let issues = [];
    try {
      const api = await loadPluginsApi();
      await api.loadPlugins();
      const plugins = api.getPlugins();
      commands = Object.entries(plugins).filter(([, h]) => samePath(h?.filePath, result.target)).map(([k]) => k);
      issues = (api.getPluginIssues?.() || []).filter((i) => String(i).includes(file)).slice(0, 3);
    } catch (e) {
      issues = [`فشل تحديث الأوامر: ${String(e?.message || e).slice(0, 150)}`];
    }

    try {
      const audit = await getAudit();
      audit?.log?.({ type: "plugin_add", group: chatId, actor: sender?.pn || sender?.lid || msg.key.participant, action: `${result.category}/${result.file}`, result: result.replaced ? "replaced" : "added" });
    } catch {}

    const lines = [
      `✅ تم ${result.replaced ? "تحديث" : "إضافة"} الملف`,
      `📁 الفئة: ${result.category}${result.categoryCreated ? " (فئة جديدة)" : ""}`,
      `📄 الملف: ${result.file} (${result.lines} سطر · ${sizeText(result.bytes)})`,
    ];
    if (commands.length) lines.push(`⚙️ الأوامر: ${commands.join("، ")}`);
    else lines.push("⚠️ الملف اتحفظ بس مسجّلش أي أمر. اتأكد إن فيه `execute` وإن `AstaPlugin` مكتوب صح.");
    if (result.replaced && result.backupPath) lines.push("🗂️ النسخة القديمة اتحفظت احتياطي.");
    if (issues.length) lines.push("", "⚠️ ملاحظات:", ...issues.map((i) => `• ${String(i).replace(/\s+/g, " ").slice(0, 200)}`));
    return reply(lines.join("\n"));
  }

  return { execute };
}

export const { execute } = createAddCommand();

export default { AstaPlugin, execute };
