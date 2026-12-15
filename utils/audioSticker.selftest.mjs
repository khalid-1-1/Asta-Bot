import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { parseDurationSeconds, extractAudioM4a, createPendingStore, patchProto, AUDIO_STICKER } from './audioSticker.js';
import { makeSticker, StickerError } from './stickerMaker.js';
import { resolveFfmpegBinary, ffmpegHasWebp } from './ffmpeg.js';
import { createStickerCommand, findSoundParts, usedCommandOf, isSoundMode, AstaPlugin } from '../plugins/ادوات/sticker.js';

let passed = 0;
let failed = 0;
let skipped = 0;
const queue = [];
const test = (name, fn, needsFfmpeg = false) => queue.push([name, fn, needsFfmpeg]);
const HAVE_FFMPEG = (() => { try { execFileSync(resolveFfmpegBinary(), ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const HAVE_WEBP = HAVE_FFMPEG && await ffmpegHasWebp();

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-astk-test-'));
function gen(name, args) {
  const f = path.join(work, name);
  execFileSync(resolveFfmpegBinary(), ['-y', '-v', 'error', ...args, f]);
  return fs.readFileSync(f);
}
let VIDEO_WITH_AUDIO;
let VIDEO_SILENT;
let LONG_VIDEO_WITH_AUDIO;
let AUDIO_ONLY;
let GIF;
let STATIC_WEBP;
if (HAVE_WEBP) {
  VIDEO_WITH_AUDIO = gen('va.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-t', '3', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac']);
  VIDEO_SILENT = gen('vs.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15', '-t', '3', '-pix_fmt', 'yuv420p', '-c:v', 'libx264']);
  LONG_VIDEO_WITH_AUDIO = gen('long.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=25', '-t', '25', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac']);
  AUDIO_ONLY = gen('a.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=550:duration=4', '-c:a', 'aac']);
  GIF = gen('a.gif', ['-f', 'lavfi', '-i', 'testsrc=size=240x240:rate=10', '-t', '2']);
  STATIC_WEBP = (await makeSticker(gen('s.png', ['-f', 'lavfi', '-i', 'testsrc=size=300x300', '-frames:v', '1']))).buffer;
}
const ANIMATED_WEBP = HAVE_WEBP ? (await makeSticker(GIF)).buffer : null;

const ctx = (quoted, text = '.ستيكر صوت') => ({ message: { extendedTextMessage: { text, contextInfo: { quotedMessage: quoted } } }, key: { remoteJid: '1@g.us', participant: '2@s.whatsapp.net' } });

function harness(overrides = {}) {
  const sent = [];
  const sound = [];
  const downloads = new Map();
  const sock = {
    sendMessage: async (jid, content) => { sent.push(content); return {}; },
  };
  const cmd = createStickerCommand({
    download: async (node) => { const b = downloads.get(node); if (!b) throw new Error('no download'); return b; },
    sendSound: async (_s, jid, payload) => { sound.push(payload); },
    log: { error() {}, warn() {} },
    ...overrides,
  });
  return { cmd, sock, sent, sound, downloads };
}

test('duration is parsed from ffmpeg output', () => {
  assert.strictEqual(parseDurationSeconds('  Duration: 00:00:03.04, start: 0.0'), 3.04);
  assert.strictEqual(parseDurationSeconds('Duration: 01:02:03.50'), 3723.5);
  assert.strictEqual(parseDurationSeconds('nothing here'), null);
  assert.strictEqual(parseDurationSeconds(undefined), null);
});

test('pending store expires old entries and caps its size', () => {
  let t = 0;
  const store = createPendingStore({ ttlMs: 1000, max: 2, now: () => t });
  store.set('a', { x: 1 });
  assert.deepStrictEqual(store.get('a'), { x: 1 });
  t = 1500;
  assert.strictEqual(store.get('a'), null);
  t = 2000;
  store.set('a', 1);
  store.set('b', 2);
  store.set('c', 3);
  assert.strictEqual(store.size(), 2);
  assert.strictEqual(store.get('a'), null);
  store.delete('b');
  assert.strictEqual(store.get('b'), null);
  assert.strictEqual(AUDIO_STICKER.maxSeconds, 10);
});

test('protobuf patch writes the audio field once and is idempotent', () => {
  const calls = [];
  const mkWriter = () => ({ uint32(tag) { calls.push(['tag', tag]); return this; }, fork() { calls.push(['fork']); return this; }, ldelim() { calls.push(['ldelim']); return this; } });
  const schema = { encode: (value, writer) => { calls.push(['schema', value]); return writer; } };
  const base = function encode(message, writer) { calls.push(['base']); return writer; };
  const proto = { Message: Object.assign(function Message() {}, { FutureProofMessage: schema, AudioMessage: schema, encode: base, StickerMessage: { encode: base } }) };
  assert.strictEqual(patchProto(proto), true);
  assert.strictEqual(patchProto(proto), false);
  proto.Message.StickerMessage.encode({ audioMessage: { a: 1 } }, mkWriter());
  assert.deepStrictEqual(calls.filter((c) => c[0] === 'base').length, 1);
  assert.ok(calls.some((c) => c[0] === 'tag' && c[1] === 210));
  calls.length = 0;
  proto.Message.StickerMessage.encode({}, mkWriter());
  assert.deepStrictEqual(calls, [['base']]);
  assert.strictEqual(patchProto({}), false);
});

test('command names and the "صوت" word switch on the sound mode; plain ستيكر does not', () => {
  for (const c of ['asticker', 'صوت_استيكر', 'صوت_ستيك']) assert.ok(AstaPlugin.command.includes(c), c);
  for (const c of ['stick', 'ستيكر', 'ملصق']) assert.ok(AstaPlugin.command.includes(c), c);
  const m = (text) => ({ message: { conversation: text } });
  assert.strictEqual(usedCommandOf(m('.asticker')), 'asticker');
  assert.strictEqual(usedCommandOf(m('!صوت_استيكر x')), 'صوت_استيكر');
  assert.strictEqual(isSoundMode(m('.asticker'), []), true);
  assert.strictEqual(isSoundMode(m('.صوت_ستيك'), []), true);
  assert.strictEqual(isSoundMode(m('.ستيكر'), ['صوت']), true);
  assert.strictEqual(isSoundMode(m('.ستيكر'), ['كامل']), false);
  assert.strictEqual(isSoundMode(m('.ستيكر'), []), false);
});

test('sound parts are found in the replied message, wrapped messages and documents', () => {
  assert.ok(findSoundParts(ctx({ videoMessage: {} })).video);
  assert.ok(findSoundParts(ctx({ audioMessage: {} })).audio);
  assert.ok(findSoundParts(ctx({ stickerMessage: {} })).sticker);
  assert.ok(findSoundParts(ctx({ ephemeralMessage: { message: { videoMessage: {} } } })).video);
  assert.ok(findSoundParts(ctx({ documentMessage: { mimetype: 'video/mp4' } })).video);
  assert.deepStrictEqual(findSoundParts(ctx({ conversation: 'x' })), {});
});

test('command: sound mode without anything to work on shows usage and sends nothing', async () => {
  const h = harness();
  await h.cmd.execute({ sock: h.sock, msg: ctx({ conversation: 'hi' }), args: ['صوت'], sender: {} });
  assert.strictEqual(h.sound.length, 0);
  assert.ok(/ستيكر صوت/.test(h.sent[0].text));
});

test('command: video with sound -> one sound sticker (animated webp + m4a + seconds)', async () => {
  const videoNode = { id: 'v' };
  const h = harness({
    convert: async () => ({ buffer: Buffer.from('STK'), animated: true }),
    extractAudio: async () => ({ buffer: Buffer.from('AUD'), seconds: 4 }),
  });
  h.downloads.set(videoNode, Buffer.from('video-bytes'));
  await h.cmd.execute({ sock: h.sock, msg: ctx({ videoMessage: videoNode }), args: ['صوت'], sender: {} });
  assert.strictEqual(h.sound.length, 1);
  assert.deepStrictEqual([h.sound[0].sticker.toString(), h.sound[0].audio.toString(), h.sound[0].seconds], ['STK', 'AUD', 4]);
  assert.strictEqual(h.sent.length, 0);
});

test('command: video without audio -> plain sticker plus a one-line notice', async () => {
  const videoNode = { id: 'v' };
  const h = harness({
    convert: async () => ({ buffer: Buffer.from('STK'), animated: true }),
    extractAudio: async () => { throw new StickerError('NO_AUDIO', 'no audio'); },
  });
  h.downloads.set(videoNode, Buffer.from('x'));
  await h.cmd.execute({ sock: h.sock, msg: ctx({ videoMessage: videoNode }), args: ['صوت'], sender: {} });
  assert.strictEqual(h.sound.length, 0);
  assert.ok(h.sent.some((c) => c.sticker));
  assert.ok(h.sent.some((c) => /مفيهوش صوت/.test(c.text || '')));
});

test('command: other extraction errors are reported and nothing is sent', async () => {
  const videoNode = { id: 'v' };
  const h = harness({
    convert: async () => ({ buffer: Buffer.from('STK'), animated: true }),
    extractAudio: async () => { throw new StickerError('NO_FFMPEG', '❌ ffmpeg مش متثبت'); },
  });
  h.downloads.set(videoNode, Buffer.from('x'));
  await h.cmd.execute({ sock: h.sock, msg: ctx({ videoMessage: videoNode }), args: ['صوت'], sender: {} });
  assert.strictEqual(h.sound.length, 0);
  assert.ok(/ffmpeg/.test(h.sent[0].text));
});

test('command: audio first, then sticker -> merged and sent once; pending cleared', async () => {
  const audioNode = { id: 'a' };
  const stickerNode = { id: 's' };
  const h = harness({ extractAudio: async () => ({ buffer: Buffer.from('AUD'), seconds: 5 }) });
  h.downloads.set(audioNode, Buffer.from('raw-audio'));
  h.downloads.set(stickerNode, ANIMATED_WEBP || Buffer.alloc(0));
  if (!ANIMATED_WEBP) return;
  const sender = { pn: '2' };
  await h.cmd.execute({ sock: h.sock, msg: ctx({ audioMessage: audioNode }), args: ['صوت'], sender });
  assert.strictEqual(h.sound.length, 0);
  assert.ok(/تم تجهيز الصوت/.test(h.sent[0].text));
  await h.cmd.execute({ sock: h.sock, msg: ctx({ stickerMessage: stickerNode }), args: ['صوت'], sender });
  assert.strictEqual(h.sound.length, 1);
  assert.deepStrictEqual([h.sound[0].audio.toString(), h.sound[0].seconds], ['AUD', 5]);
  await h.cmd.execute({ sock: h.sock, msg: ctx({ stickerMessage: stickerNode }), args: ['صوت'], sender });
  assert.strictEqual(h.sound.length, 1);
  assert.ok(/تم حفظ الاستيكر/.test(h.sent.at(-1).text));
});

test('command: sticker first, then audio works too; another user does not share the pending state', async () => {
  if (!ANIMATED_WEBP) return;
  const audioNode = { id: 'a' };
  const stickerNode = { id: 's' };
  const h = harness({ extractAudio: async () => ({ buffer: Buffer.from('AUD'), seconds: 3 }) });
  h.downloads.set(audioNode, Buffer.from('raw'));
  h.downloads.set(stickerNode, ANIMATED_WEBP);
  await h.cmd.execute({ sock: h.sock, msg: ctx({ stickerMessage: stickerNode }), args: ['صوت'], sender: { pn: 'A' } });
  await h.cmd.execute({ sock: h.sock, msg: ctx({ audioMessage: audioNode }), args: ['صوت'], sender: { pn: 'B' } });
  assert.strictEqual(h.sound.length, 0);
  await h.cmd.execute({ sock: h.sock, msg: ctx({ audioMessage: audioNode }), args: ['صوت'], sender: { pn: 'A' } });
  assert.strictEqual(h.sound.length, 1);
});

test('command: a static sticker is refused with an explanation', async () => {
  if (!STATIC_WEBP) return;
  const stickerNode = { id: 's' };
  const h = harness();
  h.downloads.set(stickerNode, STATIC_WEBP);
  await h.cmd.execute({ sock: h.sock, msg: ctx({ stickerMessage: stickerNode }), args: ['صوت'], sender: { pn: 'A' } });
  assert.strictEqual(h.sound.length, 0);
  assert.ok(/مش متحرك/.test(h.sent[0].text));
});

test('command: oversized video is refused before any download; concurrency is released', async () => {
  const videoNode = { id: 'v', fileLength: 999 * 1024 * 1024 };
  const h = harness();
  await h.cmd.execute({ sock: h.sock, msg: ctx({ videoMessage: videoNode }), args: ['صوت'], sender: {} });
  assert.ok(/كبير/.test(h.sent[0].text));
  const okNode = { id: 'ok' };
  const h2 = harness({ convert: async () => ({ buffer: Buffer.from('S'), animated: true }), extractAudio: async () => ({ buffer: Buffer.from('A'), seconds: 1 }) });
  h2.downloads.set(okNode, Buffer.from('x'));
  for (let i = 0; i < 5; i++) await h2.cmd.execute({ sock: h2.sock, msg: ctx({ videoMessage: okNode }), args: ['صوت'], sender: {} });
  assert.strictEqual(h2.sound.length, 5);
});

test('command: plain ستيكر on an image is unchanged and never touches the sound path', async () => {
  const imgNode = { id: 'i' };
  const h = harness({ convert: async () => ({ buffer: Buffer.from('IMG'), animated: false }), extractAudio: async () => { throw new Error('must not run'); } });
  h.downloads.set(imgNode, Buffer.from('png'));
  await h.cmd.execute({ sock: h.sock, msg: ctx({ imageMessage: imgNode }, '.ستيكر'), args: [], sender: {} });
  assert.strictEqual(h.sound.length, 0);
  assert.strictEqual(h.sent.length, 1);
  assert.ok(h.sent[0].sticker);
});

test('REAL: audio is extracted from a video to M4A, trimmed to 10 seconds, temp dir removed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-astk-tmp-'));
  const short = await extractAudioM4a(VIDEO_WITH_AUDIO, { tmpRoot: tmp });
  assert.ok(short.buffer.length > 500);
  assert.ok(short.seconds >= 2 && short.seconds <= 4, `seconds ${short.seconds}`);
  assert.strictEqual(short.buffer.toString('latin1', 4, 8), 'ftyp');
  const long = await extractAudioM4a(LONG_VIDEO_WITH_AUDIO, { tmpRoot: tmp });
  assert.ok(long.seconds >= 9 && long.seconds <= 10, `seconds ${long.seconds}`);
  const fromAudio = await extractAudioM4a(AUDIO_ONLY, { tmpRoot: tmp });
  assert.ok(fromAudio.seconds >= 3 && fromAudio.seconds <= 4);
  assert.deepStrictEqual(fs.readdirSync(tmp), []);
}, true);

test('REAL: a video without an audio track gives NO_AUDIO; empty input gives EMPTY; temp dir removed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-astk-tmp-'));
  await assert.rejects(() => extractAudioM4a(VIDEO_SILENT, { tmpRoot: tmp }), (e) => e instanceof StickerError && e.code === 'NO_AUDIO');
  await assert.rejects(() => extractAudioM4a(Buffer.alloc(0), { tmpRoot: tmp }), (e) => e.code === 'EMPTY');
  await assert.rejects(() => extractAudioM4a(Buffer.from('not media at all'), { tmpRoot: tmp }), (e) => e instanceof StickerError);
  assert.deepStrictEqual(fs.readdirSync(tmp), []);
}, true);

