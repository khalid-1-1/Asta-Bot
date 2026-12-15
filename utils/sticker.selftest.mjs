/**
 * utils/sticker.selftest.mjs - the "ستيكر" command and utils/stickerMaker.js.
 * REAL: ffmpeg (inputs are generated with ffmpeg itself), the WebP files produced are parsed and measured,
 *       the plugin's execute(). FAKE: the WhatsApp socket and the media download.
 * Without ffmpeg the real-conversion tests are reported as SKIP.
 * Run: node utils/sticker.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { makeSticker, detectInputKind, webpInfo, StickerError, STICKER } from './stickerMaker.js';
import { resolveFfmpegBinary, ffmpegHasWebp } from './ffmpeg.js';
import { createStickerCommand, findMedia, LIMITS } from '../plugins/ادوات/sticker.js';

let passed = 0; let failed = 0; let skipped = 0;
const queue = [];
const test = (name, fn, needsFfmpeg = false) => queue.push([name, fn, needsFfmpeg]);
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asta-stk-test-'));
const HAVE_FFMPEG = (() => { try { execFileSync(resolveFfmpegBinary(), ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const HAVE_WEBP = HAVE_FFMPEG && await ffmpegHasWebp();

const work = scratch();
function gen(name, args) { const f = path.join(work, name); execFileSync(resolveFfmpegBinary(), ['-y', '-v', 'error', ...args, f]); return fs.readFileSync(f); }
let PNG; let JPG; let WIDE; let GIF; let MP4; let NOISE;
if (HAVE_WEBP) {
  PNG = gen('a.png', ['-f', 'lavfi', '-i', 'testsrc=size=640x360', '-frames:v', '1']);
  JPG = gen('a.jpg', ['-f', 'lavfi', '-i', 'testsrc2=size=300x500', '-frames:v', '1']);
  WIDE = gen('wide.png', ['-f', 'lavfi', '-i', 'color=c=red:size=800x200', '-frames:v', '1']);
  GIF = gen('a.gif', ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '2']);
  MP4 = gen('a.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=480x360:rate=25', '-t', '3', '-pix_fmt', 'yuv420p', '-c:v', 'libx264']);
  NOISE = gen('noise.png', ['-f', 'lavfi', '-i', 'nullsrc=size=1600x1600,geq=random(1)*255:random(2)*255:random(3)*255', '-frames:v', '1']);
}

// ------------------------------------------------------------ pure helpers
test('input type is read from the bytes (png/jpeg/gif/webp/mp4/webm) and junk is null', () => {
  assert.strictEqual(detectInputKind(Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n')])), 'png');
  assert.strictEqual(detectInputKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
  assert.strictEqual(detectInputKind(Buffer.from('GIF89a....')), 'gif');
  assert.strictEqual(detectInputKind(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])), 'webp');
  assert.strictEqual(detectInputKind(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(8)])), 'mp4');
  assert.strictEqual(detectInputKind(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0])), 'webm');
  for (const junk of [Buffer.from('hello world, not media'), Buffer.alloc(0), Buffer.from('<html></html>'), null]) assert.strictEqual(detectInputKind(junk), null);
});

test('media is found in the replied-to message, the command message itself (caption), wrapped view-once/ephemeral, and documents', () => {
  const img = { imageMessage: { mimetype: 'image/jpeg' } };
  const vid = { videoMessage: { gifPlayback: true } };
  const ctx = (q) => ({ extendedTextMessage: { text: '.ستيكر', contextInfo: { quotedMessage: q } } });
  assert.strictEqual(findMedia({ message: ctx(img) }).type, 'image');
  assert.strictEqual(findMedia({ message: ctx(vid) }).isVideo, true);
  assert.strictEqual(findMedia({ message: { imageMessage: { caption: '.ستيكر' } } }).type, 'image', 'caption on the image itself');
  assert.strictEqual(findMedia({ message: ctx({ viewOnceMessageV2: { message: img } }) }).type, 'image');
  assert.strictEqual(findMedia({ message: { ephemeralMessage: { message: ctx({ ephemeralMessage: { message: vid } }) } } }).isVideo, true);
  const doc = findMedia({ message: ctx({ documentMessage: { mimetype: 'image/gif' } }) });
  assert.deepStrictEqual([doc.type, doc.isVideo], ['document', true]);
  assert.strictEqual(findMedia({ message: ctx({ documentMessage: { mimetype: 'application/pdf' } }) }).node, undefined);
  assert.strictEqual(findMedia({ message: ctx({ stickerMessage: {} }) }).sticker, true);
  assert.strictEqual(findMedia({ message: { conversation: 'hi' } }).node, undefined);
  assert.ok(webpInfo(Buffer.alloc(10)) === null);
});

// ------------------------------------------------------------ real conversions
const mkTmp = () => { const d = scratch(); return d; };
const checkWebp = (buf, { animated, max }) => {
  const info = webpInfo(buf);
  assert.ok(info, 'valid WebP'); assert.strictEqual(info.animated, animated, 'animated flag');
  assert.ok(info.width <= STICKER.side && info.height <= STICKER.side && Math.max(info.width, info.height) >= 320, `size ${info.width}x${info.height}`);
  assert.ok(buf.length > 0 && buf.length <= max, `bytes ${buf.length} <= ${max}`);
  return info;
};
test('REAL: PNG and JPEG -> static 512x512 WebP within 100KB; temp dir removed', async () => {
  for (const input of [PNG, JPG]) {
    const tmp = mkTmp();
    const r = await makeSticker(input, { tmpRoot: tmp });
    const info = checkWebp(r.buffer, { animated: false, max: STICKER.staticMaxBytes });
    assert.deepStrictEqual([info.width, info.height], [512, 512], 'cropped to a full square');
    assert.deepStrictEqual(fs.readdirSync(tmp), [], 'no temp files left');
  }
}, true);
test('REAL: "contain" keeps the whole picture (512x512 canvas with transparent padding)', async () => {
  const r = await makeSticker(WIDE, { fit: 'contain', tmpRoot: mkTmp() });
  const info = checkWebp(r.buffer, { animated: false, max: STICKER.staticMaxBytes });
  assert.deepStrictEqual([info.width, info.height], [512, 512]);
}, true);
test('REAL: GIF and MP4 -> animated WebP within 500KB', async () => {
  for (const input of [GIF, MP4]) {
    const tmp = mkTmp();
    const r = await makeSticker(input, { tmpRoot: tmp });
    assert.strictEqual(r.animated, true);
    checkWebp(r.buffer, { animated: true, max: STICKER.animatedMaxBytes });
    assert.deepStrictEqual(fs.readdirSync(tmp), []);
  }
}, true);
test('REAL: a hard-to-compress image is squeezed under the limit or refused with a clear message (never an oversized sticker)', async () => {
  try {
    const r = await makeSticker(NOISE, { tmpRoot: mkTmp() });
    assert.ok(r.buffer.length <= STICKER.staticMaxBytes);
  } catch (e) { assert.ok(e instanceof StickerError && e.code === 'TOO_LARGE_OUTPUT', String(e)); }
}, true);
test('REAL: empty, junk, truncated and corrupt files give understandable errors and leave no temp files', async () => {
  const cases = [[Buffer.alloc(0), 'EMPTY'], [Buffer.from('this is plain text, not media at all'), 'UNSUPPORTED'], [PNG.subarray(0, 40), 'CONVERT_FAILED'],
    [Buffer.concat([PNG.subarray(0, 60), Buffer.alloc(500, 9)]), 'CONVERT_FAILED'], [MP4.subarray(0, 64), 'CONVERT_FAILED']];
  for (const [buf, code] of cases) {
    const tmp = mkTmp();
    await assert.rejects(() => makeSticker(buf, { tmpRoot: tmp, loadSharp: async () => { throw new Error('no sharp'); } }), (e) => e instanceof StickerError && e.code === code && /[\u0600-\u06FF]/.test(e.userText), code);
    assert.deepStrictEqual(fs.readdirSync(tmp), [], 'temp dir removed after a failure');
  }
}, true);

// ------------------------------------------------------------ environment problems (fake runners, always run)
test('ffmpeg missing -> a clear install message for image and video; ffmpeg without libwebp -> says so; sharp rescues still images', async () => {
  const noFfmpeg = async () => { const e = new Error('ffmpeg غير مثبت أو غير موجود في PATH'); e.code = 'ENOENT'; throw e; };
  const none = { runFfmpeg: noFfmpeg, hasWebp: async () => false, loadSharp: async () => { throw new Error('no sharp'); }, tmpRoot: mkTmp() };
  const fakePng = Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n'), Buffer.alloc(100)]);
  const fakeMp4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(100)]);
  await assert.rejects(() => makeSticker(fakeMp4, none), (e) => e.code === 'NO_FFMPEG' && /ffmpeg/.test(e.userText));
  await assert.rejects(() => makeSticker(fakePng, none), (e) => e.code === 'NO_FFMPEG');
  const noWebp = { ...none, runFfmpeg: async () => ({}) };
  await assert.rejects(() => makeSticker(fakeMp4, noWebp), (e) => e.code === 'NO_WEBP' && /libwebp/.test(e.userText));
  const sharpOnly = { ...none, loadSharp: async () => () => ({ resize() { return this; }, webp() { return this; }, toBuffer: async () => Buffer.alloc(5000, 1) }) };
  assert.strictEqual((await makeSticker(fakePng, sharpOnly)).buffer.length, 5000);
  assert.deepStrictEqual(fs.readdirSync(none.tmpRoot), []);
});

// ------------------------------------------------------------ the command
function fakeSock({ failSend = false } = {}) { const sent = []; return { sent, sendMessage: async (jid, c) => { if (failSend && c.sticker) throw new Error('x'); sent.push(c); } }; }
const quoted = (node) => ({ key: { remoteJid: '1@g.us', id: 'A' }, message: { extendedTextMessage: { contextInfo: { quotedMessage: node } } } });
const silent = { error() {}, warn() {} };
test('command: converts a replied image, honors "كامل", sends exactly one sticker, converter gets the right fit', async () => {
  const fits = []; const sock = fakeSock();
  const cmd = createStickerCommand({ download: async () => Buffer.from('img'), convert: async (b, o) => { fits.push(o.fit); return { buffer: Buffer.from('WEBP'), animated: false }; }, log: silent });
  await cmd.execute({ sock, msg: quoted({ imageMessage: {} }), args: [] });
  await cmd.execute({ sock, msg: quoted({ imageMessage: {} }), args: ['كامل'] });
  assert.deepStrictEqual(fits, ['crop', 'contain']); assert.strictEqual(sock.sent.filter((c) => c.sticker).length, 2);
});
test('command: no media / a sticker / oversized / download failure / empty download / converter errors -> friendly messages, no sticker', async () => {
  const send = async (over, msg, args = []) => { const sock = fakeSock(); await createStickerCommand({ download: async () => Buffer.from('x'), convert: async () => ({ buffer: Buffer.from('W') }), log: silent, ...over }).execute({ sock, msg, args }); return sock.sent; };
  let out = await send({}, { key: { remoteJid: '1@g.us' }, message: { conversation: 'ستيكر' } }); assert.ok(out[0].text.includes('رد على صورة') && !out.some((c) => c.sticker));
  out = await send({}, quoted({ stickerMessage: {} })); assert.ok(out[0].text.includes('استيكر أصلًا'));
  out = await send({}, quoted({ videoMessage: { fileLength: 500 * 1024 * 1024 } })); assert.ok(out[0].text.includes('كبير'));
  out = await send({ download: async () => { throw new Error('gone'); } }, quoted({ imageMessage: {} })); assert.ok(out[0].text.includes('مقدرتش أنزّل'));
  out = await send({ download: async () => Buffer.alloc(0) }, quoted({ imageMessage: {} })); assert.ok(out[0].text.includes('فاضي'));
  out = await send({ convert: async () => { throw new StickerError('CONVERT_FAILED', '❌ الملف تالف أو مش قابل للتحويل.'); } }, quoted({ imageMessage: {} })); assert.ok(out[0].text.includes('تالف'));
  out = await send({ convert: async () => { throw new Error('boom'); } }, quoted({ imageMessage: {} })); assert.ok(out[0].text.includes('خطأ أثناء تحويل') && !out[0].text.includes('boom'));
});
test('command: a failed send is reported, and concurrency is capped then released', async () => {
  const s1 = fakeSock({ failSend: true });
  await createStickerCommand({ download: async () => Buffer.from('x'), convert: async () => ({ buffer: Buffer.from('W') }), log: silent }).execute({ sock: s1, msg: quoted({ imageMessage: {} }), args: [] });
  assert.ok(s1.sent.at(-1).text.includes('فشل إرساله'));
  let release; const gate = new Promise((r) => { release = r; }); const socks = [fakeSock(), fakeSock(), fakeSock()];
  const cmd = createStickerCommand({ download: async () => Buffer.from('x'), convert: async () => { await gate; return { buffer: Buffer.from('W') }; }, log: silent });
  const jobs = socks.slice(0, LIMITS.maxConcurrent).map((s) => cmd.execute({ sock: s, msg: quoted({ imageMessage: {} }), args: [] }));
  await new Promise((r) => setTimeout(r, 20));
  await cmd.execute({ sock: socks[2], msg: quoted({ imageMessage: {} }), args: [] });
  assert.ok(socks[2].sent[0].text.includes('تحويلات كتير'));
  release(); await Promise.all(jobs);
  assert.ok(socks.slice(0, 2).every((s) => s.sent.some((c) => c.sticker)));
  const after = fakeSock(); await cmd.execute({ sock: after, msg: quoted({ imageMessage: {} }), args: [] }); assert.ok(after.sent.some((c) => c.sticker), 'slot released');
});
test('REAL end to end: the command with the real converter turns a quoted image and a quoted video into stickers', async () => {
  const sock = fakeSock();
  const buffers = [PNG, MP4]; let i = 0;
  const cmd = createStickerCommand({ download: async () => buffers[i++], log: silent });
  await cmd.execute({ sock, msg: quoted({ imageMessage: {} }), args: [] });
  await cmd.execute({ sock, msg: quoted({ videoMessage: { gifPlayback: true } }), args: [] });
  const stickers = sock.sent.filter((c) => c.sticker).map((c) => webpInfo(c.sticker));
  assert.deepStrictEqual(stickers.map((s) => s.animated), [false, true]);
}, true);

for (const [name, fn, needs] of queue) {
  if (needs && !HAVE_WEBP) { console.log(`SKIP - ${name} (ffmpeg with libwebp not available)`); skipped++; continue; }
  try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
fs.rmSync(work, { recursive: true, force: true });
console.log(`\nsticker self-test: ${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
