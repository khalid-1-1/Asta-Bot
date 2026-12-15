// handlers/passiveHooks.js
// ---------------------------------------------------------------------------
// handleSingleMessage() بيرجّع بدري لأي رسالة مش بتبدأ بالبريفكس، فالإضافة اللي محتاجة "تسمع" رسائل
// عادية (زي الفويسات اللي بتتبعت بعد .دمج_صوت) عمرها ما كانت هتشوفها. الوحدة دي بتغطي الفجوة دي بشكل
// إضافي بحت:
//   - إضافة تعرّف `onMessage` جوه AstaPlugin بتستلم الرسائل اللي مش أوامر وفيها صوت
//     (audioMessage / documentMessage / ملفوفة في ephemeral أو viewOnce أو documentWithCaption)؛
//   - مفيش أي تأثير على باقي الإضافات: الهوك بيراقب وبس، ومبيرجّعش حاجة ومبيوقفش مسار الرسالة؛
//   - نفس بوابات الأوامر: مش بتشتغل لو البوت متوقف، أو الجروب مش مفعّل، أو الإضافة معطّلة من الداشبورد؛
//   - النداء على onMessage متزامن (مش بيستنى نتيجته)، فاللي قبل أول await جوه الإضافة بيتنفّذ بنفس
//     ترتيب وصول الرسائل، ومعالجة مقطع بطيء مبتعطّلش طابور الرسائل.
// ---------------------------------------------------------------------------

const CARRIER_KEYS = [
  "audioMessage",
  "documentMessage",
  "documentWithCaptionMessage",
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
];

/** فحص رخيص قبل أي شغل تاني: هل ممكن تكون الرسالة فيها صوت؟ (الإضافة بتتأكد بدقة بعد كده) */
export function looksLikeAudioCarrier(message) {
  if (!message || typeof message !== "object") return false;
  return CARRIER_KEYS.some((k) => message[k]);
}

/**
 * @param {object} deps
 * @param {() => Record<string, object>} deps.getPlugins   command -> handler (the live map)
 * @param {(command: string) => boolean} deps.isCommandDisabled
 * @param {(chatId: string) => boolean} deps.isGroupActive  group switched ON for the bot
 * @param {(sock, msg, chatId, isGroup) => ({BIDS, sender}|null)} deps.buildContext
 * @param {object} [deps.account]
 * @param {(...a) => void} [deps.log]
 */
export function createPassiveDispatcher({ getPlugins, isCommandDisabled, isGroupActive, buildContext, account, log = console.error }) {
  // قائمة الـ handlers اللي عندها onMessage، متخزنة لكل نسخة من خريطة الإضافات (بتتبدل مع كل Reload).
  const cache = new WeakMap();

  function passiveHandlers(plugins) {
    let list = cache.get(plugins);
    if (!list) {
      list = [...new Set(Object.values(plugins || {}))].filter((h) => typeof h?.onMessage === "function");
      cache.set(plugins, list);
    }
    return list;
  }

  /** @returns {number} how many hooks were invoked */
  return function dispatchPassiveHooks(sock, msg, { chatId, isGroup }) {
    if (!looksLikeAudioCarrier(msg?.message)) return 0;
    const handlers = passiveHandlers(getPlugins());
    if (!handlers.length) return 0;
    if (isGroup && !isGroupActive(chatId)) return 0;

    const ctx = buildContext(sock, msg, chatId, isGroup);
    if (!ctx) return 0;

    let called = 0;
    for (const handler of handlers) {
      const command = Array.isArray(handler.command) ? handler.command.find((c) => typeof c === "string") : handler.command;
      if (command && isCommandDisabled(command)) continue;
      called++;
      try {
        const result = handler.onMessage({ sock, msg, BIDS: ctx.BIDS, sender: ctx.sender, account });
        if (result && typeof result.catch === "function") {
          result.catch((e) => log(`[PASSIVE] ${command || "plugin"}:`, e?.message || e));
        }
      } catch (e) {
        log(`[PASSIVE] ${command || "plugin"}:`, e?.message || e);
      }
    }
    return called;
  };
}

export function createTextDispatcher({ getPlugins, isCommandDisabled, isGroupActive, buildContext, account, log = console.error }) {
  const cache = new WeakMap();

  function textHandlers(plugins) {
    let list = cache.get(plugins);
    if (!list) {
      list = [...new Set(Object.values(plugins || {}))].filter((h) => typeof h?.onText === "function" && typeof h?.claimsText === "function");
      cache.set(plugins, list);
    }
    return list;
  }

  /** @returns {boolean} true when a plugin took the message (it must not continue as a command) */
  return function dispatchTextHooks(sock, msg, { chatId, isGroup, text, prefix = "" }) {
    const raw = String(text || "");
    const clean = raw.trim();
    if (!clean) return false;
    const plugins = getPlugins();
    const handlers = textHandlers(plugins);
    if (!handlers.length) return false;
    if (isGroup && !isGroupActive(chatId)) return false;
    if (prefix) {
      if (raw.startsWith(prefix)) return false;
    } else if (plugins[clean.split(/\s+/)[0].toLowerCase()]) {
      return false;
    }

    const ctx = buildContext(sock, msg, chatId, isGroup);
    if (!ctx) return false;

    for (const handler of handlers) {
      const command = Array.isArray(handler.command) ? handler.command.find((c) => typeof c === "string") : handler.command;
      if (command && isCommandDisabled(command)) continue;
      const payload = { sock, msg, chatId, isGroup, text: clean, BIDS: ctx.BIDS, sender: ctx.sender, account };
      let claimed = false;
      try {
        claimed = Boolean(handler.claimsText(payload));
      } catch (e) {
        log(`[TEXT] ${command || "plugin"}:`, e?.message || e);
      }
      if (!claimed) continue;
      try {
        const result = handler.onText(payload);
        if (result && typeof result.catch === "function") {
          result.catch((e) => log(`[TEXT] ${command || "plugin"}:`, e?.message || e));
        }
      } catch (e) {
        log(`[TEXT] ${command || "plugin"}:`, e?.message || e);
      }
      return true;
    }
    return false;
  };
}

export default { createPassiveDispatcher, createTextDispatcher, looksLikeAudioCarrier };
