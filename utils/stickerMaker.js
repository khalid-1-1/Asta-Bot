/**
 * utils/stickerMaker.js
 * -----------------------------------------------------------------------
 * Turns an image / GIF / video (as raw bytes) into a WhatsApp sticker (WebP, 512x512).
 * Used by plugins/ادوات/sticker.js and plugins/ادوات/stickers-pack.js so both behave the same.
 *
 *  - the input type comes from the BYTES (png / jpeg / gif / webp / mp4 / webm), never from a file name;
 *  - ffmpeg is started with an argument list (never a shell string), in a private temp dir that is ALWAYS
 *    removed, even when something throws; its path is resolved by utils/ffmpeg.js (PATH / Termux / defaults,
 *    FFMPEG_PATH only as an override that must really work);
 *  - the output is shrunk step by step until it fits WhatsApp's limits (static <= 100 KB, animated <= 500 KB);
 *  - a still image falls back to sharp (if installed) when this ffmpeg has no libwebp;
 *  - every failure is a StickerError with a message a user can understand.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFfmpeg as sharedRunFfmpeg, ffmpegHasWebp as sharedHasWebp } from './ffmpeg.js';

export const STICKER = Object.freeze({ side: 512, staticMaxBytes: 100 * 1024, animatedMaxBytes: 500 * 1024, maxSeconds: 10 });

export class StickerError extends Error {
  constructor(code, userText, detail = '') {
    super(userText);
    this.name = 'StickerError';
    this.code = code;
    this.userText = userText;
    this.detail = detail;
  }
}

/** 'png' | 'jpeg' | 'gif' | 'webp' | 'mp4' | 'webm' | null - from the first bytes. */
export function detectInputKind(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length >= 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return 'gif';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') return 'mp4'; // mp4 / mov / 3gp / m4v
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
  return null;
}
const IMAGE_KINDS = new Set(['png', 'jpeg', 'webp']);
const ANIMATED_KINDS = new Set(['gif', 'mp4', 'webm']);

/** { width, height, animated } read from a WebP header, or null when it is not a WebP. */
export function webpInfo(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length < 30 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunk = b.toString('latin1', 12, 16);
  if (chunk === 'VP8X') {
    return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3), animated: (b[20] & 0x02) !== 0 };
  }
  if (chunk === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff, animated: false };
  if (chunk === 'VP8L') {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, animated: false };
  }
  return null;
}

