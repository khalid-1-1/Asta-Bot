const NATIVE_BIZ_NODES = [
  {
    tag: "biz",
    attrs: {},
    content: [
      {
        tag: "interactive",
        attrs: { type: "native_flow", v: "1" },
        content: [{ tag: "native_flow", attrs: { v: "9", name: "mixed" } }],
      },
    ],
  },
];

const PRIVATE_BOT_NODE = { tag: "bot", attrs: { biz_bot: "1" }, content: undefined };

function unwrap(message) {
  let m = message;
  for (let i = 0; i < 4 && m; i++) {
    const inner =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.viewOnceMessageV2Extension?.message ||
      m.documentWithCaptionMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m || null;
}

export function extractPress(message) {
  const m = unwrap(message);
  if (!m || typeof m !== "object") return null;

  const interactive = m.interactiveResponseMessage;
  if (interactive) {
    const quotedId = interactive.contextInfo?.stanzaId || null;
    const raw = interactive.nativeFlowResponseMessage?.paramsJson;
    if (typeof raw === "string" && raw.length < 4096) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.id === "string") return { id: parsed.id, quotedId, via: "native" };
      } catch {
        return null;
      }
    }
    return null;
  }

  const list = m.listResponseMessage;
  if (list) {
    const id = list.singleSelectReply?.selectedRowId;
    if (typeof id === "string") return { id, quotedId: list.contextInfo?.stanzaId || null, via: "list" };
    return null;
  }

  const button = m.buttonsResponseMessage;
  if (button) {
    const id = button.selectedButtonId;
    if (typeof id === "string") return { id, quotedId: button.contextInfo?.stanzaId || null, via: "buttons" };
    return null;
  }

  const template = m.templateButtonReplyMessage;
  if (template) {
    const id = template.selectedId;
    if (typeof id === "string") return { id, quotedId: template.contextInfo?.stanzaId || null, via: "template" };
    return null;
  }

  return null;
}

export function createTransport({ loadBaileys, defaultMode } = {}) {
  const loader = loadBaileys || (() => import("@whiskeysockets/baileys"));
  const envMode = String(defaultMode || process.env.ASTA_BUTTONS_MODE || "native").toLowerCase();
  const baseMode = envMode === "text" ? "text" : "native";
  const chatModes = new Map();

  function modeFor(chatId) {
    if (!String(chatId).endsWith("@g.us")) return "text";
    return chatModes.get(chatId) || baseMode;
  }

  function setMode(chatId, mode) {
    if (mode === "native" || mode === "text") chatModes.set(chatId, mode);
  }

  function forceText(chatId) {
    chatModes.set(chatId, "text");
  }

  function clearMode(chatId) {
    chatModes.delete(chatId);
  }

  async function sendNative(sock, chatId, view, { quoted } = {}) {
    if (!String(chatId).endsWith("@g.us")) throw new Error("private_chat_text_only");
    const { generateWAMessageFromContent, proto } = await loader();
    const buttons = [];

    for (const q of view.quick || []) {
      buttons.push({
        name: "quick_reply",
        buttonParamsJson: JSON.stringify({ display_text: q.label, id: q.id }),
      });
    }

    if (view.list && view.list.sections.some((s) => s.rows.length)) {
      buttons.push({
        name: "single_select",
        buttonParamsJson: JSON.stringify({
          title: view.list.title,
          sections: view.list.sections
            .filter((s) => s.rows.length)
            .map((s) => ({
              title: s.title,
              highlight_label: "",
              rows: s.rows.map((r) => ({ header: "", title: r.label, description: r.description || "", id: r.id })),
            })),
        }),
      });
    }

    // One link button (view.cta) or several (view.ctas) - e.g. the developer card.
    const ctas = [...(Array.isArray(view.ctas) ? view.ctas : []), ...(view.cta?.url ? [view.cta] : [])].filter((c) => c?.url && c?.label);
    if (view.copy?.code) {
      buttons.push({
        name: "cta_copy",
        buttonParamsJson: JSON.stringify({ display_text: view.copy.label, copy_code: view.copy.code }),
      });
    }
    for (const c of ctas) {
      buttons.push({
        name: "cta_url",
        buttonParamsJson: JSON.stringify({ display_text: c.label, url: c.url, merchant_url: c.url }),
      });
    }

    if (!buttons.length) throw new Error("no_buttons");

    const card = view.card || null;
    const contextInfo = {};
    if (Array.isArray(view.mentions) && view.mentions.length) contextInfo.mentionedJid = view.mentions;
    if (card?.externalAdReply) contextInfo.externalAdReply = card.externalAdReply;
    if (card?.forwardedNewsletterMessageInfo) {
      contextInfo.isForwarded = true;
      contextInfo.forwardingScore = 1;
      contextInfo.forwardedNewsletterMessageInfo = card.forwardedNewsletterMessageInfo;
    }
    const q = card?.quoted || quoted;
    if (q?.key && q.message) {
      contextInfo.stanzaId = q.key.id || `ASTA_${Date.now()}`;
      contextInfo.participant = q.key.participant || q.key.remoteJid;
      contextInfo.quotedMessage = q.message;
    }

    const content = {
      viewOnceMessage: {
        message: {
          messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
          interactiveMessage: proto.Message.InteractiveMessage.create({
            body: { text: view.text },
            footer: { text: view.footer || "" },
            header: { title: "", subtitle: "", hasMediaAttachment: false },
            nativeFlowMessage: { buttons, messageParamsJson: "" },
            ...(Object.keys(contextInfo).length ? { contextInfo } : {}),
          }),
        },
      },
    };

    const full = generateWAMessageFromContent(chatId, content, { userJid: sock.user?.id });
    const isGroup = String(chatId).endsWith("@g.us");
    const additionalNodes = isGroup ? NATIVE_BIZ_NODES : [...NATIVE_BIZ_NODES, PRIVATE_BOT_NODE];
    await sock.relayMessage(chatId, full.message, { messageId: full.key.id, additionalNodes });
    return full;
  }

  async function sendText(sock, chatId, text, { quoted } = {}) {
    return sock.sendMessage(chatId, { text }, quoted ? { quoted } : {});
  }

  async function remove(sock, chatId, key) {
    if (!key) return false;
    try {
      await sock.sendMessage(chatId, { delete: key });
      return true;
    } catch {
      return false;
    }
  }

  return { modeFor, setMode, forceText, clearMode, sendNative, sendText, remove };
}

export default { extractPress, createTransport };
