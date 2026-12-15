/**
 * utils/stickersPack.selftest.mjs - the "حزمه" command (plugins/ادوات/stickers-pack.js).
 * REAL: ffmpeg conversions of generated images, the ZIP writer (checked with the system unzip/python), the SSRF-safe
 *       downloader against local HTTP servers, the command flow, partial failures, time budget, pack splitting.
 * FAKE: Pinterest/Bing answers (no network here: the live endpoints are NOT exercised by this test), the WhatsApp
 *       socket and the WhatsApp media upload.
 * Run: node utils/stickersPack.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { createSafeHttp } from './safeHttp.js';
import { resolveFfmpegBinary, ffmpegHasWebp } from './ffmpeg.js';
import { webpInfo, makeSticker } from './stickerMaker.js';
import * as pack from '../plugins/ادوات/stickers-pack.js';

let passed = 0; let failed = 0; let skipped = 0;
const queue = [];
const test = (name, fn, needs = false) => queue.push([name, fn, needs]);
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asta-pk-test-'));
const HAVE = (() => { try { execFileSync(resolveFfmpegBinary(), ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })() && await ffmpegHasWebp();
const work = scratch();
const gen = (name, args) => { const f = path.join(work, name); execFileSync(resolveFfmpegBinary(), ['-y', '-v', 'error', ...args, f]); return fs.readFileSync(f); };
let PNG; let JPG; let GIF;
if (HAVE) {
  PNG = gen('a.png', ['-f', 'lavfi', '-i', 'testsrc=size=400x300', '-frames:v', '1']);
  JPG = gen('a.jpg', ['-f', 'lavfi', '-i', 'testsrc2=size=300x400', '-frames:v', '1']);
  GIF = gen('a.gif', ['-f', 'lavfi', '-i', 'testsrc=size=200x200:rate=10', '-t', '1']);
}
const silent = { error() {}, warn() {} };

// ---------------------------------------------------------------- search (fake answers)
const pinRes = (results, bookmark = '-end-') => ({ res: { headers: { getSetCookie: () => ['a=1; Path=/', 'b=2; Path=/'] } }, data: { resource_response: { data: { results }, bookmark } } });
const httpFor = (handler) => async (url, opts) => handler(String(url), opts);
test('pinterest: cookies, original/fallback sizes, gif vs still, paging, duplicates removed', async () => {
  const calls = [];
  const h = httpFor((url, opts) => {
    calls.push(url);
    if (url === 'https://www.pinterest.com') return { res: { headers: { getSetCookie: () => ['a=1; Path=/', 'b=2; Path=/'] } }, data: '' };
    const first = !calls.some((c) => c.includes('BaseSearch') && c !== url);
    return first
      ? pinRes([{ images: { orig: { url: 'https://i.pinimg.com/o1.jpg' } } }, { images: { '736x': { url: 'https://i.pinimg.com/m2.jpg' } } }, { images: { orig: { url: 'https://i.pinimg.com/g.gif' } } }, { images: {} }, { images: { orig: { url: 'javascript:x' } } }], 'NEXT')
      : pinRes([{ images: { orig: { url: 'https://i.pinimg.com/o1.jpg' } } }, { images: { orig: { url: 'https://i.pinimg.com/o3.png' } } }]);
  });
  const r = await pack.searchPinterest('cats', 50, { http: h });
  assert.deepStrictEqual(r.static, ['https://i.pinimg.com/o1.jpg', 'https://i.pinimg.com/m2.jpg', 'https://i.pinimg.com/o3.png']);
  assert.deepStrictEqual(r.animated, ['https://i.pinimg.com/g.gif']); assert.strictEqual(r.error, null);
  assert.ok(calls.some((c) => c.includes('cats')));
});
test('pinterest: no cookies / HTTP 403 / unexpected answer are reported, never thrown', async () => {
  const noCookie = await pack.searchPinterest('x', 5, { http: httpFor(() => ({ res: { headers: { getSetCookie: () => [] } }, data: '' })) });
  assert.ok(noCookie.error.includes('كوكيز') && !noCookie.static.length);
  const e403 = Object.assign(new Error('HTTP 403'), { status: 403 });
  const forbidden = await pack.searchPinterest('x', 5, { http: httpFor((url) => { if (url.includes('BaseSearch')) throw e403; return { res: { headers: { getSetCookie: () => ['a=1'] } }, data: '' }; }) });
  assert.ok(forbidden.error.includes('HTTP 403'));
  const odd = await pack.searchPinterest('x', 5, { http: httpFor((url) => (url.includes('BaseSearch') ? { data: { nope: 1 } } : { res: { headers: { getSetCookie: () => ['a=1'] } }, data: '' }) ) });
  assert.ok(odd.error.includes('غير متوقع'));
});
const bingHtml = (n) => Array.from({ length: n }, (_, i) => `<a class="iusc" style="x" m="{&quot;cid&quot;:&quot;c${i}&quot;,&quot;murl&quot;:&quot;https://site${i}.example.com/p/img${i}.jpg?a=1&amp;b=2&quot;,&quot;turl&quot;:&quot;https://tse${i}.mm.bing.net/th?id=${i}&quot;}"></a>`).join('\n');
test('bing: parses escaped result blobs (full url + thumbnail), decodes entities, pages, drops gifs; old layout still works', async () => {
  let page = 0;
  const h = httpFor(() => ({ data: page++ === 0 ? bingHtml(3) + '<a class="iusc" m="{&quot;murl&quot;:&quot;https://x.example.com/a.gif&quot;}"></a>' : '' }));
  const r = await pack.searchBing('cats', 10, { http: h });
  assert.strictEqual(r.length, 3); assert.strictEqual(r[0].url, 'https://site0.example.com/p/img0.jpg?a=1&b=2'); assert.strictEqual(r[0].thumb, 'https://tse0.mm.bing.net/th?id=0');
  const old = await pack.searchBing('cats', 10, { http: httpFor(() => ({ data: 'murl&quot;:&quot;https://old.example.com/z.png&quot;,' })) });
  assert.deepStrictEqual(old, [{ url: 'https://old.example.com/z.png', thumb: null }]);
  await assert.rejects(() => pack.searchBing('x', 5, { http: httpFor(() => { throw Object.assign(new Error('HTTP 429'), { status: 429 }); }) }));
});
test('search: Pinterest fails -> Bing is used; Pinterest partial -> topped up from Bing; both fail -> problems listed', async () => {
  const bing = async () => [{ url: 'https://b1.example.com/1.jpg', thumb: null }, { url: 'https://b2.example.com/2.jpg', thumb: null }];
  let r = await pack.searchImages('x', 3, { pinterest: async () => ({ static: [], animated: [], error: 'Pinterest: HTTP 403' }), bing });
  assert.strictEqual(r.via, 'Bing'); assert.strictEqual(r.static.length, 2); assert.deepStrictEqual(r.problems, ['Pinterest: HTTP 403']);
  r = await pack.searchImages('x', 3, { pinterest: async () => ({ static: ['https://p.example.com/1.jpg'], animated: [], error: null }), bing });
  assert.strictEqual(r.via, 'Pinterest + Bing'); assert.strictEqual(r.static.length, 3);
  r = await pack.searchImages('x', 3, { pinterest: async () => ({ static: [], animated: [], error: 'P' }), bing: async () => { throw Object.assign(new Error('x'), { status: 500 }); } });
  assert.strictEqual(r.static.length + r.animated.length, 0); assert.strictEqual(r.problems.length, 2);
});

// ---------------------------------------------------------------- download (real servers, safe client)
const servers = [];
const serve = (handler) => new Promise((resolve) => { const s = http.createServer(handler); servers.push(s); s.listen(0, '127.0.0.1', () => resolve(s.address().port)); });
const lookup = (host, o, cb) => cb(null, host === 'good.test' ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.0.0.5', family: 4 }]);
const testClient = () => createSafeHttp({ lookup, isPublic: (ip) => ip === '127.0.0.1' });
test('download: image bytes fetched with the safe client; html, oversize and internal redirects refused; temp dir empty', async () => {
  let port;
  port = await serve((req, res) => {
    if (req.url === '/ok') { res.setHeader('content-type', 'image/png'); return res.end(PNG || Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n'), Buffer.alloc(100)])); }
    if (req.url === '/html') { res.setHeader('content-type', 'text/html'); return res.end('<html>' + ' '.repeat(100)); }
    if (req.url === '/liar') { res.setHeader('content-type', 'image/png'); return res.end('<html>' + ' '.repeat(100)); }
    if (req.url === '/internal') { res.statusCode = 302; res.setHeader('location', `http://evil.test:${port}/ok`); return res.end(); }
    res.statusCode = 404; res.end();
  });
  const tmp = scratch(); const client = testClient(); const base = `http://good.test:${port}`;
  const buf = await pack.downloadImage(`${base}/ok`, { http: client, tmpRoot: tmp, ports: null });
  assert.ok(buf.length > 50);
  for (const p of ['/html', '/liar', '/internal', '/missing']) await assert.rejects(() => pack.downloadImage(`${base}${p}`, { http: client, tmpRoot: tmp, ports: null }), (e) => e.name === 'SafeHttpError', p);
  await assert.rejects(() => pack.downloadImage('http://127.0.0.1/x.png', { http: createSafeHttp(), tmpRoot: tmp }), (e) => e.code === 'BLOCKED_ADDRESS', 'production policy: loopback refused');
  await assert.rejects(() => pack.downloadImage('http://169.254.169.254/latest', { http: createSafeHttp(), tmpRoot: tmp }), (e) => e.code === 'BLOCKED_ADDRESS');
  assert.deepStrictEqual(fs.readdirSync(tmp), []);
});

// ---------------------------------------------------------------- pack building
test('buildPack: one failing image never stops the pack; counts are kept; the thumbnail is the fallback when the original fails', async () => {
  const items = [{ url: 'u1' }, { url: 'u2' }, { url: 'u3', thumb: 't3' }, { url: 'u4' }, { url: 'u5' }];
  const download = async (u) => { if (u === 'u2' || u === 'u3') throw new Error('down'); return Buffer.from(`img-${u}`); };
  const convert = async (b) => { if (String(b).includes('u4')) throw new Error('bad'); return { buffer: Buffer.from('W' + b), animated: false }; };
  const stats = { tried: 0, failed: 0, reasons: {}, timedOut: false };
  const out = await pack.buildPack(items, { count: 10, download, convert, stats });
  assert.deepStrictEqual(out.map((i) => String(i.src)), ['img-u1', 'img-t3', 'img-u5']);
  assert.deepStrictEqual([stats.tried, stats.failed], [5, 2]);
  const limited = await pack.buildPack(items, { count: 1, download, convert, stats: { tried: 0, failed: 0, reasons: {}, timedOut: false } });
  assert.strictEqual(limited.length, 1);
  const slowStats = { tried: 0, failed: 0, reasons: {}, timedOut: false }; let t = 0;
  const cut = await pack.buildPack(Array.from({ length: 12 }, (_, i) => ({ url: `u${i}` })), { count: 12, download: async (u) => Buffer.from(u), convert: async (b) => ({ buffer: b }), now: () => (t += 100), budgetMs: 250, stats: slowStats });
  assert.ok(slowStats.timedOut && cut.length > 0 && cut.length < 12, 'time budget stops the build and keeps what is ready');
});

// ---------------------------------------------------------------- command
function fakeSock() { const sent = []; const deleted = []; return { sent, deleted, sendMessage: async (jid, c) => { if (c.delete) { deleted.push(c.delete); return {}; } sent.push(c); return { key: { id: `s${sent.length}` } }; } }; }
const msg = { key: { remoteJid: '1@g.us', id: 'M' } };
const texts = (s) => s.sent.filter((c) => c.text).map((c) => c.text);
const okSearch = (n) => async () => ({ static: Array.from({ length: n }, (_, i) => ({ url: `https://i.example.com/${i}.jpg`, thumb: null })), animated: [], via: 'Pinterest', problems: [] });
test('REAL command flow: real ffmpeg conversion of png/jpg/gif; partial failures reported as "X of Y"; pack sent once; status removed', async () => {
  const sources = [PNG, JPG, GIF, Buffer.from('not an image at all'), PNG];
  const sent = []; const sock = fakeSock();
  const tmp = scratch();
  const cmd = pack.createPackCommand({
    search: okSearch(5), download: async (u) => { const i = Number(u.match(/(\d+)\.jpg/)[1]); return sources[i]; },
    convert: (b) => makeSticker(b, { tmpRoot: tmp }),
    sendPack: async (s, jid, m, items, query, o) => { sent.push({ items, query, o }); }, log: silent,
  });
  await cmd.execute({ sock, msg, args: ['cute', 'cats', '5'] });
  assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].query, 'cute cats');
  assert.strictEqual(sent[0].items.length, 4);
  assert.deepStrictEqual(sent[0].items.map((i) => i.isAnimated), [false, false, true, false]);
  for (const it of sent[0].items) { const info = webpInfo(it.buffer); assert.ok(info && it.buffer.length <= (it.isAnimated ? 500 : 100) * 1024); }
  assert.ok(texts(sock).some((t) => t.includes('جهزت 4 من 5') && t.includes('1 صورة اتخطّت')), texts(sock).join('|'));
  assert.strictEqual(sock.deleted.length, 1, 'the "searching" status message is removed');
  assert.deepStrictEqual(fs.readdirSync(tmp), [], 'no temp files left by the conversions');
}, true);
test('command: more than 30 stickers are split into several packs; a failed pack message falls back to single stickers; mode=pack surfaces the error', async () => {
  const mk = (over) => pack.createPackCommand({ search: okSearch(70), download: async () => Buffer.from('x'), convert: async () => ({ buffer: Buffer.from('W'), animated: false }), log: silent, ...over });
  const calls = []; const s1 = fakeSock();
  await mk({ sendPack: async (s, j, m, items, q, o) => calls.push([items.length, o.label]) }).execute({ sock: s1, msg, args: ['x', '70'] });
  assert.deepStrictEqual(calls, [[30, '1/3'], [30, '2/3'], [10, '3/3']]);
  const s2 = fakeSock(); const singles = [];
  await mk({ sendPack: async () => { throw new Error('relay failed'); }, sendMany: async (s, j, m, items) => { singles.push(items.length); return 15; } }).execute({ sock: s2, msg, args: ['x', '5'] });
  assert.ok(singles.length >= 1 && texts(s2).some((t) => t.includes('ملصق منفرد')));
  process.env.STICKER_PACK_MODE = 'pack';
  try { const s3 = fakeSock(); await mk({ sendPack: async () => { throw new Error('relay failed'); } }).execute({ sock: s3, msg, args: ['x', '3'] }); assert.ok(texts(s3).some((t) => t.includes('relay failed'))); }
  finally { delete process.env.STICKER_PACK_MODE; }
});
test('command: no results lists the reasons; nothing convertible explains what to check; usage text when no query', async () => {
  const s1 = fakeSock();
  await pack.createPackCommand({ search: async () => ({ static: [], animated: [], via: '', problems: ['Pinterest: HTTP 403', 'Bing: HTTP 429'] }), log: silent }).execute({ sock: s1, msg, args: ['zzz'] });
  assert.ok(texts(s1).at(-1).includes('HTTP 403') && texts(s1).at(-1).includes('HTTP 429'));
  const s2 = fakeSock();
  await pack.createPackCommand({ search: okSearch(3), download: async () => { throw new Error('x'); }, convert: async () => ({}), log: silent }).execute({ sock: s2, msg, args: ['zzz'] });
  assert.ok(texts(s2).at(-1).includes('تعذر تجهيز أي ملصق') && texts(s2).at(-1).includes('جربت 3'));
  const s3 = fakeSock(); await pack.createPackCommand({ log: silent }).execute({ sock: s3, msg, args: [] }); assert.ok(texts(s3)[0].includes('الاستخدام'));
  const s4 = fakeSock(); await pack.createPackCommand({ search: async () => { throw new Error('boom'); }, log: silent }).execute({ sock: s4, msg, args: ['q'] }); assert.ok(texts(s4).at(-1).includes('boom') && s4.deleted.length === 1);
});

// ---------------------------------------------------------------- the real archive
test('REAL: the sticker-pack ZIP is a valid archive with every sticker + the tray icon; tray/thumbnail work without sharp', async () => {
  let archive = null; let thumbBuf = null; const relayed = [];
  const sock = { relayMessage: async (jid, content) => { relayed.push(content); } };
  const stickers = [];
  for (const src of [PNG, JPG, GIF]) { const r = await makeSticker(src, { tmpRoot: scratch() }); stickers.push({ buffer: r.buffer, isAnimated: r.animated, src }); }
  await pack.sendStickerPack(sock, '1@g.us', msg, stickers, 'cats', {
    upload: async (s, buffer, o) => { if (o.hkdf.includes('Thumbnail')) thumbBuf = buffer; else archive = buffer; return { mediaKey: Buffer.alloc(32, 1), fileLength: buffer.length, fileSha256: Buffer.alloc(32, 2), fileEncSha256: Buffer.alloc(32, 3), directPath: '/x' }; },
  });
  const zipFile = path.join(work, 'pack.zip'); fs.writeFileSync(zipFile, archive);
  const t = spawnSync('python3', ['-c', 'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print("\\n".join(sorted(z.namelist())))', zipFile], { encoding: 'utf8' });
  assert.strictEqual(t.status, 0, t.stderr);
  const names = t.stdout.trim().split('\n');
  assert.strictEqual(names.filter((n) => n.endsWith('.webp')).length, 4, 'three stickers + tray icon'); assert.ok(names.includes('tray_icon.webp'));
  assert.ok(thumbBuf[0] === 0xff && thumbBuf[1] === 0xd8, 'JPEG thumbnail');
  const m = relayed[0].stickerPackMessage; assert.strictEqual(m.stickers.length, 3); assert.strictEqual(m.packDescription, 'cats'); assert.deepStrictEqual(m.stickers.map((x) => x.isAnimated), [false, false, true]);
}, true);

for (const [name, fn, needs] of queue) {
  if (needs && !HAVE) { console.log(`SKIP - ${name} (ffmpeg with libwebp not available)`); skipped++; continue; }
  try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
for (const s of servers) s.close();
fs.rmSync(work, { recursive: true, force: true });
console.log(`\nstickers-pack self-test: ${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