function squareFilter(side, fit) {
  return fit === 'contain'
    ? `format=rgba,scale=${side}:${side}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${side}:${side}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
    : `format=rgba,crop='min(iw,ih)':'min(iw,ih)',scale=${side}:${side}:flags=lanczos`;
}

const STATIC_QUALITIES = [80, 65, 50, 35, 20];
const ANIMATED_PROFILES = [
  { fps: 15, q: 50, side: 512, seconds: 10 },
  { fps: 12, q: 40, side: 512, seconds: 8 },
  { fps: 10, q: 32, side: 448, seconds: 6 },
  { fps: 8, q: 25, side: 384, seconds: 5 },
  { fps: 8, q: 18, side: 320, seconds: 4 },
];

const looksLikeMissingFfmpeg = (e) => e?.code === 'ENOENT' || /غير مثبت|not found|ENOENT/i.test(String(e?.message || ''));

/**
 * @param {Buffer} input
 * @param {{ fit?: 'crop'|'contain', tmpRoot?: string, runFfmpeg?: Function, hasWebp?: Function, loadSharp?: Function, timeoutMs?: number }} [opts]
 * @returns {Promise<{ buffer: Buffer, animated: boolean, kind: string }>}
 */
export async function makeSticker(input, opts = {}) {
  const { fit = 'crop', tmpRoot = os.tmpdir(), runFfmpeg = sharedRunFfmpeg, hasWebp = sharedHasWebp, timeoutMs = 60_000, side = STICKER.side, forceStatic = false } = opts;
  const loadSharp = opts.loadSharp || (async () => (await import('sharp')).default);
  if (!Buffer.isBuffer(input) || input.length === 0) throw new StickerError('EMPTY', '❌ الملف فاضي أو ما نزلش كويس، ابعته تاني.');
  const kind = detectInputKind(input);
  if (!kind) throw new StickerError('UNSUPPORTED', '❌ نوع الملف مش مدعوم. ابعت صورة (JPG/PNG/WebP) أو GIF أو فيديو MP4.');
  const animatedInput = ANIMATED_KINDS.has(kind) && !forceStatic; // forceStatic: use the first frame (pack tray icons)

  let dir = null;
  try {
    fs.mkdirSync(tmpRoot, { recursive: true });
    dir = fs.mkdtempSync(path.join(tmpRoot, 'asta-stk-')); // 0700, private to this process' user
    const inFile = path.join(dir, `in.${kind === 'jpeg' ? 'jpg' : kind}`);
    fs.writeFileSync(inFile, input, { mode: 0o600 });
    const outFile = path.join(dir, 'out.webp');

    const encode = async (args) => {
      try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
      await runFfmpeg(args, { timeoutMs });
      if (!fs.existsSync(outFile)) return null;
      const buf = fs.readFileSync(outFile);
      return buf.length && webpInfo(buf) ? buf : null;
    };

    const webpOk = await hasWebp().catch(() => false);
    let lastError = null;
    let tooBig = false;

    if (!animatedInput) {
      // ---- still image: ffmpeg first, sharp as the fallback ----
      if (!webpOk) {
        try { await runFfmpeg(['-version'], { timeoutMs: 10_000 }); lastError = new Error('ffmpeg has no libwebp'); } catch (e) { lastError = e; }
      }
      if (webpOk) {
        for (const q of STATIC_QUALITIES) {
          try {
            const buf = await encode(['-y', '-i', inFile, '-vf', squareFilter(side, fit), '-frames:v', '1', '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(q), '-compression_level', '6', '-an', '-sn', outFile]);
            if (!buf) { lastError = new Error('ffmpeg produced no output'); break; }
            if (buf.length <= STICKER.staticMaxBytes) return { buffer: buf, animated: false, kind };
            tooBig = true;
          } catch (e) {
            if (looksLikeMissingFfmpeg(e)) { lastError = e; break; }
            lastError = e; break;
          }
        }
      }
      try {
        const sharp = await loadSharp();
        for (const q of STATIC_QUALITIES) {
          const buf = await sharp(input, { animated: false, failOn: 'none' })
            .resize(side, side, fit === 'contain' ? { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } } : { fit: 'cover' })
            .webp({ quality: q }).toBuffer();
          if (buf.length <= STICKER.staticMaxBytes) return { buffer: buf, animated: false, kind };
          tooBig = true;
        }
      } catch (e) {
        if (!lastError) lastError = e;
      }
      if (tooBig) throw new StickerError('TOO_LARGE_OUTPUT', '❌ الصورة معقدة والاستيكر طلع أكبر من 100KB حتى بعد الضغط. جرّب صورة أبسط.');
    } else {
      // ---- GIF / video: animated sticker, ffmpeg only ----
      if (!webpOk) {
        try { await runFfmpeg(['-version'], { timeoutMs: 10_000 }); } catch (e) {
          throw new StickerError('NO_FFMPEG', '❌ ffmpeg مش متثبت على السيرفر. ثبّته (pkg install ffmpeg في Termux / apt install ffmpeg على لينكس / ffmpeg.org على ويندوز).', String(e?.message || e));
        }
        throw new StickerError('NO_WEBP', '❌ ffmpeg على السيرفر ناقصه دعم WebP (libwebp) فمقدرش أعمل استيكر متحرك. ثبّت نسخة كاملة من ffmpeg.');
      }
      for (const p of ANIMATED_PROFILES) {
        try {
          const buf = await encode(['-y', '-t', String(Math.min(p.seconds, STICKER.maxSeconds)), '-i', inFile, '-vf', `${squareFilter(p.side, fit)},fps=${p.fps}`,
            '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(p.q), '-compression_level', '4', '-loop', '0', '-preset', 'default', '-an', '-sn', outFile]);
          if (!buf) { lastError = new Error('ffmpeg produced no output'); break; }
          if (buf.length <= STICKER.animatedMaxBytes) return { buffer: buf, animated: true, kind };
          tooBig = true;
        } catch (e) { lastError = e; break; }
      }
      if (tooBig && !lastError) throw new StickerError('TOO_LARGE_OUTPUT', '❌ الفيديو تقيل والاستيكر طلع أكبر من 500KB حتى بعد الضغط. جرّب مقطع أقصر أو أبسط.');
    }

    if (lastError?.message === 'ffmpeg has no libwebp') throw new StickerError('NO_WEBP', '❌ ffmpeg على السيرفر ناقصه دعم WebP (libwebp) ومكتبة sharp مش متاحة. ثبّت نسخة كاملة من ffmpeg.');
    if (lastError && looksLikeMissingFfmpeg(lastError) && !animatedInput) {
      throw new StickerError('NO_FFMPEG', '❌ ffmpeg مش متثبت على السيرفر ومكتبة sharp كمان مش متاحة، فمقدرش أحوّل. ثبّت ffmpeg.', String(lastError.message || lastError));
    }
    if (lastError && looksLikeMissingFfmpeg(lastError)) {
      throw new StickerError('NO_FFMPEG', '❌ ffmpeg مش متثبت على السيرفر. ثبّته (pkg install ffmpeg في Termux / apt install ffmpeg على لينكس / ffmpeg.org على ويندوز).', String(lastError.message || lastError));
    }
    if (lastError?.killed || lastError?.signal === 'SIGKILL') throw new StickerError('TIMEOUT', '⏱️ التحويل أخد وقت طويل واتلغى. جرّب ملف أقصر.');
    throw new StickerError('CONVERT_FAILED', '❌ الملف تالف أو مش قابل للتحويل. جرّب ملف تاني.', String(lastError?.stderr || lastError?.message || 'conversion failed').slice(-200));
  } finally {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

/**
 * A square JPEG thumbnail (sticker-pack thumbnail): sharp when it is installed, otherwise ffmpeg.
 * Accepts png/jpeg/gif/webp(still)/mp4 bytes; for animated input the first frame is used.
 */
export async function makeJpegThumb(input, { side = 252, tmpRoot = os.tmpdir(), runFfmpeg = sharedRunFfmpeg, loadSharp = async () => (await import('sharp')).default } = {}) {
  if (!Buffer.isBuffer(input) || !input.length) throw new StickerError('EMPTY', '❌ الملف فاضي.');
  const kind = detectInputKind(input);
  if (!kind) throw new StickerError('UNSUPPORTED', '❌ نوع الملف مش مدعوم.');
  try {
    const sharp = await loadSharp();
    return await sharp(input, { animated: false, failOn: 'none' }).resize(side, side, { fit: 'cover' }).jpeg().toBuffer();
  } catch { /* fall back to ffmpeg */ }
  let dir = null;
  try {
    fs.mkdirSync(tmpRoot, { recursive: true });
    dir = fs.mkdtempSync(path.join(tmpRoot, 'asta-thumb-'));
    const inFile = path.join(dir, `in.${kind === 'jpeg' ? 'jpg' : kind}`);
    const outFile = path.join(dir, 'out.jpg');
    fs.writeFileSync(inFile, input, { mode: 0o600 });
    await runFfmpeg(['-y', '-i', inFile, '-vf', `crop='min(iw,ih)':'min(iw,ih)',scale=${side}:${side}`, '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '4', '-an', outFile], { timeoutMs: 30_000 });
    const buf = fs.existsSync(outFile) ? fs.readFileSync(outFile) : null;
    if (!buf?.length) throw new Error('no output');
    return buf;
  } catch (e) {
    throw new StickerError('CONVERT_FAILED', '❌ فشل تجهيز الصورة المصغّرة.', String(e?.message || e).slice(0, 120));
  } finally {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

export default { makeSticker, makeJpegThumb, detectInputKind, webpInfo, StickerError, STICKER, IMAGE_KINDS };
