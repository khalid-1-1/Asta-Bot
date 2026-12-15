import fs from "fs";
import path from "path";
import permissions from "../../handlers/permissions.js";
import { getPlugins } from "../../handlers/plugins.js";
import { getAccountDataDir } from "../../core/account/paths.js";
import { createSilentRunner, isCancelWord, looksLikeSelection, parseMode, splitSelectionAndMode } from "../../core/silentRun/silentRun.js";

// run: تنفيذ أي أمر جوه الجروبات اللي تختارها.
//   run <الأمر>      يبعتلك في الخاص قايمة مرقّمة بكل الجروبات (الاسم، عدد الأعضاء، حالة البوت، ولينك الجروب لو متاح)
//   run 3,4          ينفّذ الأمر في الجروبين 3 و4 (وكمان 2-5 أو الكل)
//   run الغاء        يلغي الأمر المنتظر
// بعد اختيار الجروبات بيسألك: بصمت / الناتج في الجروب المختار / الناتج في المكان اللي كتبت فيه الأمر.
// ناتج الأمر بيتبعت في الجروب نفسه، وتقرير "اتنفذ في الجروبات كذا" بيوصلك في المكان اللي كتبت فيه الرقم
// (خاص أو جروب). رسالة run نفسها مبتتمسحش. المنطق في core/silentRun/.
// فضلت للمطور فقط (dev: "on") زي ما كانت.
// حالة تفعيل الجروبات (groupStates.json) من بيانات الحساب الحالي
function makeActiveReader(dataDir) {
  const file = path.join(dataDir, "groupStates.json");
  let cache = { mtimeMs: -1, data: {} };
  return (jid) => {
    try {
      const { mtimeMs } = fs.statSync(file);
      if (mtimeMs !== cache.mtimeMs) cache = { mtimeMs, data: JSON.parse(fs.readFileSync(file, "utf8")) || {} };
    } catch { cache = { mtimeMs: -1, data: {} }; }
    return cache.data[jid] === true;
  };
}

// نظام الحماية اختياري: لو مركّب، حارس الأوامر الإدارية وسجل التدقيق بيشتغلوا؛ لو لأ، run بيشتغل عادي.
async function loadProtection() {
  try { return await (await import("../../core/security/index.js")).getProtection(); } catch { return null; }
}

let runner = null;
function getRunner() {
  if (!runner) {
    const dataDir = getAccountDataDir(path.join(process.cwd(), "asta", "data"));
    runner = createSilentRunner({ getPlugins, permissions, getProtection: loadProtection, isGroupActive: makeActiveReader(dataDir), askMode: true });
  }
  return runner;
}

const HELP =
  "📤 *run — تنفيذ أمر في جروبات*\n\n" +
  "1) `{prefix}run <الأمر>` — مثال: `{prefix}run test`\n" +
  "   هيجيلك في الخاص قايمة مرقّمة بكل الجروبات.\n" +
  "2) `{prefix}run 3,4` أو `{prefix}run 2-5` أو `{prefix}run الكل` — بتختار الجروبات، وبعدها بيسألك:\n" +
  "   • 🤫 بصمت: يتنفذ من غير ما يتبعت أي ناتج\n" +
  "   • 📤 الناتج يتبعت في الجروب المختار\n" +
  "   • 📍 الناتج يتبعت هنا (المكان اللي كتبت فيه الأمر، جروب أو خاص)\n" +
  "3) تختصر الخطوة: `{prefix}run 3,4 صمت` أو `{prefix}run 3,4 جروب` أو `{prefix}run 3,4 هنا`\n" +
  "4) `{prefix}run الغاء` — إلغاء.";

async function execute({ sock, msg, args, sender, BIDS, account }) {
  const chatId = msg.key.remoteJid;
  const isGroup = chatId.endsWith("@g.us");
  // القايمة (فيها لينكات الجروبات) بتتبعت للخاص دايمًا؛ أي رد تاني بيرجع في المكان اللي كتبت فيه الأمر
  const privateJid = isGroup ? (sender?.pn || sender?.lid || msg.key.participant) : chatId;
  const replyJid = chatId;
  const senderKey = String(sender?.pn || sender?.lid || msg.key.participant || chatId).split("@")[0].split(":")[0].replace(/\D/g, "");
  const r = getRunner();

  try {
    if (!args.length) return await sock.sendMessage(replyJid, { text: HELP });

    const text = args.join(" ");
    if (isCancelWord(text)) {
      return await sock.sendMessage(replyJid, { text: r.cancel(senderKey) ? "🗑️ تم إلغاء الأمر المنتظر." : "ℹ️ مفيش أمر منتظر." });
    }
    if (r.awaitingMode(senderKey)) {
      const chosen = parseMode(text, { digits: true });
      if (chosen) return await r.execute({ sock, msg, reportJid: replyJid, senderKey, mode: chosen, BIDS, account });
    }
    const { selection, mode } = splitSelectionAndMode(text);
    if (looksLikeSelection(selection)) {
      return await r.execute({ sock, msg, reportJid: replyJid, senderKey, selection, mode, BIDS, account });
    }
    return await r.start({ sock, reportJid: privateJid, senderKey, commandText: text });
  } catch (err) {
    console.log("RUN ERROR:", err?.message || err);
    try { await sock.sendMessage(replyJid, { text: "❌ حصل خطأ" }); } catch { /* ignore */ }
  }
}

export const AstaPlugin = {
  command: ["run"],
  description: "تنفيذ اي أمر جوه اي جروب تختاره (الناتج بيتبعت في الجروب وتقرير بيوصلك)",
  usage: "run <الأمر> ثم run 3,4",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "on",
};

export default { AstaPlugin, execute };
