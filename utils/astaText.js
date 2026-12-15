// utils/astaText.js
// Tiny text helpers shared by the ASTA plugins (plain text - Asta's message
// pipeline only reads text, so no interactive buttons/lists are used).
export const ASTA = 'Asta Bot 🩸';

/** box('🎙️ عنوان', ['سطر', '', 'سطر']) -> a small titled block with the ASTA footer. */
export function box(title, lines = []) {
  const body = lines.filter((l) => l !== undefined && l !== null).join('\n');
  return `*${title}*\n\n${body}${body ? '\n' : ''}\n_${ASTA}_`;
}

/** Split long text on line breaks so each WhatsApp message stays under `max` chars. */
export function splitText(text, max = 4000) {
  const parts = [];
  let rest = String(text ?? '');
  while (rest.length > max) {
    let chunk = rest.slice(0, max);
    const nl = chunk.lastIndexOf('\n');
    if (nl > max / 2) chunk = chunk.slice(0, nl);
    parts.push(chunk);
    rest = rest.slice(chunk.length);
  }
  if (rest.length) parts.push(rest);
  return parts;
}

/** The text after the command, from Asta's already-split `args`. */
export const argsText = (args) => (Array.isArray(args) ? args.join(' ').trim() : '');

/** Everything after the command word, straight from the message (keeps line breaks, unlike `args`). */
export function rawArgs(msg) {
  const t = msg?.message?.conversation || msg?.message?.extendedTextMessage?.text ||
    msg?.message?.imageMessage?.caption || msg?.message?.videoMessage?.caption || '';
  return String(t).replace(/^\S+\s*/, '').trim();
}

/** Text of the message being replied to (conversation / extended text / caption). */
export function quotedText(msg) {
  const q = msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  return (q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || q?.videoMessage?.caption || '').trim();
}

/** Normalize Arabic for loose matching (hamza forms, ya/alef-maqsura, tatweel, diacritics). */
export const normAr = (s) => String(s ?? '')
  .replace(/[\u064B-\u065F\u0640]/g, '')
  .replace(/[أإآ]/g, 'ا')
  .replace(/ى/g, 'ي')
  .trim()
  .toLowerCase();

export default { ASTA, box, splitText, argsText, rawArgs, quotedText, normAr };
