import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { runFfmpeg as sharedRunFfmpeg } from './ffmpeg.js';
import { StickerError } from './stickerMaker.js';

export const AUDIO_STICKER = Object.freeze({ maxSeconds: 10, pendingTtlMs: 10 * 60_000, maxPending: 200 });

const NO_AUDIO_PATTERN = /matches no streams|does not contain any stream|Stream map/i;
const MISSING_FFMPEG_PATTERN = /غير مثبت|not found|ENOENT/i;

export function parseDurationSeconds(text) {
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(text || ''));
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

async function probeDuration(file, runFfmpeg) {
  try {
    const result = await runFfmpeg(['-hide_banner', '-i', file], { timeoutMs: 15_000 });
    return parseDurationSeconds(`${result?.stderr || ''}${result?.stdout || ''}`);
  } catch (e) {
    return parseDurationSeconds(e?.stderr);
  }
}

export async function extractAudioM4a(input, { maxSeconds = AUDIO_STICKER.maxSeconds, tmpRoot = os.tmpdir(), runFfmpeg = sharedRunFfmpeg, timeoutMs = 60_000 } = {}) {
  if (!Buffer.isBuffer(input) || input.length === 0) throw new StickerError('EMPTY', '❌ الملف فاضي أو ما نزلش كويس، ابعته تاني.');
  let dir = null;
  try {
    fs.mkdirSync(tmpRoot, { recursive: true });
    dir = fs.mkdtempSync(path.join(tmpRoot, 'asta-astk-'));
    const inFile = path.join(dir, 'in.bin');
    const outFile = path.join(dir, 'out.m4a');
    fs.writeFileSync(inFile, input, { mode: 0o600 });
    try {
      await runFfmpeg(['-y', '-i', inFile, '-map', '0:a:0', '-vn', '-sn', '-t', String(maxSeconds), '-c:a', 'aac', '-b:a', '96k', '-ar', '44100', '-ac', '2', outFile], { timeoutMs });
    } catch (e) {
      const text = `${e?.stderr || ''} ${e?.message || ''}`;
      if (NO_AUDIO_PATTERN.test(text)) throw new StickerError('NO_AUDIO', '❌ الملف ده مفيهوش صوت.');
      if (e?.killed || e?.signal === 'SIGKILL') throw new StickerError('TIMEOUT', '⏱️ استخراج الصوت أخد وقت طويل واتلغى. جرّب ملف أقصر.');
      if (e?.code === 'ENOENT' || MISSING_FFMPEG_PATTERN.test(String(e?.message || ''))) throw new StickerError('NO_FFMPEG', '❌ ffmpeg مش متثبت على السيرفر، فمقدرش أستخرج الصوت.', String(e?.message || e));
      throw new StickerError('AUDIO_FAILED', '❌ الصوت تالف أو مش قابل للتحويل. جرّب ملف تاني.', text.slice(-200));
    }
    if (!fs.existsSync(outFile)) throw new StickerError('AUDIO_FAILED', '❌ فشل استخراج الصوت.');
    const buffer = fs.readFileSync(outFile);
    if (!buffer.length) throw new StickerError('AUDIO_FAILED', '❌ فشل استخراج الصوت.');
    const measured = await probeDuration(outFile, runFfmpeg);
    const seconds = Math.min(Math.max(Math.round(measured || maxSeconds), 1), maxSeconds);
    return { buffer, seconds };
  } finally {
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
    }
  }
}

export function createPendingStore({ ttlMs = AUDIO_STICKER.pendingTtlMs, max = AUDIO_STICKER.maxPending, now = () => Date.now() } = {}) {
  const map = new Map();

  function sweep() {
    const t = now();
    for (const [key, entry] of map) {
      if (t - entry.at > ttlMs) map.delete(key);
    }
    while (map.size > max) map.delete(map.keys().next().value);
  }

  return {
    get(key) {
      sweep();
      const entry = map.get(key);
      return entry ? entry.state : null;
    },
    set(key, state) {
      map.delete(key);
      map.set(key, { state, at: now() });
      sweep();
    },
    delete(key) {
      map.delete(key);
    },
    size() {
      sweep();
      return map.size;
    },
  };
}

const PATCH_MARK = Symbol.for('asta.audioSticker.patched');

function wrapEncode(type, field, tag, schema) {
  if (!type || !schema || typeof type.encode !== 'function') return;
  const original = type.encode;
  type.encode = function encode(message, writer) {
    const base = original.call(this, message, writer);
    if (!message || !message[field]) return base;
    return schema.encode(message[field], base.uint32(tag).fork()).ldelim();
  };
}

export function patchProto(proto) {
  const M = proto?.Message;
  if (!M || M[PATCH_MARK]) return false;
  wrapEncode(M, 'audioStickerMessage', 1074, M.FutureProofMessage);
  wrapEncode(M.StickerMessage, 'audioMessage', 210, M.AudioMessage);
  Object.defineProperty(M, PATCH_MARK, { value: true });
  return true;
}

export async function sendAudioSticker(sock, jid, { sticker, audio, seconds }, { loadBaileys = () => import('@whiskeysockets/baileys') } = {}) {
  const { prepareWAMessageMedia, proto } = await loadBaileys();
  patchProto(proto);
  const upload = sock.waUploadToServer;
  const preparedAudio = await prepareWAMessageMedia({ audio, mimetype: 'audio/mp4', ptt: false, seconds }, { upload });
  const preparedSticker = await prepareWAMessageMedia({ sticker, isAnimated: true }, { upload });
  const payload = {
    ...preparedSticker,
    stickerMessage: {
      ...preparedSticker.stickerMessage,
      height: preparedSticker.stickerMessage?.height || 512,
      width: preparedSticker.stickerMessage?.width || 512,
      isAnimated: true,
      audioMessage: preparedAudio.audioMessage,
    },
    messageContextInfo: { messageSecret: randomBytes(32) },
  };
  await sock.relayMessage(jid, payload, {});
}

export default { AUDIO_STICKER, parseDurationSeconds, extractAudioM4a, createPendingStore, patchProto, sendAudioSticker };
