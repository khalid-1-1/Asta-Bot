import { createReport, ReportError, isValidContact } from "../../dashboard/lib/reports-store.js";
import { openView } from "../../core/buttons/view.js";

const AstaPlugin = {
  command: ["بلاغ", "report"],
  description: "إرسال بلاغ عن مشكلة في البوت للمطور مع طريقة للتواصل",
  usage: "بلاغ <المشكلة> | <طريقة التواصل>",
  group: false,
  prv: false,
  elite: "off",
  lock: "off",
  dev: "off",
  asta: "on",
};

const RECENT = new Map();
const DRAFTS = new Map();
const WINDOW_MS = 60 * 60 * 1000;
const DRAFT_MS = 5 * 60 * 1000;
const MAX_PER_WINDOW = 5;

function allowed(key) {
  const now = Date.now();
  const list = (RECENT.get(key) || []).filter((t) => now - t < WINDOW_MS);
  const ok = list.length < MAX_PER_WINDOW;
  if (ok) list.push(now);
  RECENT.set(key, list);
  return ok;
}

const CONTACT_HELP = "اكتب طريقة نتواصل بيها معاك: رقم موبايل، أو يوزر تليجرام (@name)، أو إيميل، أو لينك.";

async function execute({ sock, msg, args, sender }) {
  const chat = msg.key.remoteJid;
  const reply = (text) => sock.sendMessage(chat, { text }, { quoted: msg });
  const number = String(sender?.pn || msg.key.participant || chat || "").split("@")[0].split(":")[0];
  const key = `${chat}:${number}`;
  const input = (args || []).join(" ").trim();

  const ask = async (text) => {
    try {
      const { getButtonsEngine, isButtonsEnabled } = await import("../../core/buttons/index.js");
      const { idsFromMessage } = await import("../../core/buttons/ButtonsEngine.js");
      if (isButtonsEnabled()) getButtonsEngine().setPending({ chatId: chat, ids: idsFromMessage(msg, sock), command: "بلاغ" });
    } catch {}
    return reply(`✍️ ${text}\n\nللإلغاء اكتب: *إلغاء*`);
  };

  const send = async (message, contact) => {
    if (!allowed(number || chat)) return reply("⏳ بعتّ بلاغات كتير في الساعة دي. جرّب تاني بعد شوية.");
    try {
      const report = createReport({ type: "bug", source: "whatsapp", message, contact, senderNumber: number, accountId: process.env.ASTA_ACCOUNT_ID || "" });
      DRAFTS.delete(key);
      return reply(`✅ *وصل بلاغك للمطور.*\nرقم البلاغ: \`${report.id}\``);
    } catch (e) {
      if (e instanceof ReportError && e.code === "inbox_full") return reply("⚠️ صندوق البلاغات ممتلئ حالياً. حاول تاني بعد شوية.");
      return reply("❌ معرفتش أبعت البلاغ دلوقتي. حاول تاني بعد شوية.");
    }
  };

  const review = async (message, contact) => {
    const once = (fn) => ({ t: "run", fn: async ({ session, engine }) => { await engine.closeSession(sock, session); await fn(); } });
    const shown = await openView({ sock, msg, build: async () => ({
      title: "📩 مراجعة البلاغ",
      body: `*المشكلة:* ${message}\n*التواصل:* ${contact}`,
      buttons: [
        { label: "📨 إرسال", action: once(() => send(message, contact)) },
        { label: "✏️ تعديل", action: once(() => { DRAFTS.delete(key); return ask("اكتب المشكلة من جديد."); }) },
        { label: "✖ إلغاء", action: once(() => { DRAFTS.delete(key); return reply("✅ تم إلغاء البلاغ."); }) },
      ],
    }) }).catch(() => false);
    if (!shown) return send(message, contact);
  };

  const draft = DRAFTS.get(key);
  if (msg.__astaButton && draft && Date.now() - draft.at < DRAFT_MS) {
    if (!isValidContact(input)) return ask(`طريقة التواصل مش واضحة. ${CONTACT_HELP}`);
    return review(draft.message, input);
  }
  DRAFTS.delete(key);

  if (!input) return ask("*بلاغ للمطور*\nاكتب المشكلة: الأمر اللي حصلت فيه وإيه اللي حصل.");

  const [message, contact = ""] = input.split("|").map((s) => s.trim());
  if (message.length < 5) return ask("اكتب وصف أطول شوية للمشكلة (5 حروف على الأقل).");
  if (isValidContact(contact)) return review(message, contact);
  DRAFTS.set(key, { message, at: Date.now() });
  if (DRAFTS.size > 500) DRAFTS.delete(DRAFTS.keys().next().value);
  return ask(`${CONTACT_HELP}\nالبلاغ مش هيتبعت من غيرها.`);
}

export default { AstaPlugin, execute };