test('REAL end to end: the command turns a quoted video into an animated sticker plus its own audio', async () => {
  const videoNode = { id: 'v' };
  const h = harness();
  h.downloads.set(videoNode, VIDEO_WITH_AUDIO);
  await h.cmd.execute({ sock: h.sock, msg: ctx({ videoMessage: videoNode }, '.asticker'), args: [], sender: {} });
  assert.strictEqual(h.sound.length, 1, JSON.stringify(h.sent));
  const { sticker, audio, seconds } = h.sound[0];
  assert.strictEqual(sticker.toString('latin1', 0, 4), 'RIFF');
  assert.ok(sticker.length <= 500 * 1024);
  assert.strictEqual(audio.toString('latin1', 4, 8), 'ftyp');
  assert.ok(seconds >= 2 && seconds <= 10);
}, true);

test('REAL end to end: a video without sound falls back to a normal sticker', async () => {
  const videoNode = { id: 'v' };
  const h = harness();
  h.downloads.set(videoNode, VIDEO_SILENT);
  await h.cmd.execute({ sock: h.sock, msg: ctx({ videoMessage: videoNode }), args: ['صوت'], sender: {} });
  assert.strictEqual(h.sound.length, 0);
  assert.ok(h.sent.some((c) => c.sticker && c.sticker.length > 0));
}, true);

for (const [name, fn, needsFfmpeg] of queue) {
  if (needsFfmpeg && !HAVE_WEBP) { skipped += 1; console.log(`SKIP - ${name} (ffmpeg with libwebp not available)`); continue; }
  try { await fn(); passed += 1; console.log(`PASS - ${name}`); } catch (e) { failed += 1; console.log(`FAIL - ${name}\n  ${e?.stack || e}`); }
}
try { fs.rmSync(work, { recursive: true, force: true }); } catch { }
console.log(`\naudio-sticker self-test: ${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
