/**
 * utils/download.selftest.mjs
 * The "تحميل" command and the safe HTTP client behind it: input validation, protocol and
 * address policy (private/loopback/link-local/IPv6/mapped, DNS rebinding, redirects), API error
 * handling, media URL validation, size / time limits, real file-type checks, locks and temp-file
 * cleanup, send failure, plugin registration shape. Local HTTP servers + a fake socket only;
 * nothing leaves this machine.
 * Run: node utils/download.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { SafeHttpError, checkUrl, createSafeHttp, isPublicAddress } from './safeHttp.js';
import { createDownloader, parseRequest, pickMedia, sniffMedia, validateSourceUrl } from './downloader.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let passed = 0; let failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asta-dl-test-'));
const rejectsCode = async (fn, code) => {
  try { await fn(); } catch (e) { assert.strictEqual(e.code, code, `expected ${code}, got ${e.code || e.message}`); return; }
  assert.fail(`expected ${code} but nothing was thrown`);
};

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200, 1)]);
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(200, 1)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 2)]);
const HTML = Buffer.from('<html><body>not media</body></html>'.padEnd(200, ' '));

// ================================================================ address policy
test('policy: public vs private/loopback/link-local/reserved addresses (v4, v6, mapped, 6to4, NAT64)', () => {
  const blocked = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', '2002:7f00:1::', 'ff02::1', '2001:db8::1', 'not-an-ip', ''];
  for (const ip of blocked) assert.strictEqual(isPublicAddress(ip), false, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.strictEqual(isPublicAddress(ip), true, ip);
});
test('policy: URL checks (protocol, credentials, port, IP literals, internal names, length)', () => {
  assert.ok(checkUrl('https://cdn.example.com/a.mp4'));
  for (const bad of ['http://cdn.example.com/a', 'ftp://x.com/a', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pw@cdn.example.com/a', 'https://cdn.example.com:8443/a',
    'https://127.0.0.1/a', 'https://[::1]/a', 'https://10.0.0.5/a', 'https://localhost/a', 'https://db.internal/a', 'https://printer.local/a', 'not a url', '', `https://x.com/${'a'.repeat(3000)}`]) {
    assert.throws(() => checkUrl(bad), (e) => e instanceof SafeHttpError, bad);
  }
  assert.throws(() => checkUrl('https://8.8.8.8/a'), (e) => e.code === 'BLOCKED_ADDRESS', 'IP literals refused unless explicitly allowed');
});
test('user link validation: http/https only, no credentials, no internal targets', () => {
  assert.ok(validateSourceUrl('https://www.tiktok.com/@a/video/1') && validateSourceUrl('http://youtu.be/x'));
  for (const bad of ['ftp://a.com/x', 'javascript:alert(1)', 'data:text/html,hi', 'https://u:p@a.com/x', 'http://localhost/x', 'http://127.0.0.1/x', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://192.168.0.1/', 'http://x.internal/']) {
    assert.throws(() => validateSourceUrl(bad), (e) => e instanceof SafeHttpError, bad);
  }
});
test('real file type is read from the bytes', () => {
  assert.strictEqual(sniffMedia(MP4), 'mp4'); assert.strictEqual(sniffMedia(M4A), 'm4a'); assert.strictEqual(sniffMedia(MP3), 'mp3');
  assert.strictEqual(sniffMedia(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(40)])), 'ogg');
  assert.strictEqual(sniffMedia(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(20)])), 'wav');
  assert.strictEqual(sniffMedia(HTML), null); assert.strictEqual(sniffMedia(Buffer.from('MZ\x90\x00')), null); assert.strictEqual(sniffMedia(Buffer.alloc(0)), null);
});
test('media selection: only valid https media of the requested type; unsafe urls skipped; mp4/mp3 preferred', () => {
  const data = {
    formats: [
      { type: 'video', url: 'http://cdn.example.com/a.mp4', ext: 'mp4' },
      { type: 'video', url: 'https://127.0.0.1/a.mp4', ext: 'mp4' },
      { type: 'video', url: 'https://user:p@cdn.example.com/a.mp4', ext: 'mp4' },
      { type: 'video', url: 'https://cdn.example.com:9000/a.mp4', ext: 'mp4' },
      { type: 'video', url: 'file:///etc/passwd', ext: 'mp4' },
      { type: 'audio', url: 'https://cdn.example.com/a.m4a', ext: 'm4a' },
      { type: 'video', url: 'https://cdn.example.com/b.webm', ext: 'webm' },
      { type: 'video', url: 'https://cdn.example.com/good.mp4', ext: 'mp4' },
      null, 'x', { type: 'video' },
    ],
    medias: [{ type: 'audio', url: 'https://cdn.example.com/a.mp3', ext: 'mp3' }],
    music: { type: 'audio', url: 'https://cdn.example.com/m.mp3', ext: 'mp3' },
  };
  assert.strictEqual(pickMedia(data, 'video').url, 'https://cdn.example.com/good.mp4');
  assert.strictEqual(pickMedia(data, 'audio').url, 'https://cdn.example.com/a.mp3');
  assert.strictEqual(pickMedia({ formats: [{ type: 'video', url: 'http://cdn.example.com/a.mp4' }] }, 'video'), null);
  assert.ok(pickMedia({ formats: [{ type: 'video', url: 'http://cdn.example.com/a.mp4' }] }, 'video', true));
  assert.strictEqual(pickMedia({}, 'video'), null); assert.strictEqual(pickMedia(null, 'audio'), null);
});

// =============================================================== safe http (real servers)
const servers = [];
function serve(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler); servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve(s.address().port));
  });
}
// 'good.test' resolves to loopback and is treated as public ONLY for this test client; 'evil.test' resolves to a private address.
const lookup = (host, opts, cb) => cb(null, host === 'good.test' ? [{ address: '127.0.0.1', family: 4 }] : host === 'rebind.test' ? [{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.5', family: 4 }] : [{ address: '10.0.0.5', family: 4 }]);
const client = () => createSafeHttp({ lookup, isPublic: (ip) => ip === '127.0.0.1' });
const POLICY = { protocols: ['http:'], ports: null };

test('http: JSON fetched; non-2xx carries status; invalid JSON and oversize rejected', async () => {
  const port = await serve((req, res) => {
    if (req.url === '/ok') { res.setHeader('content-type', 'application/json'); return res.end('{"success":true}'); }
    if (req.url === '/401') { res.statusCode = 401; return res.end('{"error":{"code":"BAD_KEY"}}'); }
    if (req.url === '/html') return res.end('<html>');
    if (req.url === '/big') return res.end('x'.repeat(5000));
    res.statusCode = 500; return res.end('oops');
  });
  const c = client(); const base = `http://good.test:${port}`;
  assert.deepStrictEqual((await c.getJson(`${base}/ok`, POLICY)).json, { success: true });
  await rejectsCode(() => c.getJson(`${base}/401`, POLICY), 'HTTP_STATUS');
  try { await c.getJson(`${base}/401`, POLICY); } catch (e) { assert.strictEqual(e.status, 401); assert.strictEqual(e.body.error.code, 'BAD_KEY'); }
  await rejectsCode(() => c.getJson(`${base}/500`, POLICY), 'HTTP_STATUS');
  await rejectsCode(() => c.getJson(`${base}/html`, POLICY), 'BAD_JSON');
  await rejectsCode(() => c.getJson(`${base}/big`, { ...POLICY, maxBytes: 1000 }), 'TOO_LARGE');
});
test('http: a host that resolves to a private address is refused at connect time (also DNS-rebinding style mixed answers)', async () => {
  const port = await serve((req, res) => res.end('secret'));
  const c = client();
  await rejectsCode(() => c.getJson(`http://evil.test:${port}/x`, POLICY), 'BLOCKED_ADDRESS');
  await rejectsCode(() => c.getJson(`http://rebind.test:${port}/x`, POLICY), 'BLOCKED_ADDRESS');
  const real = createSafeHttp(); // production policy
  await rejectsCode(() => real.getJson(`https://127.0.0.1/x`), 'BLOCKED_ADDRESS');
  await rejectsCode(() => real.getJson(`https://localhost/x`), 'BLOCKED_ADDRESS');
  await rejectsCode(() => real.getJson(`http://example.com/x`), 'BAD_PROTOCOL');
});
test('http: redirects are re-validated (public -> internal refused), limited, and loops stop', async () => {
  let port;
  port = await serve((req, res) => {
    if (req.url === '/to-internal') { res.statusCode = 302; res.setHeader('location', `http://evil.test:${port}/s`); return res.end(); }
    if (req.url === '/to-ip') { res.statusCode = 302; res.setHeader('location', `http://127.0.0.1:${port}/s`); return res.end(); }
    if (req.url === '/to-file') { res.statusCode = 302; res.setHeader('location', 'file:///etc/passwd'); return res.end(); }
    if (req.url === '/loop') { res.statusCode = 302; res.setHeader('location', '/loop'); return res.end(); }
    if (req.url === '/hop') { res.statusCode = 301; res.setHeader('location', '/final'); return res.end(); }
    res.setHeader('content-type', 'application/json'); return res.end('{"final":true}');
  });
  const c = client(); const base = `http://good.test:${port}`;
  await rejectsCode(() => c.getJson(`${base}/to-internal`, POLICY), 'BLOCKED_ADDRESS');
  await rejectsCode(() => c.getJson(`${base}/to-ip`, POLICY), 'BLOCKED_ADDRESS');
  await rejectsCode(() => c.getJson(`${base}/to-file`, POLICY), 'BAD_PROTOCOL');
  await rejectsCode(() => c.getJson(`${base}/loop`, POLICY), 'TOO_MANY_REDIRECTS');
  assert.deepStrictEqual((await c.getJson(`${base}/hop`, POLICY)).json, { final: true });
});
test('http: timeouts (stalled headers and stalled body) fail fast and leave no sockets or files', async () => {
  const port = await serve((req, res) => {
    if (req.url === '/nohead') return; // never answers
    res.setHeader('content-type', 'video/mp4'); res.write(MP4); // then stalls
  });
  const c = client(); const base = `http://good.test:${port}`; const dir = scratch();
  const t0 = Date.now();
  await rejectsCode(() => c.getJson(`${base}/nohead`, { ...POLICY, timeoutMs: 400 }), 'TIMEOUT');
  const file = path.join(dir, 'f.bin');
  await rejectsCode(() => c.downloadToFile(`${base}/stall`, file, { ...POLICY, timeoutMs: 600, maxBytes: 1e6 }), 'TIMEOUT');
  assert.ok(Date.now() - t0 < 4000, 'did not hang');
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'partial file removed');
});
test('http: download streams to a file, checks type from bytes, enforces size with and without Content-Length, removes bad files', async () => {
  const big = Buffer.concat([MP4, Buffer.alloc(300_000, 7)]);
  const port = await serve((req, res) => {
    if (req.url === '/video') { res.setHeader('content-type', 'video/mp4'); res.setHeader('content-length', MP4.length); return res.end(MP4); }
    if (req.url === '/declared-big') { res.setHeader('content-length', big.length); return res.end(big); }
    if (req.url === '/chunked-big') { res.setHeader('content-type', 'video/mp4'); res.write(big.subarray(0, 100_000)); setTimeout(() => res.end(big.subarray(100_000)), 20); return; }
    if (req.url === '/html') { res.setHeader('content-type', 'text/html'); return res.end(HTML); }
    if (req.url === '/lying') { res.setHeader('content-type', 'video/mp4'); return res.end(HTML); }
    res.statusCode = 404; return res.end('no');
  });
  const c = client(); const base = `http://good.test:${port}`; const dir = scratch(); const f = (n) => path.join(dir, n);
  const inspect = (head) => { const k = sniffMedia(head); if (k !== 'mp4') throw new SafeHttpError('BAD_TYPE', 'not mp4'); return k; };
  const r = await c.downloadToFile(`${base}/video`, f('ok.bin'), { ...POLICY, maxBytes: 1e6, inspect });
  assert.strictEqual(r.inspected, 'mp4'); assert.ok(fs.readFileSync(f('ok.bin')).equals(MP4));
  await rejectsCode(() => c.downloadToFile(`${base}/declared-big`, f('a.bin'), { ...POLICY, maxBytes: 100_000, inspect }), 'TOO_LARGE');
  await rejectsCode(() => c.downloadToFile(`${base}/chunked-big`, f('b.bin'), { ...POLICY, maxBytes: 100_000, inspect }), 'TOO_LARGE');
  await rejectsCode(() => c.downloadToFile(`${base}/html`, f('c.bin'), { ...POLICY, maxBytes: 1e6, inspect, validateHead: ({ contentType }) => { if (contentType.startsWith('text/')) throw new SafeHttpError('BAD_TYPE', 'text'); } }), 'BAD_TYPE');
  await rejectsCode(() => c.downloadToFile(`${base}/lying`, f('d.bin'), { ...POLICY, maxBytes: 1e6, inspect }), 'BAD_TYPE');
  await rejectsCode(() => c.downloadToFile(`${base}/missing`, f('e.bin'), { ...POLICY, maxBytes: 1e6, inspect }), 'HTTP_STATUS');
  assert.deepStrictEqual(fs.readdirSync(dir), ['ok.bin'], 'every failed download left nothing behind');
});

// ================================================================= the command
function fakeSock({ failVideo = false } = {}) {
  const sent = []; const files = [];
  return {
    sent, files,
    sendMessage: async (jid, content) => {
      if (failVideo && (content.video || content.audio)) throw new Error('upload failed');
      const media = content.video || content.audio;
      if (media) files.push({ path: media.url, existed: fs.existsSync(media.url), head: fs.readFileSync(media.url).subarray(0, 12) });
      sent.push({ jid, content });
    },
  };
}
const message = (n = 1, who = '201111111111@s.whatsapp.net') => ({ key: { remoteJid: '1@g.us', participant: who, id: `M${n}` } });
const texts = (sock) => sock.sent.filter((s) => s.content.text).map((s) => s.content.text);

function fakeHttp({ api, download } = {}) {
  const calls = { api: [], download: [] };
  return {
    calls,
    getJson: async (url, opts) => { calls.api.push({ url, opts }); if (api instanceof Error) throw api; return { status: 200, json: typeof api === 'function' ? api(url) : api }; },
    downloadToFile: async (url, dest, opts) => {
      calls.download.push({ url, dest, opts });
      if (download instanceof Error) throw download;
      const body = download || MP4; fs.writeFileSync(dest, body);
      const inspected = opts.inspect(body.subarray(0, 32), 'video/mp4');
      return { bytes: body.length, contentType: 'video/mp4', inspected };
    },
  };
}
const GOOD_API = { success: true, meta: { title: 'عنوان تجريبي' }, formats: [{ type: 'video', url: 'https://cdn.example.com/v.mp4', ext: 'mp4' }, { type: 'audio', url: 'https://cdn.example.com/a.mp3', ext: 'mp3' }] };
// no real yt-dlp / python is ever started by these tests: the "tool" is absent unless a test installs a fake one
const noTool = async () => { const e = new Error('spawn ENOENT'); e.code = 'ENOENT'; throw e; };
function dl(over = {}) {
  const dir = scratch();
  const http = over.http || fakeHttp({ api: GOOD_API });
  const d = createDownloader({ http, getApiKey: () => ('key' in over ? over.key : 'SECRET-KEY-123'), tmpDir: () => dir, log: { warn() {}, error() {} }, now: over.now, limits: { perUserIntervalMs: 0, ...(over.limits || {}) }, runTool: over.runTool || noTool, ffmpegRun: over.ffmpegRun || (async () => { throw new Error('no ffmpeg'); }), providerOrder: () => over.order || [] });
  return { d, http, dir };
}
const run = (d, sock, args, n = 1, who) => d.handle({ sock, msg: message(n, who), args, userKey: who || 'u1' });

test('command: valid video link -> API asked with the key in a header (not the URL), file sent, temp file removed', async () => {
  const { d, http, dir } = dl(); const sock = fakeSock();
  const r = await run(d, sock, ['فيديو', 'https://www.tiktok.com/@a/video/1']);
  assert.strictEqual(r.ok, true);
  const api = http.calls.api[0];
  assert.ok(api.url.startsWith('https://api.saveapi.org/v1/download?url=https%3A%2F%2Fwww.tiktok.com') && !api.url.includes('SECRET-KEY'));
  assert.strictEqual(api.opts.headers.Authorization, 'Bearer SECRET-KEY-123');
  const v = sock.sent.find((s) => s.content.video).content;
  assert.strictEqual(v.mimetype, 'video/mp4'); assert.ok(v.caption.includes('عنوان تجريبي'));
  assert.ok(sock.files[0].existed && sock.files[0].head.toString('latin1', 4, 8) === 'ftyp');
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'temp file deleted after sending');
});
test('command: audio request picks audio and sets the right mimetype from the real file', async () => {
  const { d, dir } = dl({ http: fakeHttp({ api: GOOD_API, download: MP3 }) }); const sock = fakeSock();
  assert.strictEqual((await run(d, sock, ['صوت', 'https://youtu.be/abc'])).ok, true);
  assert.strictEqual(sock.sent.find((s) => s.content.audio).content.mimetype, 'audio/mpeg'); assert.deepStrictEqual(fs.readdirSync(dir), []);
  const m4a = dl({ http: fakeHttp({ api: GOOD_API, download: M4A }) }); const s2 = fakeSock();
  await run(m4a.d, s2, ['صوت', 'https://youtu.be/abc']); assert.strictEqual(s2.sent.find((s) => s.content.audio).content.mimetype, 'audio/mp4');
});
test('command: wrong usage shows the usage text; leftover words or a missing link are refused', async () => {
  const { d } = dl(); const sock = fakeSock();
  for (const args of [[], ['فيديو'], ['رابط', 'https://a.com'], ['فيديو', 'https://a.com', 'extra'], ['فيديو', 'صوت']]) {
    const r = await run(d, sock, args); assert.strictEqual(r.reason, 'usage', JSON.stringify(args));
  }
  assert.ok(texts(sock)[0].includes('.تحميل فيديو') && texts(sock)[0].includes('.تحميل صوت'));
});
test('command: invalid link / forbidden protocol / local or internal address are refused BEFORE any request', async () => {
  const { d, http } = dl(); const sock = fakeSock();
  const cases = { 'not a url': '❌ الرابط غير صحيح.', 'ftp://a.com/x': 'نوع الرابط غير مسموح', 'javascript:alert(1)': 'نوع الرابط غير مسموح', 'file:///etc/passwd': 'نوع الرابط غير مسموح',
    'http://localhost/x': 'مش مسموح', 'http://127.0.0.1:8080/x': '', 'http://169.254.169.254/latest/meta-data': 'مش مسموح', 'http://[::1]/x': 'مش مسموح', 'http://10.0.0.1/': 'مش مسموح', 'https://user:pw@a.com/x': '❌ الرابط غير صحيح.' };
  let n = 0;
  for (const [link, expectText] of Object.entries(cases)) {
    const r = await run(d, sock, ['فيديو', link], ++n); assert.strictEqual(r.ok, false, link); assert.strictEqual(r.reason, 'bad_url', link);
    assert.ok(texts(sock).at(-1).includes(expectText), `${link} -> ${texts(sock).at(-1)}`);
  }
  assert.strictEqual(http.calls.api.length, 0, 'the service was never contacted');
});
test('command: NO SAVEAPI_KEY and no other source -> clear Arabic message (no variable names for users), nothing fetched', async () => {
  const { d, http } = dl({ key: '' }); const sock = fakeSock();
  const r = await run(d, sock, ['فيديو', 'https://a.com/v']);
  assert.strictEqual(r.reason, 'no_provider'); assert.ok(!/SAVEAPI|\.env|KEY|yt-dlp/i.test(texts(sock).join('\n'))); assert.strictEqual(http.calls.api.length, 0);
});
test('command: API failures are mapped to clear Arabic messages without leaking the key or raw bodies', async () => {
  const mk = (e) => dl({ http: fakeHttp({ api: e }) });
  const cases = [
    [new SafeHttpError('HTTP_STATUS', 'x', { status: 500 }), 'HTTP_500'],
    [new SafeHttpError('HTTP_STATUS', 'x', { status: 401 }), 'رفضت الطلب'],
    [new SafeHttpError('HTTP_STATUS', 'x', { status: 429 }), 'مشغولة'],
    [new SafeHttpError('HTTP_STATUS', 'x', { status: 400, body: { error: { code: 'UNSUPPORTED_URL' } } }), 'UNSUPPORTED_URL'],
    [new SafeHttpError('HTTP_STATUS', 'x', { status: 400, body: { error: { code: '<script>alert(1)</script>' } } }), 'HTTP_400'],
    [new SafeHttpError('TIMEOUT', 'x'), 'اتأخرت'],
    [new SafeHttpError('NETWORK', 'ECONNRESET with Bearer SECRET-KEY-123'), 'مقدرتش أوصل'],
    [new SafeHttpError('BAD_JSON', 'x'), 'رد غير صالح'],
    [new Error('weird'), 'حصل خطأ'],
  ];
  for (const [err, expected] of cases) {
    const { d } = mk(err); const sock = fakeSock(); const r = await run(d, sock, ['فيديو', 'https://a.com/v']);
    assert.strictEqual(r.ok, false); const all = texts(sock).join('\n');
    assert.ok(all.includes(expected), `${expected} <- ${all}`); assert.ok(!all.includes('SECRET-KEY') && !all.includes('<script>'));
  }
});
test('command: invalid or failed API payloads are handled (not object, success:false, no media, unsafe media only)', async () => {
  const sockOf = async (api) => { const { d } = dl({ http: fakeHttp({ api }) }); const s = fakeSock(); const r = await run(d, s, ['فيديو', 'https://a.com/v']); return { r, t: texts(s).join('\n') }; };
  assert.strictEqual((await sockOf('just a string')).r.reason, 'api_failed');
  assert.strictEqual((await sockOf(null)).r.reason, 'api_failed');
  assert.strictEqual((await sockOf([])).r.reason, 'api_failed');
  const f = await sockOf({ success: false, error: { code: 'RATE_LIMIT' } }); assert.ok(f.t.includes('RATE_LIMIT'));
  assert.strictEqual((await sockOf({ success: true })).r.reason, 'no_media');
  assert.strictEqual((await sockOf({ success: true, formats: [{ type: 'audio', url: 'https://cdn.example.com/a.mp3' }] })).r.reason, 'no_media', 'only audio offered for a video request');
  const unsafe = await sockOf({ success: true, formats: [{ type: 'video', url: 'https://127.0.0.1/a.mp4' }, { type: 'video', url: 'http://169.254.169.254/a.mp4' }, { type: 'video', url: 'file:///etc/passwd' }] });
  assert.strictEqual(unsafe.r.reason, 'no_media'); assert.ok(unsafe.t.includes('ملقتش'));
});
test('command: untrusted media url is never downloaded (the downloader is not even called)', async () => {
  const http = fakeHttp({ api: { success: true, formats: [{ type: 'video', url: 'https://internal.corp.local/a.mp4' }, { type: 'video', url: 'http://cdn.example.com/a.mp4' }] } });
  const { d } = dl({ http }); const sock = fakeSock();
  assert.strictEqual((await run(d, sock, ['فيديو', 'https://a.com/v'])).reason, 'no_media'); assert.strictEqual(http.calls.download.length, 0);
});
test('command: download failures (too large / timeout / wrong type / blocked / 5xx) map to Arabic messages and leave nothing behind', async () => {
  const cases = [[new SafeHttpError('TOO_LARGE', 'x'), 'أكبر من الحد'], [new SafeHttpError('TIMEOUT', 'x'), 'وقت طويل'], [new SafeHttpError('BAD_TYPE', 'x'), 'مش فيديو/صوت صالح'],
    [new SafeHttpError('BLOCKED_ADDRESS', 'x'), 'مش آمن'], [new SafeHttpError('TOO_MANY_REDIRECTS', 'x'), 'بيحوّل'], [new SafeHttpError('HTTP_STATUS', 'x', { status: 503 }), 'رجّع خطأ'], [new SafeHttpError('NETWORK', 'x'), 'فشل تحميل']];
  for (const [err, expected] of cases) {
    const { d, dir } = dl({ http: fakeHttp({ api: GOOD_API, download: err }) }); const sock = fakeSock();
    const r = await run(d, sock, ['فيديو', 'https://a.com/v']); assert.strictEqual(r.reason, 'download_error');
    assert.ok(texts(sock).join('\n').includes(expected), expected); assert.deepStrictEqual(fs.readdirSync(dir), []);
  }
});
test('command: a file that is not the requested real type is rejected (html as video, mp3 as video, video as audio)', async () => {
  for (const [mode, body] of [['فيديو', HTML], ['فيديو', MP3], ['صوت', HTML]]) {
    const { d, dir } = dl({ http: fakeHttp({ api: GOOD_API, download: body }) }); const sock = fakeSock();
    const r = await run(d, sock, [mode, 'https://a.com/v']);
    assert.strictEqual(r.ok, false, mode); assert.strictEqual(sock.sent.filter((s) => s.content.video || s.content.audio).length, 0); assert.deepStrictEqual(fs.readdirSync(dir), []);
  }
});
test('command: size limits and policy passed to the downloader (video 64MB, audio 32MB, https/443 only, deadline)', async () => {
  const http = fakeHttp({ api: GOOD_API }); const { d } = dl({ http });
  await run(d, fakeSock(), ['فيديو', 'https://a.com/v']); await run(d, fakeSock(), ['صوت', 'https://a.com/v'], 2, 'u2');
  const [v, a] = http.calls.download;
  assert.strictEqual(v.opts.maxBytes, 64 * 1024 * 1024); assert.strictEqual(a.opts.maxBytes, 32 * 1024 * 1024);
  assert.deepStrictEqual(v.opts.protocols, ['https:']); assert.deepStrictEqual(v.opts.ports, [443]); assert.ok(v.opts.timeoutMs <= 120_000);
  assert.ok(http.calls.api[0].opts.timeoutMs <= 30_000);
});
test('command: WhatsApp send failure -> clear message, temp file still deleted', async () => {
  const { d, dir } = dl(); const sock = fakeSock({ failVideo: true });
  const r = await run(d, sock, ['فيديو', 'https://a.com/v']);
  assert.strictEqual(r.reason, 'send_failed'); assert.ok(texts(sock).join('\n').includes('فشل إرساله على واتساب')); assert.deepStrictEqual(fs.readdirSync(dir), []);
});
test('command: repeated / parallel requests are throttled and locks are released even after errors', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const slow = { calls: { api: [], download: [] }, getJson: async () => { await gate; return { json: GOOD_API }; }, downloadToFile: async (u, dest, o) => { fs.writeFileSync(dest, MP4); return { inspected: o.inspect(MP4.subarray(0, 32)) }; } };
  let t = 1_000_000; const { d } = dl({ http: slow, now: () => t, limits: { perUserIntervalMs: 20_000, maxConcurrent: 2 } });
  const s1 = fakeSock(); const first = run(d, s1, ['فيديو', 'https://a.com/1'], 1, 'userA');
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual((await run(d, fakeSock(), ['فيديو', 'https://a.com/1'], 2, 'userA')).reason, 'busy_user');
  const s3 = fakeSock(); const other = run(d, s3, ['فيديو', 'https://a.com/2'], 3, 'userB'); await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual((await run(d, fakeSock(), ['فيديو', 'https://a.com/3'], 4, 'userC')).reason, 'busy_global');
  release(); assert.strictEqual((await first).ok, true); assert.strictEqual((await other).ok, true);
  assert.strictEqual((await run(d, fakeSock(), ['فيديو', 'https://a.com/1'], 5, 'userA')).reason, 'rate', 'pause between requests');
  t += 25_000; assert.strictEqual((await run(d, fakeSock(), ['فيديو', 'https://a.com/1'], 6, 'userA')).ok, true, 'allowed again after the pause');
  const failing = dl({ http: fakeHttp({ api: new SafeHttpError('TIMEOUT', 'x') }) });
  for (let i = 0; i < 4; i++) assert.strictEqual((await run(failing.d, fakeSock(), ['فيديو', 'https://a.com/v'], i, 'same')).reason, 'api_error', 'lock released after each failure');
});
test('plugin file: exports what handlers/plugins.js needs (execute), keeps the command name and usage', async () => {
  const mod = await import(new URL('../plugins/ادوات/download.js', import.meta.url));
  assert.strictEqual(typeof mod.default.execute, 'function'); assert.ok(mod.default.AstaPlugin);
  assert.strictEqual(mod.default.AstaPlugin.command, 'تحميل'); assert.strictEqual(mod.default.AstaPlugin.acceptsLinks, true);
  const src = fs.readFileSync(path.join(HERE, '..', 'plugins', 'ادوات', 'download.js'), 'utf8');
  assert.ok(!/SAVEAPI_KEY\s*=|Bearer\s+[A-Za-z0-9]{8,}/.test(src), 'no key in the source');
});

test('request parsing: mode words and synonyms, link alone means video, link inside <> or with trailing punctuation, quoted message link, leftovers refused', () => {
  assert.deepStrictEqual(parseRequest(['فيديو', 'https://a.com/x']), { mode: 'video', link: 'https://a.com/x' });
  assert.deepStrictEqual(parseRequest(['صوت', 'https://a.com/x']), { mode: 'audio', link: 'https://a.com/x' });
  assert.deepStrictEqual(parseRequest(['mp3', 'https://a.com/x']), { mode: 'audio', link: 'https://a.com/x' });
  assert.deepStrictEqual(parseRequest(['video', 'https://a.com/x']), { mode: 'video', link: 'https://a.com/x' });
  assert.deepStrictEqual(parseRequest(['https://a.com/x']), { mode: 'video', link: 'https://a.com/x' });
  assert.deepStrictEqual(parseRequest(['https://a.com/x', 'صوت']), { mode: 'audio', link: 'https://a.com/x' });
  assert.deepStrictEqual(parseRequest(['صوت', '<https://a.com/x>.']), { mode: 'audio', link: 'https://a.com/x' });
  assert.deepStrictEqual(parseRequest(['https://a.com/x،']), { mode: 'video', link: 'https://a.com/x' });
  assert.deepStrictEqual(parseRequest(['صوت'], 'بص على ده https://b.com/v?id=1 حلو'), { mode: 'audio', link: 'https://b.com/v?id=1' });
  assert.deepStrictEqual(parseRequest([], 'https://b.com/v'), { mode: 'video', link: 'https://b.com/v' });
  assert.strictEqual(parseRequest(['https://typed.com'], 'https://quoted.com').link, 'https://typed.com', 'what was typed wins over the quoted text');
  assert.strictEqual(parseRequest(['فيديو'], 'no link here').link, null);
  assert.strictEqual(parseRequest([]).link, null);
  assert.strictEqual(parseRequest(['فيديو', 'https://a.com', 'extra']).link, null);
  assert.strictEqual(parseRequest(['فيديو', 'صوت']).link, null);
  assert.strictEqual(parseRequest(['فيديو', 'notalink']).link, 'notalink', 'a lone odd token still gets the "invalid link" answer, not the usage');
  assert.strictEqual(parseRequest('صوت https://a.com/x').link, 'https://a.com/x', 'a plain string works too');
});
test('command: only a link means video, and the link in the replied message works with or without a mode word', async () => {
  const { d } = dl(); const sock = fakeSock();
  let r = await run(d, sock, ['https://www.tiktok.com/@a/video/1'], 1);
  assert.strictEqual(r.ok, true);
  assert.ok(sock.sent.some((s) => s.content.video));
  r = await d.handle({ sock, msg: message(4), args: [], userKey: 'u4', quoted: 'شوف ده https://www.tiktok.com/@a/video/4 تحفة' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(sock.sent.filter((s) => s.content.video).length, 2);
  const audio = dl({ http: fakeHttp({ api: GOOD_API, download: MP3 }) }); const asock = fakeSock();
  r = await audio.d.handle({ sock: asock, msg: message(2), args: ['صوت'], userKey: 'u2', quoted: 'شوف ده https://www.tiktok.com/@a/video/2 تحفة' });
  assert.strictEqual(r.ok, true);
  assert.ok(asock.sent.some((s) => s.content.audio));
  assert.ok(audio.http.calls.api[0].url.includes('tiktok.com%2F%40a%2Fvideo%2F2'));
  r = await d.handle({ sock, msg: message(3), args: [], userKey: 'u3', quoted: 'مفيش رابط هنا' });
  assert.strictEqual(r.reason, 'usage');
  assert.ok(texts(sock).at(-1).includes('رد على رسالة فيها رابط'));
});
test('command: a quoted link is validated exactly like a typed one (internal addresses refused before any request)', async () => {
  const { d, http } = dl(); const sock = fakeSock();
  const r = await d.handle({ sock, msg: message(1), args: [], userKey: 'u1', quoted: 'http://169.254.169.254/latest/meta-data' });
  assert.strictEqual(r.reason, 'bad_url');
  assert.strictEqual(http.calls.api.length, 0);
});
test('errors: normal users see the friendly message only; a developer also gets the technical reason, and the console log always has it', async () => {
  const logs = [];
  const http = fakeHttp({ api: new SafeHttpError('HTTP_STATUS', 'bad', { status: 401, body: { error: { code: 'INVALID_KEY' } } }) });
  const dir = scratch();
  const d = createDownloader({ http, getApiKey: () => 'SECRET-KEY-123', tmpDir: () => dir, runTool: noTool, ffmpegRun: async () => { throw new Error('x'); }, log: { warn: (...a) => logs.push(a.join(' ')), error() {} }, limits: { perUserIntervalMs: 0 } });
  const user = fakeSock(); const dev = fakeSock();
  await d.handle({ sock: user, msg: message(1), args: ['https://a.com/x'], userKey: 'u1' });
  await d.handle({ sock: dev, msg: message(2), args: ['https://a.com/x'], userKey: 'u2', verbose: true });
  assert.ok(texts(user).at(-1).includes('رفضت الطلب') && !texts(user).at(-1).includes('🛠️') && !texts(user).at(-1).includes('401'));
  assert.ok(texts(dev).at(-1).includes('🛠️ saveapi: HTTP_STATUS 401 INVALID_KEY'));
  assert.ok(logs.some((l) => l.includes('HTTP_STATUS 401')));
  assert.ok(![...texts(user), ...texts(dev), ...logs].some((t) => t.includes('SECRET-KEY-123')), 'the key never appears anywhere');
});
test('missing key: users are told to contact the admin, a developer is told exactly what to add', async () => {
  const { d } = dl({ key: undefined }); const user = fakeSock(); const dev = fakeSock();
  await d.handle({ sock: user, msg: message(1), args: ['https://a.com/x'], userKey: 'u1' });
  await d.handle({ sock: dev, msg: message(2), args: ['https://a.com/x'], userKey: 'u2', verbose: true });
  assert.ok(texts(user).at(-1).includes('كلّم مسؤول البوت') && !texts(user).at(-1).includes('SAVEAPI_KEY'));
  assert.ok(texts(dev).at(-1).includes('SAVEAPI_KEY') && texts(dev).at(-1).includes('.env'));
});
test('diagnose: reports key, DNS and the service answer step by step without revealing the key', async () => {
  const mk = (over = {}) => {
    const http = over.http || fakeHttp({ api: GOOD_API });
    const d = createDownloader({ http, getApiKey: () => ('key' in over ? over.key : 'SECRET-KEY-123'), tmpDir: () => scratch(), runTool: noTool, ffmpegRun: async () => { throw new Error('x'); }, log: { warn() {}, error() {} }, dnsLookup: over.dnsLookup || (async () => [{ address: '104.18.1.1', family: 4 }]) });
    return { d, http };
  };
  let { d, http } = mk(); let sock = fakeSock();
  await d.diagnose({ sock, msg: message(1), link: '' });
  let out = texts(sock)[0];
  assert.ok(out.includes('SAVEAPI_KEY: موجود (طوله 14)') && out.includes('DNS api.saveapi.org: ✅') && out.includes('الاتصال بالخدمة: ✅'));
  assert.ok(!out.includes('SECRET-KEY-123'));
  assert.ok(!http.calls.api[0].url.includes('url='), 'without a link the service is only pinged');
  ({ d, http } = mk()); sock = fakeSock();
  await d.diagnose({ sock, msg: message(2), link: 'https://www.tiktok.com/@a/video/1' });
  out = texts(sock)[0];
  assert.ok(out.includes('نجح الطلب') && out.includes('فيديو: 1') && out.includes('اختيار فيديو آمن: ✅'), out);
  assert.strictEqual(http.calls.download.length, 0, 'nothing is downloaded by the check');
  ({ d } = mk({ key: undefined, http: fakeHttp({ api: new SafeHttpError('HTTP_STATUS', 'x', { status: 401 }) }), dnsLookup: async () => { const e = new Error('nx'); e.code = 'ENOTFOUND'; throw e; } })); sock = fakeSock();
  await d.diagnose({ sock, msg: message(3), link: '' });
  out = texts(sock)[0];
  assert.ok(out.includes('SAVEAPI_KEY: ❌ مش موجود') && out.includes('DNS api.saveapi.org: ❌ ENOTFOUND') && out.includes('HTTP 401') && out.includes('المفتاح مرفوض'), out);
  ({ d } = mk({ http: fakeHttp({ api: new SafeHttpError('TIMEOUT', 'slow') }) })); sock = fakeSock();
  await d.diagnose({ sock, msg: message(4), link: 'not a link' });
  out = texts(sock)[0];
  assert.ok(out.includes('الرابط اللي كتبته مش صالح') && out.includes('❌ TIMEOUT'), out);
});
test('plugin file: the diagnostic subcommand is for developers only, everybody else gets the normal flow', async () => {
  const mod = await import('../plugins/ادوات/download.js');
  const sentTo = [];
  const sock = { sendMessage: async (jid, content) => { sentTo.push(content.text || ''); } };
  const base = { key: { remoteJid: '1@s.whatsapp.net', participant: '201@s.whatsapp.net', id: 'X' }, message: { conversation: 'x' } };
  const savedKey = process.env.SAVEAPI_KEY;
  process.env.SAVEAPI_KEY = 'PLUGIN-KEY';
  try {
    await mod.execute({ sock, msg: { ...base, isHardcodedOwner: true }, args: ['فحص'], sender: { pn: '201@s.whatsapp.net' } });
    assert.ok(sentTo.at(-1).includes('فحص خدمة التحميل'));
    await mod.execute({ sock, msg: { ...base, isHardcodedOwner: false }, args: ['فحص'], sender: { pn: '202@s.whatsapp.net' } });
    assert.ok(sentTo.at(-1).includes('الرابط غير صحيح'), 'a normal user typing فحص just goes through the normal flow');
    assert.ok(!sentTo.at(-1).includes('فحص خدمة التحميل'));
  } finally {
    if (savedKey === undefined) delete process.env.SAVEAPI_KEY; else process.env.SAVEAPI_KEY = savedKey;
  }
});

for (const [name, fn] of queue) {
  try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
for (const s of servers) s.closeAllConnections?.();
for (const s of servers) s.close();
console.log(`\ndownload self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
