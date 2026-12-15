/**
 * utils/downloadProviders.selftest.mjs - the "تحميل" command WITHOUT a mandatory SAVEAPI_KEY:
 * provider selection, direct media links, the local yt-dlp provider (a fake tool that writes real files),
 * fallback between providers, safety (no shell, reduced env, SSRF/DNS, DRM/login refusal), cleanup, and
 * "success only after a real file was sent". Nothing leaves this machine.
 * Run: node utils/downloadProviders.selftest.mjs
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SafeHttpError } from './safeHttp.js';
import { createDownloader, looksLikeDirectMedia, reducedEnv, classifyToolFailure } from './downloader.js';

let passed = 0; let failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asta-dlp-test-'));

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(300, 1)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(300, 2)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(300, 3)]);
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(300, 1)]);

function fakeSock({ failSend = false } = {}) {
  const sent = []; const files = [];
  return {
    sent, files,
    sendMessage: async (jid, content) => {
      if (failSend && (content.video || content.audio)) throw new Error('upload failed');
      const media = content.video || content.audio;
      if (media) files.push({ existed: fs.existsSync(media.url), size: fs.statSync(media.url).size });
      sent.push({ jid, content });
    },
  };
}
const message = (n = 1) => ({ key: { remoteJid: '1@g.us', participant: '201111111111@s.whatsapp.net', id: `M${n}` } });
const texts = (sock) => sock.sent.filter((s) => s.content.text).map((s) => s.content.text);

/** A fake yt-dlp: answers --version, and on a download writes `body` to the path given by -o (extension from `ext`). */
function fakeTool({ version = '2026.01.01', body = MP4, ext = 'mp4', title = 'عنوان من الأداة', fail = null, empty = false } = {}) {
  const calls = [];
  const run = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    if (args.includes('--version')) { if (version === null) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return { stdout: `${version}\n`, stderr: '' }; }
    if (fail) { const e = new Error('exit 1'); e.stderr = fail; throw e; }
    const out = args[args.indexOf('-o') + 1].replace('%(ext)s', ext);
    fs.writeFileSync(out, empty ? Buffer.alloc(0) : body);
    return { stdout: `${title}\n`, stderr: '' };
  };
  run.calls = calls;
  return run;
}
const noApi = { calls: { api: [], download: [] }, getJson: async () => { throw new Error('the API must not be called'); }, downloadToFile: async () => { throw new Error('no direct download expected'); } };
function mk(over = {}) {
  const dir = scratch();
  const http = over.http || noApi;
  const d = createDownloader({
    http, getApiKey: () => over.key, tmpDir: () => dir, log: { warn() {}, error() {} },
    runTool: over.runTool || fakeTool(), ffmpegRun: over.ffmpegRun || (async () => ({})),
    dnsLookup: over.dnsLookup || (async () => [{ address: '93.184.216.34', family: 4 }]),
    limits: { perUserIntervalMs: 0, ...(over.limits || {}) }, providerOrder: () => over.order || [],
  });
  return { d, dir, http };
}
let n = 0;
const run = (d, sock, args, who) => d.handle({ sock, msg: message(++n), args, userKey: who || `u${n}` });
const GOOD_API = { success: true, meta: { title: 'SaveAPI title' }, formats: [{ type: 'video', url: 'https://cdn.example.com/v.mp4', ext: 'mp4' }, { type: 'audio', url: 'https://cdn.example.com/a.mp3', ext: 'mp3' }] };
function apiHttp({ api = GOOD_API, download = MP4, downloadFails = null } = {}) {
  const calls = { api: [], download: [] };
  return {
    calls,
    getJson: async (url, opts) => { calls.api.push({ url, opts }); if (api instanceof Error) throw api; return { status: 200, json: api }; },
    downloadToFile: async (url, dest, opts) => {
      calls.download.push({ url, dest, opts });
      if (downloadFails) throw downloadFails;
      fs.writeFileSync(dest, download);
      return { bytes: download.length, inspected: opts.inspect(download.subarray(0, 32)) };
    },
  };
}

test('NO SAVEAPI_KEY: a normal link is downloaded with the local tool, as video and as audio, and the temp dir is empty afterwards', async () => {
  const { d, dir } = mk({ key: undefined });
  const v = fakeSock();
  const r = await run(d, v, ['فيديو', 'https://www.tiktok.com/@a/video/1']);
  assert.deepStrictEqual([r.ok, r.provider], [true, 'ytdlp']);
  assert.ok(v.files[0].existed && v.files[0].size > 0);
  assert.ok(v.sent.find((s) => s.content.video).content.caption.includes('عنوان من الأداة'));
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  const a = mk({ key: undefined, runTool: fakeTool({ body: M4A, ext: 'm4a' }) });
  const s2 = fakeSock();
  assert.strictEqual((await run(a.d, s2, ['صوت', 'https://youtu.be/abc'])).ok, true);
  assert.strictEqual(s2.sent.find((s) => s.content.audio).content.mimetype, 'audio/mp4');
  assert.deepStrictEqual(fs.readdirSync(a.dir), []);
});

