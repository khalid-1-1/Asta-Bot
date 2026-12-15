/**
 * utils/audioMerge.selftest.mjs
 * The "دمج_صوت" feature: utils/audioMerge.js (engine), handlers/passiveHooks.js (non-command audio hook),
 * plugins/ادوات/audio-merge.js (WhatsApp wrapper) and the way they run inside the real plugin loader and the
 * real handlers/messages.js pipeline.
 *
 *  - Engine tests run with the REAL ffmpeg (through the shared utils/ffmpeg.js) on audio generated here
 *    (opus/ogg, mp3, m4a, wav, flac sine waves of known frequency) and check the merged MP3 by decoding it and
 *    measuring which frequency plays when - that is what proves the ORDER, not just the length.
 *    Without ffmpeg those tests print SKIP; the logic tests (limits, cleanup, isolation, expiry...) use a fake
 *    runFfmpeg and always run.
 *  - The plugin tests run in a child process (Node >= 20, module hooks) with a fake WhatsApp socket and a
 *    stand-in for Baileys' media download; everything else is the real code.
 * Run: node utils/audioMerge.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { createAudioMergeService, limitsFromEnv, MergeError, normalizeId, saveStreamToFile, sniffAudio, DEFAULT_LIMITS } from './audioMerge.js';
import { createPassiveDispatcher, looksLikeAudioCarrier } from '../handlers/passiveHooks.js';
import { runFfmpeg } from './ffmpeg.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const IS_CHILD = process.env.ASTA_AUDIO_MERGE_CHILD === '1';

// ------------------------------------------------------------------ tiny harness
let passed = 0; let failed = 0; let skipped = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);
async function runQueue(title) {
  for (const [name, fn] of queue) {
    try {
      const r = await fn();
      if (typeof r === 'string' && r.startsWith('SKIP')) { console.log(`SKIP - ${name} (${r.slice(4).trim()})`); skipped++; } else { console.log(`PASS - ${name}`); passed++; }
    } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
  }
  console.log(`\n${title}: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  return failed;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asta-am-test-'));
const quiet = { warn() {}, error() {} };
const rejectsCode = async (fn, code) => {
  try { await fn(); } catch (e) { assert.strictEqual(e?.code, code, `expected ${code}, got ${e?.code || e?.message}`); return; }
  assert.fail(`expected ${code} but nothing was thrown`);
};

// ------------------------------------------------------------------ ffmpeg + fixtures
async function detectFfmpeg() {
  try {
    const { stdout } = await runFfmpeg(['-hide_banner', '-encoders'], { timeoutMs: 15_000 });
    const has = (n) => new RegExp(`\\s${n}\\s`).test(stdout);
    return { ok: has('libmp3lame') && has('pcm_s16le'), libopus: has('libopus'), aac: has('aac'), flac: has('flac') };
  } catch { return { ok: false }; }
}
const FF = await detectFfmpeg();

const SPECS = {
  ogg: { freq: 440, sec: 2, ext: 'ogg', enc: 'libopus', args: ['-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '24k'] },
  mp3: { freq: 880, sec: 3, ext: 'mp3', enc: 'libmp3lame', args: ['-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '96k'] },
  m4a: { freq: 1320, sec: 1.5, ext: 'm4a', enc: 'aac', args: ['-ac', '1', '-ar', '22050', '-c:a', 'aac', '-b:a', '48k'] },
  wav: { freq: 660, sec: 1, ext: 'wav', enc: 'pcm_s16le', args: ['-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le'] },
  flac: { freq: 1100, sec: 1, ext: 'flac', enc: 'flac', args: ['-ac', '1', '-ar', '32000', '-c:a', 'flac'] },
  mp3long: { freq: 1760, sec: 6, ext: 'mp3', enc: 'libmp3lame', args: ['-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '64k'] },
};
const CANDIDATES = [440, 660, 880, 1100, 1320, 1760];
const canMake = (n) => FF.ok && (['libmp3lame', 'pcm_s16le'].includes(SPECS[n].enc) || FF[SPECS[n].enc] === true);
const need = (...names) => (names.every(canMake) ? null : 'SKIP needs ffmpeg with the encoders that build the sample audio');

let fixDir = null;
const fixtureCache = new Map();
async function fixture(name) {
  if (fixtureCache.has(name)) return fixtureCache.get(name);
  fixDir ||= scratch();
  const spec = SPECS[name];
  const file = path.join(fixDir, `${name}.${spec.ext}`);
  await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${spec.freq}:duration=${spec.sec}:sample_rate=48000`, ...spec.args, file]);
  const f = { ...spec, file, bytes: fs.readFileSync(file) };
  fixtureCache.set(name, f);
  return f;
}

/** Decodes an MP3 buffer to mono 44.1k samples (so frequencies can be measured) and reports its real format. */
async function analyze(buffer) {
  const dir = scratch();
  try {
    const mp3 = path.join(dir, 'm.mp3');
    const raw = path.join(dir, 'm.raw');
    fs.writeFileSync(mp3, buffer);
    const info = await runFfmpeg(['-hide_banner', '-i', mp3, '-f', 'null', '-']);
    await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-i', mp3, '-f', 's16le', '-ar', '44100', '-ac', '1', raw]);
    const b = fs.readFileSync(raw);
    const samples = new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length - (b.length % 2)));
    return { samples, seconds: samples.length / 44100, format: String(info.stderr) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function power(samples, from, to, freq, rate = 44100) {
  const c = 2 * Math.cos((2 * Math.PI * freq) / rate);
  let s1 = 0; let s2 = 0;
  for (let i = from; i < to; i++) { const s0 = samples[i] + c * s1 - s2; s2 = s1; s1 = s0; }
  return s1 * s1 + s2 * s2 - c * s1 * s2;
}
/** Which of CANDIDATES dominates each expected segment ({sec}) - the order check. */
function dominantSequence(samples, segments) {
  const out = []; let t = 0;
  for (const seg of segments) {
    const a = Math.floor((t + 0.3) * 44100); const b = Math.floor((t + seg - 0.3) * 44100);
    out.push(CANDIDATES.map((f) => [f, power(samples, a, b, f)]).sort((x, y) => y[1] - x[1])[0][0]);
    t += seg;
  }
  return out;
}

// ------------------------------------------------------------------ fake-ffmpeg helpers (always available)
const oggBytes = (n = 64) => Buffer.concat([Buffer.from('OggS'), Buffer.alloc(Math.max(0, n - 4), 7)]);
const PNG = Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n'), Buffer.alloc(200, 3)]);
const fromBuffer = (b) => () => Readable.from([b]);
async function* slowStream(buf, ms) { await sleep(ms); yield buf; }

function fakeRun({ seconds = 1, failDecode = null, failMerge = null, calls = [] } = {}) {
  const run = async (args, opts) => {
    calls.push({ args, opts });
    const out = args[args.length - 1];
    if (args.includes('concat')) {
      if (failMerge) throw failMerge;
      fs.writeFileSync(out, Buffer.alloc(2000, 1));
      return { stdout: '', stderr: '' };
    }
    if (failDecode) throw failDecode;
    const secs = typeof seconds === 'function' ? seconds(calls.filter((c) => !c.args.includes('concat')).length) : seconds;
    fs.writeFileSync(out, Buffer.concat([Buffer.alloc(44), Buffer.alloc(Math.round(secs * 176400))]));
    return { stdout: '', stderr: '' };
  };
  run.calls = calls;
  return run;
}
const ffmpegFailure = (msg = 'Invalid data found when processing input') => Object.assign(new Error('Command failed: ffmpeg'), { code: 1, stderr: msg });

function mkService(opts = {}) {
  const base = scratch();
  const svc = createAudioMergeService({ baseDir: path.join(base, 'audio-merge'), startTimer: false, log: quiet, ...opts });
  return { svc, base, dirs: () => (fs.existsSync(svc.baseDir) ? fs.readdirSync(svc.baseDir) : []) };
}
const U = (n) => [`20100000000${n}@s.whatsapp.net`];
const CHAT = '201000000000@s.whatsapp.net';
async function finishWith(svc, session) { let got = null; await svc.finish(session, async (r) => { got = r; }); return got; }

// =====================================================================================================
function registerParentTests() {
  // ---------------------------------------------------------------- pure helpers
  test('sniffAudio: accepts real audio containers, refuses everything else', async () => {
    assert.strictEqual(sniffAudio(Buffer.from('#!AMR\n....')), 'amr');
    assert.strictEqual(sniffAudio(Buffer.from('OggS....')), 'ogg');
    assert.strictEqual(sniffAudio(Buffer.from('ID3....')), 'mp3');
    for (const bad of [PNG, Buffer.from('<html>hello</html>'), Buffer.from('MZ\x90\x00'), Buffer.alloc(0), Buffer.from('PK\x03\x04zip')]) assert.strictEqual(sniffAudio(bad), null);
    for (const n of ['ogg', 'mp3', 'm4a', 'wav', 'flac']) if (canMake(n)) assert.ok(sniffAudio((await fixture(n)).bytes), n);
  });
  test('normalizeId / limitsFromEnv: ids are bare digits; invalid env values are ignored, valid ones applied', () => {
    assert.strictEqual(normalizeId('201001234567:12@s.whatsapp.net'), '201001234567');
    assert.strictEqual(normalizeId('9988@lid'), '9988');
    assert.strictEqual(normalizeId(null), '');
    const L = limitsFromEnv({ AUDIO_MERGE_MAX_CLIPS: '7', AUDIO_MERGE_MAX_CLIP_MB: '2', AUDIO_MERGE_IDLE_MINUTES: '3', AUDIO_MERGE_TIMEOUT_SECONDS: '30', AUDIO_MERGE_MAX_TOTAL_SECONDS: '60' });
    assert.deepStrictEqual([L.maxClips, L.maxClipBytes, L.idleMs, L.mergeTimeoutMs, L.maxTotalSeconds], [7, 2 * 1024 * 1024, 180_000, 30_000, 60]);
    const bad = limitsFromEnv({ AUDIO_MERGE_MAX_CLIPS: 'abc', AUDIO_MERGE_MAX_CLIP_MB: '-5', AUDIO_MERGE_IDLE_MINUTES: '0', AUDIO_MERGE_MAX_SESSIONS: '99999', AUDIO_MERGE_TIMEOUT_SECONDS: '' });
    assert.deepStrictEqual([bad.maxClips, bad.maxClipBytes, bad.idleMs, bad.maxSessions, bad.mergeTimeoutMs], [DEFAULT_LIMITS.maxClips, DEFAULT_LIMITS.maxClipBytes, DEFAULT_LIMITS.idleMs, DEFAULT_LIMITS.maxSessions, DEFAULT_LIMITS.mergeTimeoutMs]);
  });
  test('saveStreamToFile: size cap, hanging download, destination that cannot be written', async () => {
    const dir = scratch();
    await rejectsCode(() => saveStreamToFile(Readable.from([Buffer.alloc(8), Buffer.alloc(8)]), path.join(dir, 'a'), { maxBytes: 10, timeoutMs: 1000 }), 'TOO_BIG');
    const hang = { async *[Symbol.asyncIterator]() { await new Promise(() => {}); } };
    const t0 = Date.now();
    await rejectsCode(() => saveStreamToFile(hang, path.join(dir, 'b'), { maxBytes: 100, timeoutMs: 80 }), 'DOWNLOAD_FAILED');
    assert.ok(Date.now() - t0 < 1500, 'gave up at the time limit');
    await rejectsCode(() => saveStreamToFile(Readable.from([Buffer.alloc(4)]), path.join(dir, 'missing', 'c'), { maxBytes: 100, timeoutMs: 1000 }), 'DOWNLOAD_FAILED');
    assert.strictEqual(await saveStreamToFile(Readable.from([Buffer.alloc(4), Buffer.alloc(6)]), path.join(dir, 'ok'), { maxBytes: 100, timeoutMs: 1000 }), 10);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------- real ffmpeg: merging
  test('merge two clips -> one MP3 (44.1 kHz stereo) whose length is the sum; session folder gone', async () => {
    const skip = need('mp3', 'wav'); if (skip) return skip;
    const { svc, dirs } = mkService({ run: undefined });
    const s = svc.startSession({ chatId: CHAT, ids: U(1) });
    const [a, b] = [await fixture('mp3'), await fixture('wav')];
    const hs = [svc.addClip(s, { open: fromBuffer(a.bytes) }), svc.addClip(s, { open: fromBuffer(b.bytes) })];
    assert.deepStrictEqual((await Promise.all(hs.map((h) => h.done))).map((r) => r.ok), [true, true]);
    const out = await finishWith(svc, s);
    assert.strictEqual(out.clips, 2);
    const info = await analyze(out.buffer);
    assert.match(info.format, /Audio: mp3, 44100 Hz, stereo/);
    assert.ok(Math.abs(info.seconds - 4) < 0.2, `duration ${info.seconds}`);
    assert.deepStrictEqual(dominantSequence(info.samples, [3, 1]), [880, 660]);
    assert.deepStrictEqual(dirs(), []);
    assert.strictEqual(svc.findSession(CHAT, U(1)), null);
  });
  test('six clips of different formats (ogg/opus voice note, mp3, m4a, wav, flac) keep their order', async () => {
    const skip = need('ogg', 'mp3', 'm4a', 'wav', 'flac'); if (skip) return skip;
    const { svc, dirs } = mkService();
    const s = svc.startSession({ chatId: CHAT, ids: U(2) });
    const order = ['ogg', 'mp3', 'm4a', 'wav', 'flac', 'ogg'];
    const hs = []; for (const n of order) hs.push(svc.addClip(s, { open: fromBuffer((await fixture(n)).bytes) }));
    assert.deepStrictEqual(hs.map((h) => h.index), [1, 2, 3, 4, 5, 6]);
    for (const h of hs) assert.strictEqual((await h.done).ok, true);
    const out = await finishWith(svc, s);
    const info = await analyze(out.buffer);
    const segs = order.map((n) => SPECS[n].sec);
    assert.ok(Math.abs(info.seconds - segs.reduce((x, y) => x + y, 0)) < 0.3, `duration ${info.seconds}`);
    assert.deepStrictEqual(dominantSequence(info.samples, segs), order.map((n) => SPECS[n].freq));
    assert.deepStrictEqual(dirs(), []);
  });
  test('order = order of arrival even when an earlier clip finishes downloading later', async () => {
    const skip = need('mp3', 'wav', 'flac'); if (skip) return skip;
    const { svc } = mkService();
    const s = svc.startSession({ chatId: CHAT, ids: U(3) });
    const [a, b, c] = [await fixture('mp3'), await fixture('wav'), await fixture('flac')];
    const hs = [svc.addClip(s, { open: () => slowStream(a.bytes, 400) }), svc.addClip(s, { open: fromBuffer(b.bytes) }), svc.addClip(s, { open: fromBuffer(c.bytes) })];
    const out = await finishWith(svc, s); // finish itself waits for the clip that is still downloading
    assert.strictEqual(out.clips, 3);
    assert.deepStrictEqual(dominantSequence((await analyze(out.buffer)).samples, [3, 1, 1]), [880, 660, 1100]);
    assert.ok(hs.every((h) => h.index >= 1));
  });
  test('not an audio file -> BAD_AUDIO without running ffmpeg; corrupt audio -> BAD_AUDIO; the session carries on', async () => {
    const skip = need('mp3', 'wav'); if (skip) return skip;
    const { svc } = mkService();
    const s = svc.startSession({ chatId: CHAT, ids: U(4) });
    const spy = []; const real = createAudioMergeService({ baseDir: path.join(scratch(), 'x'), startTimer: false, log: quiet, run: async (a, o) => { spy.push(a); return runFfmpeg(a, o); } });
    const s2 = real.startSession({ chatId: CHAT, ids: U(4) });
    assert.deepStrictEqual(await real.addClip(s2, { open: fromBuffer(PNG) }).done, { ok: false, index: 1, code: 'BAD_AUDIO' });
    assert.strictEqual(spy.length, 0, 'ffmpeg must not run for something that is not audio');
    const garbage = Buffer.concat([Buffer.from('OggS'), Buffer.from(Array.from({ length: 600 }, (_, i) => (i * 37) % 251))]);
    assert.strictEqual((await svc.addClip(s, { open: fromBuffer(garbage) }).done).code, 'BAD_AUDIO');
    const ok1 = svc.addClip(s, { open: fromBuffer((await fixture('mp3')).bytes) });
    const ok2 = svc.addClip(s, { open: fromBuffer((await fixture('wav')).bytes) });
    assert.deepStrictEqual([ok1.index, ok2.index], [1, 2], 'a refused clip does not take a number');
    assert.deepStrictEqual(svc.status(s), { state: 'collecting', clips: 2, ready: 0, pending: 2, seconds: 0 });
    const out = await finishWith(svc, s);
    assert.strictEqual(out.clips, 2);
    assert.deepStrictEqual(fs.existsSync(s.dir), false);
    real.dispose();
  });

  // ---------------------------------------------------------------- logic with a fake runFfmpeg
  test('ffmpeg is only given safe arg arrays: generated names, local protocol only, nothing from the user', async () => {
    const calls = [];
    const { svc, base } = mkService({ run: fakeRun({ calls: [] }) });
    const run = fakeRun({ calls }); const m = mkService({ run }); // fresh service wired to the spy
    const s = m.svc.startSession({ chatId: CHAT, ids: U(5) });
    const hostile = '../../etc/passwd; rm -rf / $(reboot).mp3';
    const hs = [m.svc.addClip(s, { open: fromBuffer(oggBytes()), fileName: hostile }), m.svc.addClip(s, { open: fromBuffer(oggBytes()), fileName: hostile })];
    await Promise.all(hs.map((h) => h.done));
    await finishWith(m.svc, s);
    assert.strictEqual(calls.length, 3);
    for (const { args, opts } of calls) {
      assert.ok(Array.isArray(args) && args.every((a) => typeof a === 'string'));
      assert.ok(args.includes('-nostdin') && args[args.indexOf('-protocol_whitelist') + 1] === 'file');
      assert.ok(Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0, 'every ffmpeg call has a time limit');
      assert.ok(!args.join(' ').includes('passwd') && !args.join(' ').includes('reboot'), 'the user-supplied name never reaches ffmpeg');
    }
    const dec = calls[0].args;
    assert.strictEqual(path.dirname(dec[dec.indexOf('-i') + 1]), s.dir);
    assert.match(path.basename(dec[dec.indexOf('-i') + 1]), /^c\d+\.src$/);
    assert.match(path.basename(dec.at(-1)), /^c\d+\.wav$/);
    assert.ok(dec.includes('pcm_s16le') && dec.includes('44100') && dec.includes('-ac'));
    const merge = calls[2].args;
    assert.ok(merge.includes('libmp3lame') && merge.includes('concat'));
    assert.strictEqual(fs.existsSync(path.join(base, '..')), true);
    svc.dispose(); m.svc.dispose();
  });
  test('limits: clips per session, declared / streamed size, total size, clip length, total length', async () => {
    const mb = 1024 * 1024;
    // clips per session
    let m = mkService({ run: fakeRun(), limits: { maxClips: 3 } });
    let s = m.svc.startSession({ chatId: CHAT, ids: U(6) });
    for (let i = 0; i < 3; i++) m.svc.addClip(s, { open: fromBuffer(oggBytes()) });
    assert.throws(() => m.svc.addClip(s, { open: fromBuffer(oggBytes()) }), (e) => e.code === 'LIMIT_CLIPS');
    // size of one clip (declared up front, and streamed when the declaration lies / is missing)
    m = mkService({ run: fakeRun(), limits: { maxClipBytes: 100, maxTotalBytes: 150 } });
    s = m.svc.startSession({ chatId: CHAT, ids: U(6) });
    assert.throws(() => m.svc.addClip(s, { open: fromBuffer(oggBytes()), declaredBytes: 101 }), (e) => e.code === 'TOO_BIG');
    assert.strictEqual((await m.svc.addClip(s, { open: fromBuffer(oggBytes(500)), declaredBytes: 10 }).done).code, 'TOO_BIG');
    // total size of the session, and a refused clip gives its bytes back
    assert.strictEqual((await m.svc.addClip(s, { open: fromBuffer(oggBytes(100)) }).done).ok, true);
    assert.strictEqual((await m.svc.addClip(s, { open: fromBuffer(oggBytes(100)) }).done).code, 'TOTAL_TOO_BIG');
    assert.strictEqual((await m.svc.addClip(s, { open: fromBuffer(oggBytes(40)) }).done).ok, true);
    // length of one clip / of the session
    m = mkService({ run: fakeRun({ seconds: 7 }), limits: { maxClipSeconds: 5 } });
    s = m.svc.startSession({ chatId: CHAT, ids: U(6) });
    assert.strictEqual((await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done).code, 'CLIP_TOO_LONG');
    assert.deepStrictEqual(fs.readdirSync(s.dir), [], 'the refused clip left nothing behind');
    m = mkService({ run: fakeRun({ seconds: 4 }), limits: { maxTotalSeconds: 10 } });
    s = m.svc.startSession({ chatId: CHAT, ids: U(6) });
    const codes = []; for (let i = 0; i < 3; i++) codes.push((await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done).code ?? 'ok');
    assert.deepStrictEqual(codes, ['ok', 'ok', 'TOTAL_TOO_LONG']);
    // zero-length audio
    m = mkService({ run: fakeRun({ seconds: 0 }) });
    s = m.svc.startSession({ chatId: CHAT, ids: U(6) });
    assert.strictEqual((await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done).code, 'EMPTY');
    assert.ok(mb > 0);
  });
  test('sessions: one per chat+sender, many senders/chats, hard cap, ids match by pn OR lid', () => {
    const { svc } = mkService({ run: fakeRun(), limits: { maxSessions: 4 } });
    const a1 = svc.startSession({ chatId: 'chat1', ids: ['201111@s.whatsapp.net', '5551@lid'] });
    assert.throws(() => svc.startSession({ chatId: 'chat1', ids: ['5551@lid'] }), (e) => e.code === 'ALREADY_ACTIVE'); // same person, known by lid only
    const b1 = svc.startSession({ chatId: 'chat1', ids: ['202222@s.whatsapp.net'] });   // other person, same chat
    const a2 = svc.startSession({ chatId: 'chat2', ids: ['201111@s.whatsapp.net'] });   // same person, other chat
    assert.strictEqual(svc.findSession('chat1', ['5551@lid']), a1);
    assert.strictEqual(svc.findSession('chat1', ['202222']), b1);
    assert.strictEqual(svc.findSession('chat2', ['201111']), a2);
    assert.strictEqual(svc.findSession('chat2', ['202222']), null, 'B has no session in chat2');
    assert.strictEqual(svc.findSession('chat3', ['201111']), null);
    assert.strictEqual(svc.findSession('chat1', []), null);
    assert.notStrictEqual(a1.dir, b1.dir); assert.notStrictEqual(a1.id, a2.id);
    svc.startSession({ chatId: 'chat3', ids: ['203333'] });
    assert.throws(() => svc.startSession({ chatId: 'chat4', ids: ['204444'] }), (e) => e.code === 'LIMIT_SESSIONS');
    assert.throws(() => svc.startSession({ chatId: 'chat4', ids: [] }), (e) => e.code === 'BAD_REQUEST');
  });
  test('isolation: clips only reach their own session; two accounts never share a folder or a clip', async () => {
    const acc1 = mkService({ run: fakeRun({ seconds: 1 }) }); const acc2 = mkService({ run: fakeRun({ seconds: 2 }) });
    assert.notStrictEqual(acc1.svc.baseDir, acc2.svc.baseDir);
    const a = acc1.svc.startSession({ chatId: CHAT, ids: U(1) }); const b = acc2.svc.startSession({ chatId: CHAT, ids: U(1) }); // same chat + same user, other account
    const a2 = acc1.svc.startSession({ chatId: CHAT, ids: U(2) });
    await acc1.svc.addClip(a, { open: fromBuffer(oggBytes()) }).done;
    await acc1.svc.addClip(a, { open: fromBuffer(oggBytes()) }).done;
    await acc2.svc.addClip(b, { open: fromBuffer(oggBytes()) }).done;
    assert.strictEqual(acc1.svc.status(a).clips, 2); assert.strictEqual(acc2.svc.status(b).clips, 1); assert.strictEqual(acc1.svc.status(a2).clips, 0);
    assert.ok(a.dir.startsWith(acc1.svc.baseDir) && b.dir.startsWith(acc2.svc.baseDir));
    assert.deepStrictEqual(acc1.dirs().length, 2); assert.deepStrictEqual(acc2.dirs().length, 1);
    acc1.svc.cancel(a);
    assert.strictEqual(acc1.svc.findSession(CHAT, U(1)), null); assert.ok(acc2.svc.findSession(CHAT, U(1)), 'the other account is untouched');
    assert.ok(fs.existsSync(b.dir) && fs.existsSync(a2.dir));
  });
  test('cancel deletes the session folder, also while a clip is still downloading; a new session can start', async () => {
    const m = mkService({ run: fakeRun() });
    const s = m.svc.startSession({ chatId: CHAT, ids: U(7) });
    await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done;
    const inflight = m.svc.addClip(s, { open: () => slowStream(oggBytes(), 200) });
    m.svc.cancel(s);
    assert.deepStrictEqual(m.dirs(), []);
    assert.strictEqual((await inflight.done).code, 'NOT_ACTIVE', 'cancelled, not "failed"');
    await sleep(100);
    assert.deepStrictEqual(m.dirs(), [], 'the in-flight clip left nothing behind');
    assert.throws(() => m.svc.addClip(s, { open: fromBuffer(oggBytes()) }), (e) => e.code === 'NOT_ACTIVE');
    await rejectsCode(() => finishWith(m.svc, s), 'NOT_ACTIVE');
    assert.ok(m.svc.startSession({ chatId: CHAT, ids: U(7) }), 'a new session can start right after');
  });
  test('inactive sessions expire (clock-driven), activity keeps them alive, the user is notified, files are deleted', async () => {
    let t = 1_000_000; const expired = [];
    const m = mkService({ run: fakeRun(), now: () => t, limits: { idleMs: 1000 } });
    const s = m.svc.startSession({ chatId: CHAT, ids: U(8), meta: { tag: 'x' }, onExpire: (info) => expired.push(info) });
    const quiet2 = m.svc.startSession({ chatId: CHAT, ids: U(9), onExpire: (info) => expired.push({ ...info, quiet: true }) });
    await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done;
    t += 600; m.svc.status(s); t += 600;                 // s was touched 600 ms ago; `quiet2` has been idle for 1200 ms
    assert.strictEqual(m.svc.sweep(), 1, 'only the session without activity expires');
    assert.deepStrictEqual(expired.map((e) => [e.chatId, !!e.quiet]), [[CHAT, true]]);
    assert.ok(m.svc.findSession(CHAT, U(8)), 'activity kept s alive');
    t += 500;                                            // now s has been idle for 1100 ms
    assert.strictEqual(m.svc.sweep(), 1);
    assert.deepStrictEqual(expired.map((e) => e.meta.tag), [undefined, 'x']);
    assert.deepStrictEqual(m.dirs(), []);
    assert.strictEqual(m.svc.findSession(CHAT, U(8)), null);
    assert.throws(() => m.svc.addClip(quiet2, { open: fromBuffer(oggBytes()) }), (e) => e.code === 'NOT_ACTIVE');
    assert.ok(m.svc.startSession({ chatId: CHAT, ids: U(8) }));
  });
  test('only one merge per session at a time; adding/cancelling while it runs is refused; TOO_FEW keeps the session', async () => {
    const m = mkService({ run: fakeRun() });
    const s = m.svc.startSession({ chatId: CHAT, ids: U(1) });
    await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done;
    await rejectsCode(() => finishWith(m.svc, s), 'TOO_FEW');
    assert.strictEqual(m.svc.status(s).state, 'collecting', 'still usable after TOO_FEW');
    await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done;
    let release; const gate = new Promise((r) => { release = r; });
    const first = m.svc.finish(s, async () => { await gate; return 'delivered'; });
    await sleep(20);
    await rejectsCode(() => m.svc.finish(s, async () => 'second'), 'BUSY');
    await rejectsCode(async () => m.svc.cancel(s), 'BUSY');
    assert.throws(() => m.svc.addClip(s, { open: fromBuffer(oggBytes()) }), (e) => e.code === 'BUSY');
    assert.ok(m.svc.findSession(CHAT, U(1)), 'still registered while merging');
    release();
    assert.strictEqual(await first, 'delivered');
    assert.deepStrictEqual(m.dirs(), []);
    assert.strictEqual(m.svc.findSession(CHAT, U(1)), null);
  });
  test('the same WhatsApp message delivered twice is added once', async () => {
    const m = mkService({ run: fakeRun() });
    const s = m.svc.startSession({ chatId: CHAT, ids: U(1) });
    assert.strictEqual((await m.svc.addClip(s, { open: fromBuffer(oggBytes()), sourceId: 'MSG1' }).done).ok, true);
    assert.throws(() => m.svc.addClip(s, { open: fromBuffer(oggBytes()), sourceId: 'MSG1' }), (e) => e.code === 'DUPLICATE');
    assert.strictEqual(m.svc.status(s).clips, 1);
  });
  test('ffmpeg failures: temp files are deleted whether decode fails, merge fails, ffmpeg is missing/killed, or sending fails', async () => {
    // decode refused by ffmpeg -> the clip is bad, nothing left behind, session alive
    let m = mkService({ run: fakeRun({ failDecode: ffmpegFailure() }) });
    let s = m.svc.startSession({ chatId: CHAT, ids: U(1) });
    assert.strictEqual((await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done).code, 'BAD_AUDIO');
    assert.deepStrictEqual(fs.readdirSync(s.dir), []);
    // ffmpeg missing (no numeric exit code) / killed by the time limit -> our problem, not the clip's
    for (const err of [new Error('ffmpeg غير مثبت أو غير موجود في PATH'), Object.assign(new Error('timed out'), { killed: true, signal: 'SIGKILL', code: null })]) {
      m = mkService({ run: fakeRun({ failDecode: err }) });
      s = m.svc.startSession({ chatId: CHAT, ids: U(1) });
      assert.strictEqual((await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done).code, 'PROCESS_FAILED');
      assert.deepStrictEqual(fs.readdirSync(s.dir), []);
    }
    // merge fails -> everything deleted, session closed
    m = mkService({ run: fakeRun({ failMerge: ffmpegFailure('Error initializing the muxer') }) });
    s = m.svc.startSession({ chatId: CHAT, ids: U(1) });
    for (let i = 0; i < 2; i++) await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done;
    await rejectsCode(() => finishWith(m.svc, s), 'PROCESS_FAILED');
    assert.deepStrictEqual(m.dirs(), []); assert.strictEqual(m.svc.findSession(CHAT, U(1)), null);
    // delivering fails (WhatsApp send error) -> everything deleted as well
    m = mkService({ run: fakeRun() });
    s = m.svc.startSession({ chatId: CHAT, ids: U(1) });
    for (let i = 0; i < 2; i++) await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done;
    await assert.rejects(() => m.svc.finish(s, async () => { throw new Error('send failed'); }), /send failed/);
    assert.deepStrictEqual(m.dirs(), []);
    // the download itself breaks halfway
    m = mkService({ run: fakeRun() });
    s = m.svc.startSession({ chatId: CHAT, ids: U(1) });
    const broken = async function* () { yield oggBytes(); throw new Error('connection reset'); };
    assert.strictEqual((await m.svc.addClip(s, { open: () => broken() }).done).code, 'DOWNLOAD_FAILED');
    assert.deepStrictEqual(fs.readdirSync(s.dir), []);
  });
  test('a merge that is too slow is bounded: the ffmpeg time limits are passed through and a hung download gives up', async () => {
    const calls = []; const m = mkService({ run: fakeRun({ calls }), limits: { downloadTimeoutMs: 80, decodeTimeoutMs: 1234, mergeTimeoutMs: 4321 } });
    const s = m.svc.startSession({ chatId: CHAT, ids: U(1) });
    const hang = { async *[Symbol.asyncIterator]() { await new Promise(() => {}); } };
    assert.strictEqual((await m.svc.addClip(s, { open: () => hang }).done).code, 'DOWNLOAD_FAILED');
    for (let i = 0; i < 2; i++) await m.svc.addClip(s, { open: fromBuffer(oggBytes()) }).done;
    await finishWith(m.svc, s);
    assert.deepStrictEqual(calls.map((c) => c.opts.timeoutMs), [1234, 1234, 4321]);
  });
  test('cleanup only ever touches this module\'s own session folders (s_<16 hex>) - nothing else in the folder is deleted', () => {
    const base = scratch(); const dir = path.join(base, 'audio-merge'); fs.mkdirSync(dir, { recursive: true });
    const orphan = path.join(dir, 's_0123456789abcdef'); fs.mkdirSync(orphan); fs.writeFileSync(path.join(orphan, 'c1.wav'), 'x');
    const foreignDir = path.join(dir, 'keep-me'); fs.mkdirSync(foreignDir); fs.writeFileSync(path.join(foreignDir, 'a.txt'), 'x');
    const lookalike = path.join(dir, 's_0123456789abcdeg'); fs.mkdirSync(lookalike);
    const note = path.join(dir, 'notes.txt'); fs.writeFileSync(note, 'x');
    const outside = path.join(base, 's_ffffffffffffffff'); fs.mkdirSync(outside);
    const svc = createAudioMergeService({ baseDir: dir, startTimer: false, log: quiet, run: fakeRun() }); // creating the service sweeps orphans of a crashed run
    assert.strictEqual(fs.existsSync(orphan), false);
    for (const p of [foreignDir, lookalike, note, outside]) assert.ok(fs.existsSync(p), `${p} must survive`);
    const live = svc.startSession({ chatId: CHAT, ids: U(1) });
    svc.sweep(); assert.ok(fs.existsSync(live.dir), 'a live session folder is never swept');
    svc.dispose();
    assert.strictEqual(fs.existsSync(live.dir), false);
    for (const p of [foreignDir, lookalike, note, outside]) assert.ok(fs.existsSync(p), `${p} must still survive`);
  });

  // ---------------------------------------------------------------- passive hook dispatcher
  test('passive hooks: only audio-bearing, non-disabled, active-group messages reach onMessage; failures never escape', async () => {
    const got = []; const logs = [];
    const asyncFail = { command: ['b'], onMessage: async () => { throw new Error('async boom'); } };
    const syncFail = { command: ['c'], onMessage: () => { throw new Error('sync boom'); } };
    const disabled = { command: ['d'], onMessage: () => got.push('disabled-ran') };
    const good = { command: ['a', 'a2'], onMessage: (ctx) => { got.push(ctx); } };
    let plugins = { a: good, a2: good, b: asyncFail, c: syncFail, d: disabled, other: { command: 'x', execute() {} } };
    const d = createPassiveDispatcher({
      getPlugins: () => plugins, isCommandDisabled: (c) => c === 'd', isGroupActive: (c) => c === 'ON@g.us',
      buildContext: (sock, msg) => (sock ? { BIDS: { pn: 'bot' }, sender: { pn: `${msg.key.remoteJid}!` } } : null), account: { id: 'acc' }, log: (...a) => logs.push(a.join(' ')),
    });
    const audio = { message: { audioMessage: {} }, key: { remoteJid: 'u@s.whatsapp.net' } };
    assert.strictEqual(d({ s: 1 }, audio, { chatId: 'u@s.whatsapp.net', isGroup: false }), 3, 'a (once, though it has two names), b, c; d is disabled');
    await sleep(10);
    assert.strictEqual(got.filter((g) => typeof g === 'object').length, 1);
    const ctx = got.find((g) => typeof g === 'object');
    assert.deepStrictEqual([ctx.BIDS.pn, ctx.sender.pn, ctx.account.id, ctx.msg, ctx.sock], ['bot', 'u@s.whatsapp.net!', 'acc', audio, { s: 1 }]);
    assert.ok(!got.includes('disabled-ran'));
    assert.ok(logs.some((l) => l.includes('async boom')) && logs.some((l) => l.includes('sync boom')), 'both failures were logged, not thrown');
    for (const m of [{ conversation: 'hi' }, { imageMessage: {} }, { extendedTextMessage: { text: '.cmd' } }, null, undefined]) {
      assert.strictEqual(d({ s: 1 }, { message: m, key: {} }, { chatId: 'c', isGroup: false }), 0);
    }
    assert.strictEqual(d({ s: 1 }, { ...audio, key: { remoteJid: 'OFF@g.us' } }, { chatId: 'OFF@g.us', isGroup: true }), 0, 'group not switched on for the bot');
    assert.strictEqual(d({ s: 1 }, { ...audio, key: { remoteJid: 'ON@g.us' } }, { chatId: 'ON@g.us', isGroup: true }), 3);
    assert.strictEqual(d(null, audio, { chatId: 'c', isGroup: false }), 0, 'no socket identity yet');
    plugins = { z: { command: 'z', onMessage: () => got.push('after-reload') } }; // a Hot Reload swaps the whole map
    assert.strictEqual(d({ s: 1 }, audio, { chatId: 'c', isGroup: false }), 1);
    assert.ok(got.includes('after-reload'));
    for (const m of [{ audioMessage: {} }, { documentMessage: {} }, { documentWithCaptionMessage: {} }, { ephemeralMessage: {} }, { viewOnceMessageV2: {} }]) assert.ok(looksLikeAudioCarrier(m));
  });

  // ---------------------------------------------------------------- the real plugin / loader / messages.js (child process)
  test('real plugin through the real loader and the real handlers/messages.js pipeline (child process)', () => {
    if (Number(process.versions.node.split('.')[0]) < 20) return 'SKIP module hooks need Node >= 20';
    if (!FF.ok) return 'SKIP needs ffmpeg (libmp3lame + pcm_s16le)';
    const work = scratch(); const account = path.join(work, 'accounts', 'acc-test');
    for (const d of ['data', 'cache', 'logs']) fs.mkdirSync(path.join(account, d), { recursive: true });
    const stubs = new URL(`file://${ROOT}/core/security/stubs.mjs`).href;
    const baileys = `export default {};export const jidDecode=(j)=>({user:String(j).split('@')[0].split(':')[0]});export const DisconnectReason={};
export const downloadContentFromMessage=async(node)=>{const f=globalThis.__astaFixtures?.get(node.__fixture);if(!f)throw new Error('no such media');
 if(f.delay)await new Promise((r)=>setTimeout(r,f.delay));const {Readable}=await import('node:stream');return Readable.from([f.bytes]);};`;
    const driver = `import { register } from 'node:module';
register(${JSON.stringify(stubs)});
register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(`export async function resolve(s,c,n){ if(s==='@whiskeysockets/baileys') return {url:'data:text/javascript,'+encodeURIComponent(${JSON.stringify(baileys)}),shortCircuit:true}; return n(s,c);}`)}));
await import(${JSON.stringify(import.meta.url)});`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', driver], {
      encoding: 'utf8', cwd: ROOT, timeout: 240_000,
      env: {
        ...process.env, ASTA_AUDIO_MERGE_CHILD: '1', ASTA_ACCOUNT_ID: 'acc-test', ASTA_ACCOUNT_ROOT_DIR: account,
        ASTA_ACCOUNT_DATA_DIR: path.join(account, 'data'), ASTA_ACCOUNT_CACHE_DIR: path.join(account, 'cache'), ASTA_ACCOUNT_LOGS_DIR: path.join(account, 'logs'),
        AUDIO_MERGE_MAX_CLIPS: '5', AUDIO_MERGE_MAX_CLIP_MB: '1', AUDIO_MERGE_MAX_CLIP_SECONDS: '5', AUDIO_MERGE_MAX_TOTAL_SECONDS: '12',
      },
    });
    if (process.env.AUDIO_MERGE_DEBUG) fs.writeFileSync(process.env.AUDIO_MERGE_DEBUG, `${r.stdout}\n${r.stderr}`);
    const out = `${r.stdout || ''}${r.stderr && /FAIL|Error/.test(r.stderr) ? `\n[stderr]\n${r.stderr.slice(-1500)}` : ''}`;
    for (const line of (r.stdout || '').split('\n')) if (/^(PASS|FAIL|SKIP) - /.test(line)) console.log(`    child> ${line}`);
    assert.strictEqual(r.status, 0, `child process failed:\n${out.slice(-4000)}`);
    assert.match(r.stdout, / 0 failed/);
  });
}

// =====================================================================================================
// Child: everything below runs with the REAL handlers/messages.js + handlers/plugins.js + the real plugin.
// =====================================================================================================
async function registerChildTests() {
  const dataDir = process.env.ASTA_ACCOUNT_DATA_DIR; const cacheDir = process.env.ASTA_ACCOUNT_CACHE_DIR; const rootDir = process.env.ASTA_ACCOUNT_ROOT_DIR;
  const KEY = Symbol.for('asta.audioMerge.service');
  const fx = {}; for (const n of Object.keys(SPECS)) if (canMake(n)) fx[n] = await fixture(n);
  const bigWav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(2 * 1024 * 1024 + 100, 1)]); // > the 1 MB test limit
  const garbage = Buffer.concat([Buffer.from('OggS'), Buffer.from(Array.from({ length: 700 }, (_, i) => (i * 53) % 249))]);

  globalThis.__astaFixtures = new Map();
  const reg = (key, bytes, delay = 0) => { globalThis.__astaFixtures.set(key, { bytes, delay }); return key; };
  for (const [n, f] of Object.entries(fx)) reg(n, f.bytes);
  reg('mp3slow', fx.mp3.bytes, 400); reg('garbage', garbage); reg('png', PNG); reg('bigwav', bigWav);

  const sent = [];
  const sock = {
    user: { id: '201000000099:7@s.whatsapp.net', lid: '99999:7@lid' }, ev: { on() {} },
    sendMessage: async (jid, content, opts) => { sent.push({ jid, content, opts }); return { key: { remoteJid: jid, id: `3EB0${'AB'.repeat(9)}` } }; },
  };
  const messages = await import(pathToFileURL(path.join(ROOT, 'handlers/messages.js')).href);
  const loader = await import(pathToFileURL(path.join(ROOT, 'handlers/plugins.js')).href);
  await messages.initializePlugins('#00ff00');

  const A = '201111111111@s.whatsapp.net'; const B = '202222222222@s.whatsapp.net'; const G1 = '120363000000000001@g.us'; const G2 = '120363000000000002@g.us';
  let counter = 0;
  const rid = (kind = 'user') => `${kind === 'bot' ? '3EB0' : kind === 'phone' ? 'A5' : 'AC'}${String(++counter).padStart(8, '0')}${'F'.repeat(8)}`;
  const base = (chat, from, id, fromMe) => ({ key: { remoteJid: chat, fromMe, id, ...(chat.endsWith('@g.us') ? { participant: from } : {}) }, pushName: 'T', messageTimestamp: Math.floor(Date.now() / 1000) });
  const node = (k, extra = {}) => ({ __fixture: k, mimetype: 'audio/ogg; codecs=opus', ptt: true, fileLength: fx[k]?.bytes.length, ...extra });
  const cmd = (text, { chat = A, from = A, quoted = null, fromMe = false } = {}) => ({
    ...base(chat, from, rid(fromMe ? 'phone' : 'user'), fromMe),
    message: quoted ? { extendedTextMessage: { text, contextInfo: { quotedMessage: quoted, stanzaId: 'Q', participant: from } } } : { conversation: text },
  });
  const voice = (k, { chat = A, from = A, fromMe = false, id, wrap = null, extra = {} } = {}) => {
    const inner = { audioMessage: node(k, extra) };
    return { ...base(chat, from, id || rid(fromMe ? 'phone' : 'user'), fromMe), message: wrap ? { [wrap]: { message: inner } } : inner };
  };
  const doc = (k, { chat = A, from = A, mimetype = 'audio/mpeg', fileName = 'x.mp3' } = {}) => ({ ...base(chat, from, rid(), false), message: { documentMessage: { __fixture: k, mimetype, fileName } } });
  const feed = (...msgs) => messages.handleMessages(sock, { messages: msgs });
  const mark = () => sent.length;
  const textsSince = (i) => sent.slice(i).map((s) => s.content?.text).filter(Boolean);
  const waitFor = async (pred, ms = 20_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (pred()) return true; await sleep(40); } throw new Error('timed out waiting; sent so far: ' + JSON.stringify(sent.slice(-6).map((s) => s.content?.text || Object.keys(s.content)))); };
  const quietFor = async (i, ms = 600) => { await sleep(ms); return textsSince(i); };
  const svc = () => globalThis[KEY];
  const baseDir = () => path.join(cacheDir, 'audio-merge');
  const folders = () => (fs.existsSync(baseDir()) ? fs.readdirSync(baseDir()) : []);
  const setGroups = (obj) => fs.writeFileSync(path.join(dataDir, 'groupStates.json'), JSON.stringify(obj));
  const setBot = (state) => { const p = path.join(rootDir, 'config.json'); fs.writeFileSync(`${p}.tmp`, JSON.stringify({ settings: { prefix: '.', bot: state, mode: 'public' } })); fs.renameSync(`${p}.tmp`, p); };
  const reset = async () => { svc()?.dispose(); setBot('on'); setGroups({ [G1]: true, [G2]: true }); await sleep(30); };
  const plugin = () => loader.getPlugins()['دمج_صوت'];
  plugin().cooldown = 0; // the cooldown has its own test; the other tests send the same command quickly
  const audioCount = () => sent.filter((x) => x.content?.audio).length;
  const finishAudio = () => sent.slice().reverse().find((s) => s.content?.audio);
  const startedText = (p = '.') => `🎙️ بدأ تجميع المقاطع الصوتية. ابعت باقي الفويسات بالترتيب، ولما تخلص اكتب ${p}إنهاء_الدمج.`;
  const NOSESSION = '❌ مفيش جلسة دمج صوتية نشطة.';
  const ready = (n) => `✅ تم إضافة المقطع رقم ${n}.`;
  const S = (k) => SPECS[k];

  test('the command loader registers every name on ONE handler with onMessage, no conflicts, category from the folder', () => {
    const p = loader.getPlugins();
    const names = ['دمج_صوت', 'دمجصوت', 'حالة_الدمج', 'إلغاء_الدمج', 'الغاء_الدمج', 'إنهاء_الدمج', 'انهاء_الدمج'];
    for (const n of names) assert.strictEqual(p[n], plugin(), n);
    assert.strictEqual(typeof plugin().onMessage, 'function'); assert.strictEqual(typeof plugin().execute, 'function');
    assert.strictEqual(plugin().category, 'ادوات'); assert.match(plugin().description, /MP3/);
    assert.deepStrictEqual([plugin().elite, plugin().lock, plugin().dev, plugin().group, plugin().prv], ['off', 'off', 'off', false, false]);
    assert.ok(!loader.getPluginIssues().some((i) => names.some((n) => i.includes(`"${n}"`))), 'no command conflicts: ' + loader.getPluginIssues().join(' | '));
    assert.ok(Object.keys(p).length > 20, 'the other plugins still load');
  });

  test('full flow: reply with دمج_صوت, send more voices/files, status, إنهاء_الدمج -> one MP3 (not a voice note), in order, folder empty', async () => {
    await reset(); const i = mark();
    feed(cmd('.دمج_صوت', { quoted: { audioMessage: node('ogg') } }));
    await waitFor(() => textsSince(i).length >= 2);
    assert.deepStrictEqual(textsSince(i), [startedText(), ready(1)]);
    feed(voice('mp3', { extra: { ptt: false, mimetype: 'audio/mpeg', contextInfo: { isForwarded: true } } }));
    await waitFor(() => textsSince(i).includes(ready(2)));
    feed(doc('wav', { mimetype: 'audio/wav', fileName: 'note.wav' }));
    await waitFor(() => textsSince(i).includes(ready(3)));
    feed(voice('flac', { wrap: 'ephemeralMessage' }));
    await waitFor(() => textsSince(i).includes(ready(4)));
    feed(cmd('.حالة_الدمج'));
    await waitFor(() => textsSince(i).some((t) => t.startsWith('📊 عدد المقاطع المجمعة: 4.')));
    feed(cmd('.إنهاء_الدمج'));
    await waitFor(() => textsSince(i).includes('✅ تم دمج المقاطع الصوتية بنجاح. اتفضل الملف النهائي.'));
    const a = finishAudio();
    assert.strictEqual(a.jid, A); assert.strictEqual(a.content.mimetype, 'audio/mpeg'); assert.strictEqual(a.content.ptt, false); assert.ok(Buffer.isBuffer(a.content.audio));
    assert.ok(a.opts.quoted, 'replies quote the user message');
    const info = await analyze(a.content.audio);
    assert.match(info.format, /Audio: mp3/);
    assert.ok(Math.abs(info.seconds - (S('ogg').sec + S('mp3').sec + S('wav').sec + S('flac').sec)) < 0.3, `duration ${info.seconds}`);
    assert.deepStrictEqual(dominantSequence(info.samples, [2, 3, 1, 1]), [440, 880, 660, 1100]);
    assert.deepStrictEqual(folders(), []);
    feed(cmd('.حالة_الدمج')); await waitFor(() => textsSince(i).at(-1) === NOSESSION);
  });
  test('texts for no session / not an audio reply / no reply; a new session can start after cancel', async () => {
    await reset(); let i = mark();
    feed(cmd('.حالة_الدمج'), cmd('.إنهاء_الدمج'), cmd('.إلغاء_الدمج'), cmd('.الغاء_الدمج'), cmd('.انهاء_الدمج'));
    await waitFor(() => textsSince(i).length >= 5);
    assert.deepStrictEqual(textsSince(i), Array(5).fill(NOSESSION));
    i = mark(); feed(cmd('.دمج_صوت'));
    await waitFor(() => textsSince(i).length >= 1);
    assert.strictEqual(textsSince(i)[0], '↩️ رد على رسالة صوتية بالأمر .دمج_صوت عشان تبدأ جلسة الدمج.');
    i = mark(); feed(cmd('.دمج_صوت', { quoted: { conversation: 'مش صوت' } }));
    await waitFor(() => textsSince(i).length >= 1);
    assert.strictEqual(textsSince(i)[0], '❌ الرسالة اللي رديت عليها مش صوت. رد على فويس أو ملف صوتي.');
    assert.strictEqual(svc()?.hasSessions() ?? false, false);
    i = mark(); feed(cmd('.دمجصوت', { quoted: { audioMessage: node('ogg') } })); await waitFor(() => textsSince(i).length >= 2);
    feed(cmd('.إلغاء_الدمج')); await waitFor(() => textsSince(i).includes('🗑️ تم إلغاء جلسة الدمج ومسحت كل المقاطع.'));
    assert.deepStrictEqual(folders(), []);
    i = mark(); feed(cmd('.دمج_صوت', { quoted: { audioMessage: node('wav') } })); await waitFor(() => textsSince(i).length >= 2);
    assert.deepStrictEqual(textsSince(i), [startedText(), ready(1)], 'a new session starts after a cancelled one');
  });
  test('bad clips in the middle of a session: corrupt / not-audio-but-named-mp3 / too big / too long -> clear message, nothing added, session carries on', async () => {
    const skip = need('mp3long'); if (skip) return skip;
    await reset(); const i = mark();
    feed(cmd('.دمج_صوت', { quoted: { audioMessage: node('ogg') } })); await waitFor(() => textsSince(i).length >= 2);
    const bad = '❌ المقطع ده تالف أو الصيغة مش مدعومة، ومتضافش.';
    feed(voice('garbage')); await waitFor(() => textsSince(i).filter((t) => t === bad).length >= 1);
    feed(doc('png')); await waitFor(() => textsSince(i).filter((t) => t === bad).length >= 2);
    feed(doc('bigwav', { mimetype: 'audio/wav', fileName: 'big.wav' })); await waitFor(() => textsSince(i).includes('❌ حجم المقطع كبير (الحد الأقصى 1 ميجا)، ومتضافش.'));
    feed(voice('mp3long')); await waitFor(() => textsSince(i).includes('❌ المقطع طويل (الحد الأقصى 1 دقيقة للمقطع)، ومتضافش.'));
    const j = mark(); feed(cmd('.حالة_الدمج')); await waitFor(() => textsSince(j).length >= 1);
    assert.ok(textsSince(j)[0].startsWith('📊 عدد المقاطع المجمعة: 1.'), 'still just the first clip');
    feed(voice('mp3')); await waitFor(() => textsSince(i).includes(ready(2)));
    const files = fs.readdirSync(path.join(baseDir(), folders()[0]));
    assert.deepStrictEqual(files.sort(), ['c1.wav', 'c6.wav'], 'only the two good clips remain (c2..c5 were refused and removed)');
    feed(cmd('.إلغاء_الدمج')); await waitFor(() => folders().length === 0);
  });
  test('messages that are not audio are ignored silently during a session (text, image, pdf)', async () => {
    await reset(); const i = mark();
    feed(cmd('.دمج_صوت', { quoted: { audioMessage: node('ogg') } })); await waitFor(() => textsSince(i).length >= 2);
    const j = mark();
    feed({ ...base(A, A, rid(), false), message: { conversation: 'مرحبا' } }, { ...base(A, A, rid(), false), message: { imageMessage: { caption: 'x' } } },
      { ...base(A, A, rid(), false), message: { documentMessage: { mimetype: 'application/pdf', fileName: 'a.pdf', __fixture: 'png' } } });
    assert.deepStrictEqual(await quietFor(j), []);
    assert.strictEqual(svc().status(svc().findSession(A, [A])).clips, 1);
  });
  test('arrival order is kept when voices arrive together and the first one is the slowest', async () => {
    await reset(); const i = mark();
    feed(cmd('.دمج_صوت', { quoted: { audioMessage: node('ogg') } })); await waitFor(() => textsSince(i).length >= 2);
    feed(voice('mp3slow'), voice('wav'), voice('flac'));      // same batch: the 400 ms download is first in line
    await waitFor(() => textsSince(i).includes(ready(4)));
    feed(cmd('.إنهاء_الدمج')); await waitFor(() => finishAudio() && textsSince(i).includes('✅ تم دمج المقاطع الصوتية بنجاح. اتفضل الملف النهائي.'));
    assert.deepStrictEqual(dominantSequence((await analyze(finishAudio().content.audio)).samples, [2, 3, 1, 1]), [440, 880, 660, 1100]);
  });
  test('isolation: users in one group, the same user in another chat - each session gets only its own clips', async () => {
    await reset(); const i = mark();
    feed(cmd('.دمج_صوت', { chat: G1, from: A, quoted: { audioMessage: node('ogg') } })); await waitFor(() => textsSince(i).length >= 2);
    const j = mark();
    feed(voice('mp3', { chat: G1, from: B }));                  // B has no session -> not A's
    feed(voice('mp3', { chat: G2, from: A }));                  // A has no session in G2
    assert.deepStrictEqual(await quietFor(j), []);
    feed(cmd('.دمج_صوت', { chat: G1, from: B, quoted: { audioMessage: node('ogg') } }));
    await waitFor(() => textsSince(j).filter((t) => t.startsWith('🎙️')).length >= 1 && textsSince(j).filter((t) => t === ready(1)).length >= 1);
    feed(voice('wav', { chat: G1, from: A }), voice('flac', { chat: G1, from: B }));
    await waitFor(() => textsSince(j).filter((t) => t === ready(2)).length >= 2);
    assert.strictEqual(svc().sessionCount(), 2);
    const n0 = audioCount();
    feed(cmd('.إنهاء_الدمج', { chat: G1, from: A })); await waitFor(() => audioCount() >= n0 + 1);
    const firstOut = finishAudio();
    feed(cmd('.إنهاء_الدمج', { chat: G1, from: B })); await waitFor(() => audioCount() >= n0 + 2);
    assert.deepStrictEqual(dominantSequence((await analyze(firstOut.content.audio)).samples, [2, 1]), [440, 660], 'A: ogg + wav');
    assert.deepStrictEqual(dominantSequence((await analyze(finishAudio().content.audio)).samples, [2, 1]), [440, 1100], 'B: ogg + flac');
    assert.deepStrictEqual(folders(), []);
    assert.ok(svc().baseDir.startsWith(cacheDir), 'files live in this account\'s own cache folder');
  });
  test('passive gates: bot OFF, group switched off, plugin disabled -> follow-up voices are not collected', async () => {
    await reset(); const i = mark();
    feed(cmd('.دمج_صوت', { chat: G1, from: A, quoted: { audioMessage: node('ogg') } })); await waitFor(() => textsSince(i).length >= 2);
    const status = () => svc().status(svc().findSession(G1, [A])).clips;
    setBot('off'); feed(voice('mp3', { chat: G1, from: A })); assert.deepStrictEqual(await quietFor(mark()), []); assert.strictEqual(status(), 1); setBot('on');
    setGroups({ [G1]: false }); feed(voice('mp3', { chat: G1, from: A })); assert.deepStrictEqual(await quietFor(mark()), []); assert.strictEqual(status(), 1); setGroups({ [G1]: true });
    const ps = await import(pathToFileURL(path.join(ROOT, 'handlers/pluginState.js')).href);
    const id = plugin().pluginId; ps.setDisabled(id, true, { commands: plugin().command, allowProtected: true });
    try { feed(voice('mp3', { chat: G1, from: A })); assert.deepStrictEqual(await quietFor(mark()), []); assert.strictEqual(status(), 1); } finally { ps.setDisabled(id, false, { commands: plugin().command, allowProtected: true }); }
    const j = mark(); feed(voice('mp3', { chat: G1, from: A })); await waitFor(() => textsSince(j).includes(ready(2)));
  });
  test('the bot\'s own sent audio is not collected, the owner\'s phone-sent audio is; a chat partner\'s audio is not the owner\'s', async () => {
    await reset(); const i = mark();
    feed(cmd('.دمج_صوت', { chat: A, fromMe: true, quoted: { audioMessage: node('ogg') } })); await waitFor(() => textsSince(i).length >= 2);
    const j = mark();
    feed(voice('mp3', { chat: A, fromMe: true, id: rid('bot') }));  // echo of something the bot itself sent
    feed(voice('wav', { chat: A, from: A }));                       // the other person in this private chat
    assert.deepStrictEqual(await quietFor(j), []);
    feed(voice('flac', { chat: A, fromMe: true }));                 // sent from the owner's phone
    await waitFor(() => textsSince(j).includes(ready(2)));
  });
  test('duplicates and limits: same message twice counts once; clip cap; total-length cap; folder still cleaned', async () => {
    const skip = need('mp3'); if (skip) return skip;
    await reset(); let i = mark();
    feed(cmd('.دمج_صوت', { quoted: { audioMessage: node('ogg') } })); await waitFor(() => textsSince(i).length >= 2);
    const m = voice('mp3', { id: 'DUP00001' }); feed(m); await waitFor(() => textsSince(i).includes(ready(2))); feed(m);
    assert.strictEqual(textsSince(i).filter((t) => t === ready(2)).length, 1);
    feed(voice('mp3')); await waitFor(() => textsSince(i).includes(ready(3)));            // 2 + 3 + 3 = 8 s
    feed(voice('wav')); await waitFor(() => textsSince(i).includes(ready(4)));            // 9 s
    feed(voice('flac')); await waitFor(() => textsSince(i).includes(ready(5)));           // 10 s, 5 clips = the cap
    feed(voice('wav')); await waitFor(() => textsSince(i).includes('❌ وصلت للحد الأقصى لعدد المقاطع (5). اكتب .إنهاء_الدمج أو .إلغاء_الدمج.'));
    feed(cmd('.إلغاء_الدمج')); await waitFor(() => folders().length === 0);
    await reset(); i = mark();
    feed(cmd('.دمج_صوت', { quoted: { audioMessage: node('mp3') } })); await waitFor(() => textsSince(i).length >= 2);
    for (const n of [2, 3]) { feed(voice('mp3')); await waitFor(() => textsSince(i).includes(ready(n))); }  // 9 s
    feed(voice('mp3')); await waitFor(() => textsSince(i).includes('❌ إجمالي مدة المقاطع هيعدّي الحد الأقصى (1 دقيقة)، والمقطع ده متضافش. اكتب .إنهاء_الدمج.'));
    feed(cmd('.إنهاء_الدمج')); await waitFor(() => finishAudio() && textsSince(i).includes('✅ تم دمج المقاطع الصوتية بنجاح. اتفضل الملف النهائي.'));
    assert.deepStrictEqual(folders(), []);
  });
  test('إنهاء_الدمج with a single clip keeps the session; an idle session expires, tells the user, and deletes its files', async () => {
    await reset(); const i = mark();
    feed(cmd('.دمج_صوت', { quoted: { audioMessage: node('ogg') } })); await waitFor(() => textsSince(i).length >= 2);
    feed(cmd('.إنهاء_الدمج')); await waitFor(() => textsSince(i).includes('⚠️ محتاج مقطعين على الأقل عشان أدمجهم. المقاطع الحالية: 1.'));
    assert.ok(svc().findSession(A, [A]), 'session kept');
    const real = Date.now; Date.now = () => real() + 3 * 3600_000;
    try { assert.strictEqual(svc().sweep(), 1); } finally { Date.now = real; }
    await waitFor(() => textsSince(i).some((t) => t.startsWith('⌛ جلسة الدمج انتهت')));
    assert.deepStrictEqual(folders(), []);
    const j = mark(); feed(cmd('.حالة_الدمج')); await waitFor(() => textsSince(j)[0] === NOSESSION);
  });
  test('the cooldown still protects the command; other commands and plain messages go through the normal pipeline untouched', async () => {
    await reset(); let i = mark();
    plugin().cooldown = 1000;
    try {
      feed(cmd('.حالة_الدمج')); await waitFor(() => textsSince(i).length >= 1);
      feed(cmd('.حالة_الدمج')); await sleep(500);
      assert.strictEqual(textsSince(i).length, 1, 'second call inside the cooldown is not executed');
      assert.ok(sent.slice(i).some((s) => s.content?.react?.text === '⏳'));
    } finally { plugin().cooldown = 0; }
    i = mark(); feed(cmd('.مشاكل', { chat: A, fromMe: true }));           // an unrelated, existing command (owner only)
    await waitFor(() => textsSince(i).length >= 1);
    assert.match(textsSince(i)[0], /مشاكل|برمجية/);
    i = mark(); feed({ ...base(A, A, rid(), false), message: { conversation: 'سلام' } }, cmd('.امر_مش_موجود'));
    assert.deepStrictEqual(await quietFor(i, 500), []);
  });
}

// =====================================================================================================
if (IS_CHILD) {
  await registerChildTests();
  const failures = await runQueue('child (real plugin + loader + messages.js)');
  process.exit(failures ? 1 : 0);
} else {
  registerParentTests();
  const failures = await runQueue('audioMerge');
  process.exit(failures ? 1 : 0);
}
