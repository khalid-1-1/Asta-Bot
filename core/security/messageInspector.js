/**
 * core/security/messageInspector.js
 * -----------------------------------------------------------------------
 * Reads a raw WhatsApp (Baileys) message object and answers the questions
 * the protection system asks, without depending on the library itself:
 *
 *   - what visible text does it carry (body, caption, link preview, poll...)
 *   - does it share contacts (contactMessage / contactsArrayMessage / a
 *     .vcf document / a pasted vCard) and how many
 *   - is it a message we must never moderate (protocol / reaction / key
 *     distribution)
 *
 * Wrapper messages (ephemeral, view-once, edited, document-with-caption)
 * are unwrapped first, so hiding content inside one does not bypass a check.
 * Only the field names Baileys 7 actually emits are read.
 */

const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'botInvokeMessage',
];

const MAX_UNWRAP_DEPTH = 5;

/** Peels wrapper layers and returns the innermost message content object (or null). */
export function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < MAX_UNWRAP_DEPTH; i++) {
    if (!current || typeof current !== 'object') return null;
    const wrapperKey = WRAPPERS.find((k) => current[k]);
    if (!wrapperKey) return current;
    current = current[wrapperKey].message || current[wrapperKey];
  }
  return current;
}

const IGNORED_KINDS = new Set([
  'protocolMessage',
  'reactionMessage',
  'senderKeyDistributionMessage',
  'messageContextInfo',
  'pollUpdateMessage',
  'keepInChatMessage',
]);

/** True for messages that carry no user content to moderate. */
export function isSystemMessage(message) {
  const inner = unwrapMessage(message);
  if (!inner) return true;
  const keys = Object.keys(inner).filter((k) => k !== 'messageContextInfo');
  if (keys.length === 0) return true;
  return keys.every((k) => IGNORED_KINDS.has(k));
}

function pushText(list, value) {
  if (typeof value === 'string' && value.trim()) list.push(value);
}

/**
 * Every piece of user-visible text that could hold a link: the body, media
 * captions, the link preview's matched/canonical URL, poll question+options,
 * interactive/button texts, and group-invite cards (as a chat.whatsapp.com
 * link, because that is what they are).
 */
export function extractTexts(message) {
  const m = unwrapMessage(message);
  const out = [];
  if (!m) return out;

  pushText(out, m.conversation);
  const ext = m.extendedTextMessage;
  if (ext) {
    pushText(out, ext.text);
    pushText(out, ext.matchedText);
    pushText(out, ext.canonicalUrl);
  }
  for (const key of ['imageMessage', 'videoMessage', 'documentMessage', 'audioMessage']) {
    if (m[key]) { pushText(out, m[key].caption); pushText(out, m[key].fileName); }
  }
  for (const key of ['pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3']) {
    const poll = m[key];
    if (poll) {
      pushText(out, poll.name);
      for (const o of poll.options || []) pushText(out, o?.optionName);
    }
  }
  if (m.buttonsMessage) { pushText(out, m.buttonsMessage.contentText); pushText(out, m.buttonsMessage.text); }
  if (m.listMessage) { pushText(out, m.listMessage.description); pushText(out, m.listMessage.title); }
  if (m.templateMessage?.hydratedTemplate) {
    pushText(out, m.templateMessage.hydratedTemplate.hydratedContentText);
  }
  if (m.interactiveMessage?.body) pushText(out, m.interactiveMessage.body.text);
  if (m.locationMessage) { pushText(out, m.locationMessage.url); pushText(out, m.locationMessage.address); }
  if (m.groupInviteMessage?.inviteCode) {
    out.push(`https://chat.whatsapp.com/${String(m.groupInviteMessage.inviteCode).slice(0, 64)}`);
  }
  return out;
}

/** The first text field of the message, used for repeat/duplicate detection. */
export function primaryText(message) {
  const m = unwrapMessage(message);
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  );
}

const VCF_MIME = /^text\/(x-)?v?card/i;

/**
 * Contact sharing detection.
 * @returns {{count:number, kinds:string[]}} count = number of contacts carried (a vCard document counts as 1)
 */
export function detectContacts(message) {
  const m = unwrapMessage(message);
  const res = { count: 0, kinds: [] };
  if (!m) return res;

  if (m.contactMessage) { res.count += 1; res.kinds.push('contactMessage'); }
  if (m.contactsArrayMessage) {
    const n = Array.isArray(m.contactsArrayMessage.contacts) ? m.contactsArrayMessage.contacts.length : 1;
    res.count += Math.max(1, n);
    res.kinds.push('contactsArrayMessage');
  }
  const doc = m.documentMessage;
  if (doc && (VCF_MIME.test(doc.mimetype || '') || /\.vcf$/i.test(doc.fileName || ''))) {
    res.count += 1; res.kinds.push('vcardDocument');
  }
  const text = m.conversation || m.extendedTextMessage?.text || '';
  if (/^\s*BEGIN:VCARD/i.test(text)) {
    const n = (text.match(/BEGIN:VCARD/gi) || []).length;
    res.count += n; res.kinds.push('vcardText');
  }
  return res;
}

/** Lower-cases, strips URLs/spaces/punctuation/diacritics so "Hello!!" and "hello" count as the same text. */
export function normalizeForRepeat(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // Arabic diacritics + tatweel
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .slice(0, 500);
}

export default { unwrapMessage, isSystemMessage, extractTexts, primaryText, detectContacts, normalizeForRepeat };