test('the tool is started safely: no shell, fixed argument list, `--` before the link, no login/cookie/DRM options, no secrets in its environment', async () => {
  const tool = fakeTool();
  process.env.SAVEAPI_KEY = 'SECRET-ENV-KEY'; process.env.DASHBOARD_ADMIN_PASSWORD = 'SECRET-PASS';
  try {
    const { d } = mk({ runTool: tool });
    await run(d, fakeSock(), ['فيديو', 'https://www.tiktok.com/@a/video/1?x=1&y=;rm -rf /']);
    const call = tool.calls.find((c) => !c.args.includes('--version'));
    assert.ok(Array.isArray(call.args));
    assert.strictEqual(call.args[call.args.indexOf('--') + 1], 'https://www.tiktok.com/@a/video/1?x=1&y=;rm%20-rf%20/', 'the link is ONE argument, after --');
    const flat = call.args.join(' ');
    for (const bad of ['--cookies', '--username', '--password', '--netrc', '--allow-unplayable-formats', '--exec', '--cookies-from-browser']) assert.ok(!flat.includes(bad), bad);
    assert.ok(call.args.includes('--ignore-config') && call.args.includes('--no-playlist') && call.args.includes('--max-filesize'));
    assert.strictEqual(call.args[call.args.indexOf('--max-filesize') + 1], '64M');
    const envText = JSON.stringify(call.opts.env);
    assert.ok(!envText.includes('SECRET') && call.opts.env.PATH !== undefined);
    assert.ok(call.opts.timeoutMs > 0 && call.opts.cwd);
  } finally { delete process.env.SAVEAPI_KEY; delete process.env.DASHBOARD_ADMIN_PASSWORD; }
  assert.ok(!('SAVEAPI_KEY' in reducedEnv({ SAVEAPI_KEY: 'x', PATH: '/bin' })));
});

test('fallback: the first source fails -> the next one is used (yt-dlp fails -> SaveAPI succeeds), and the user sees success only once', async () => {
  const http = apiHttp();
  const { d, dir } = mk({ key: 'K', http, runTool: fakeTool({ fail: 'ERROR: Unable to download webpage: network timed out' }) });
  const sock = fakeSock();
  const r = await run(d, sock, ['فيديو', 'https://www.tiktok.com/@a/video/1']);
  assert.deepStrictEqual([r.ok, r.provider], [true, 'saveapi']);
  assert.strictEqual(http.calls.api.length, 1);
  assert.strictEqual(sock.sent.filter((s) => s.content.video).length, 1);
  assert.ok(!texts(sock).some((t) => /❌/.test(t)), 'no failure text for a download that finally worked');
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('fallback the other way: SaveAPI fails, yt-dlp serves it; SaveAPI stays optional and is NOT called without a key', async () => {
  const http = apiHttp({ api: new SafeHttpError('HTTP_STATUS', 'x', { status: 500 }) });
  const { d } = mk({ key: 'K', http, order: ['saveapi', 'ytdlp'] });
  const r = await run(d, fakeSock(), ['https://youtu.be/x']);
  assert.deepStrictEqual([r.ok, r.provider], [true, 'ytdlp']);
  const http2 = apiHttp(); const m = mk({ key: '', http: http2 });
  await run(m.d, fakeSock(), ['https://youtu.be/x']);
  assert.strictEqual(http2.calls.api.length, 0, 'no key -> SaveAPI is never asked');
});

test('every source fails: one clear message (developers also get the whole chain), nothing sent as success, temp dir clean', async () => {
  const http = apiHttp({ api: new SafeHttpError('HTTP_STATUS', 'x', { status: 401 }) });
  const { d, dir } = mk({ key: 'K', http, runTool: fakeTool({ fail: 'ERROR: something odd' }) });
  const user = fakeSock(); const dev = fakeSock();
  const r = await run(d, user, ['https://youtu.be/x']);
  assert.strictEqual(r.ok, false); assert.deepStrictEqual(r.providers, ['ytdlp', 'saveapi']);
  assert.ok(!user.sent.some((s) => s.content.video || s.content.audio));
  assert.ok(!texts(user).at(-1).includes('🛠️'));
  await d.handle({ sock: dev, msg: message(99), args: ['https://youtu.be/x'], userKey: 'dev', verbose: true });
  assert.ok(/🛠️ ytdlp: .* → saveapi: HTTP_STATUS 401/.test(texts(dev).at(-1)), texts(dev).at(-1));
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('direct media links need no key and no tool; the real file type is verified; an unexpected type is refused', async () => {
  assert.ok(looksLikeDirectMedia('https://cdn.example.com/a/b/clip.MP4?x=1') && !looksLikeDirectMedia('https://youtu.be/abc') && !looksLikeDirectMedia('nope'));
  const http = apiHttp({ download: MP3 });
  const { d, dir } = mk({ key: undefined, http, runTool: fakeTool({ version: null }) });
  const sock = fakeSock();
  const r = await run(d, sock, ['صوت', 'https://cdn.example.com/song.mp3']);
  assert.deepStrictEqual([r.ok, r.provider], [true, 'direct']);
  assert.strictEqual(http.calls.api.length, 0); assert.strictEqual(http.calls.download[0].url, 'https://cdn.example.com/song.mp3');
  assert.deepStrictEqual(http.calls.download[0].opts.ports, [80, 443]);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  const wrong = mk({ key: undefined, http: apiHttp({ download: Buffer.from('<html>' + ' '.repeat(300)) }), runTool: fakeTool({ version: null }) });
  const s2 = fakeSock();
  const bad = await run(wrong.d, s2, ['فيديو', 'https://cdn.example.com/fake.mp4']);
  assert.strictEqual(bad.ok, false); assert.ok(/مش فيديو MP4 صالح/.test(texts(s2).at(-1)));
  assert.ok(!s2.sent.some((s) => s.content.video));
});

test('a direct link that is blocked (internal address) never reaches any provider; the user link check still comes first', async () => {
  const { d } = mk({ key: 'K', http: apiHttp() }); const sock = fakeSock();
  assert.strictEqual((await run(d, sock, ['https://127.0.0.1/a.mp4'])).reason, 'bad_url');
  assert.strictEqual((await run(d, sock, ['http://localhost/a.mp4'])).reason, 'bad_url');
});

test('yt-dlp is never given an internal host: DNS answers are checked first (private / mixed answers refused)', async () => {
  const tool = fakeTool();
  for (const addrs of [[{ address: '10.0.0.5', family: 4 }], [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]]) {
    const { d } = mk({ runTool: tool, dnsLookup: async () => addrs });
    const sock = fakeSock();
    const r = await run(d, sock, ['https://evil.example.com/watch']);
    assert.strictEqual(r.ok, false); assert.ok(texts(sock).at(-1).includes('مش مسموح'));
  }
  assert.ok(!tool.calls.some((c) => !c.args.includes('--version')), 'the tool was never started for them');
});

test('protected / private content is refused and explained (DRM, login) - no attempt to get around it; DRM stops the chain', async () => {
  const http = apiHttp();
  const drm = mk({ key: 'K', http, runTool: fakeTool({ fail: 'ERROR: [generic] This video is DRM protected' }) });
  const s1 = fakeSock(); const r1 = await run(drm.d, s1, ['https://example.com/v']);
  assert.strictEqual(r1.reason, 'protected'); assert.ok(texts(s1).at(-1).includes('DRM')); assert.strictEqual(http.calls.api.length, 0, 'DRM is final: no other source is tried');
  const login = mk({ runTool: fakeTool({ fail: 'ERROR: Sign in to confirm you are not a bot. Use --cookies' }) });
  const s2 = fakeSock(); const r2 = await run(login.d, s2, ['https://example.com/v']);
  assert.strictEqual(r2.reason, 'auth_required'); assert.ok(texts(s2).at(-1).includes('خاص أو محتاج تسجيل دخول'));
  assert.ok(!texts(s2).at(-1).includes('--cookies'), 'raw tool output is never shown to users');
  assert.strictEqual(classifyToolFailure('ERROR: Unsupported URL: https://x').reason, 'unsupported');
});

test('a result that is empty or not the requested type is never reported as success', async () => {
  const empty = mk({ runTool: fakeTool({ empty: true }) }); const s1 = fakeSock();
  const r1 = await run(empty.d, s1, ['https://example.com/v']);
  assert.strictEqual(r1.ok, false); assert.ok(!s1.sent.some((s) => s.content.video));
  const webmNoFfmpeg = mk({ runTool: fakeTool({ body: WEBM, ext: 'webm' }), ffmpegRun: async () => { throw new Error('missing'); } }); const s2 = fakeSock();
  const r2 = await run(webmNoFfmpeg.d, s2, ['https://example.com/v']);
  assert.strictEqual(r2.ok, false); assert.strictEqual(r2.reason, 'bad_type'); assert.deepStrictEqual(fs.readdirSync(webmNoFfmpeg.dir), []);
});

test('webm video is converted to mp4 with ffmpeg (arguments, not a shell string) and then sent', async () => {
  const ffCalls = [];
  const ffmpegRun = async (args) => { ffCalls.push(args); if (args.includes('-version')) return {}; fs.writeFileSync(args[args.length - 1], MP4); return {}; };
  const { d, dir } = mk({ runTool: fakeTool({ body: WEBM, ext: 'webm' }), ffmpegRun });
  const sock = fakeSock();
  const r = await run(d, sock, ['https://example.com/v']);
  assert.strictEqual(r.ok, true);
  const conv = ffCalls.find((a) => !a.includes('-version'));
  assert.ok(Array.isArray(conv) && conv.includes('libx264') && conv.at(-1).endsWith('converted.mp4'));
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('size limit: a file over the limit is refused (final), even if the tool produced it', async () => {
  const { d, dir } = mk({ runTool: fakeTool({ body: Buffer.concat([MP4, Buffer.alloc(2 * 1024 * 1024)]) }), limits: { maxVideoMb: 1 } });
  const sock = fakeSock();
  const r = await run(d, sock, ['https://example.com/v']);
  assert.strictEqual(r.reason, 'too_large'); assert.ok(texts(sock).at(-1).includes('أكبر من الحد'));
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('tool timeout is reported as a timeout and cleans up', async () => {
  const tool = async (cmd, args) => { if (args.includes('--version')) return { stdout: '1\n', stderr: '' }; const e = new Error('timed out'); e.killed = true; e.signal = 'SIGKILL'; throw e; };
  const { d, dir } = mk({ runTool: tool });
  const sock = fakeSock();
  const r = await run(d, sock, ['https://example.com/v']);
  assert.strictEqual(r.reason, 'timeout'); assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('send failure: a clear message, never a success, and the files are still removed', async () => {
  const { d, dir } = mk({ runTool: fakeTool() }); const sock = fakeSock({ failSend: true });
  const r = await run(d, sock, ['https://example.com/v']);
  assert.strictEqual(r.reason, 'send_failed'); assert.ok(texts(sock).at(-1).includes('فشل إرساله'));
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('parallel / repeated requests are still limited (one per user, global cap) and released after errors', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const slow = async (cmd, args, opts) => { if (args.includes('--version')) return { stdout: '1\n', stderr: '' }; await gate; const out = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4'); fs.writeFileSync(out, MP4); return { stdout: 't\n', stderr: '' }; };
  const { d } = mk({ runTool: slow, limits: { maxConcurrent: 1 } });
  const a = fakeSock(); const b = fakeSock(); const c = fakeSock();
  const first = run(d, a, ['https://example.com/1'], 'same');
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual((await run(d, b, ['https://example.com/2'], 'same')).reason, 'busy_user');
  assert.strictEqual((await run(d, c, ['https://example.com/3'], 'other')).reason, 'busy_global');
  release(); assert.strictEqual((await first).ok, true);
  assert.strictEqual((await run(d, fakeSock(), ['https://example.com/4'], 'same')).ok, true, 'locks released');
});

test('diagnose: lists yt-dlp, ffmpeg, direct links and the key (without showing it) and the working order', async () => {
  const { d } = mk({ key: 'SECRET-KEY-123', runTool: fakeTool(), http: { ...apiHttp(), getJson: async () => ({ status: 200, json: GOOD_API }) } });
  const sock = fakeSock();
  await d.diagnose({ sock, msg: message(1), link: '' });
  const out = texts(sock)[0];
  assert.ok(out.includes('yt-dlp: ✅ موجود (2026.01.01)') && out.includes('ffmpeg: ✅') && out.includes('ytdlp ← saveapi') && !out.includes('SECRET-KEY-123'), out);
  const none = mk({ key: '', runTool: fakeTool({ version: null }), http: { ...apiHttp(), getJson: async () => { throw new SafeHttpError('TIMEOUT', 'x'); } } });
  const s2 = fakeSock(); await none.d.diagnose({ sock: s2, msg: message(2), link: '' });
  assert.ok(texts(s2)[0].includes('yt-dlp: ❌ مش موجود') && texts(s2)[0].includes('SAVEAPI_KEY: ❌ مش موجود (اختياري') && texts(s2)[0].includes('مفيش'), texts(s2)[0]);
});

for (const [name, fn] of queue) {
  try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
}
console.log(`\ndownload providers self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
