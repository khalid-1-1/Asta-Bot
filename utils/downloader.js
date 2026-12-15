/**
 * utils/downloader.js
 * -----------------------------------------------------------------------
 * Logic of the "تحميل" command (plugins/ادوات/download.js is a thin wrapper).
 *
 *   .تحميل فيديو <رابط>      .تحميل صوت <رابط>
 *
 * Flow: validate the user's link -> pick the download PROVIDERS that can serve
 * it (no API key is required) -> try them in order, falling to the next one
 * when one fails -> verify the real file type from its first bytes -> send it
 * -> always delete every temp file/dir and release the locks.
 *
 * Providers (utils/downloader.js, createProviders):
 *   direct  a link that points straight at a media file (.mp4 .mp3 .m4a ...):
 *           streamed through utils/safeHttp.js (public addresses only,
 *           DNS-pinned, redirects re-checked, size/time caps), file type verified.
 *   ytdlp   the free local tool yt-dlp (PATH / YTDLP_PATH / Termux / python -m
 *           yt_dlp). Started WITHOUT a shell, with a fixed argument list, a
 *           private temp dir, a reduced environment, size and time limits.
 *           No cookies/login options are ever passed and DRM formats are not
 *           requested, so protected or private content is simply refused.
 *   saveapi the previous service; used only when SAVEAPI_KEY exists
 *           (key sent in a header, never logged or shown).
 * Order: direct first for direct media links, then yt-dlp, then SaveAPI
 * (override with ASTA_DOWNLOAD_PROVIDERS=saveapi,ytdlp,direct).
 * "Success" is only reported after a real, non-empty file was created AND sent.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns';
import { execFile } from 'node:child_process';
import { SafeHttpError, checkUrl, createSafeHttp, isPublicAddress } from './safeHttp.js';
import { resolveFfmpegBinary } from './ffmpeg.js';

const API_URL = 'https://api.saveapi.org/v1/download';
const MB = 1024 * 1024;

export const USAGE =
  '📥 *طريقة الاستخدام*\n\n' +
  '• {prefix}تحميل فيديو https://رابط-الفيديو\n' +
  '• {prefix}تحميل صوت https://رابط-الفيديو\n' +
  '• {prefix}تحميل https://رابط (فيديو تلقائي)\n' +
  '• أو رد على رسالة فيها رابط واكتب: {prefix}تحميل صوت';

const envMb = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 && n <= 500 ? n : fallback;
};

// ------------------------------------------------------------ file type sniffing

/** Real type from the first bytes (the extension / Content-Type are never trusted alone). */
export function sniffMedia(head) {
  const b = Buffer.isBuffer(head) ? head : Buffer.from(head || []);
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') {
    const brand = b.toString('latin1', 8, 12);
    return /^(M4A |M4B |F4A )/.test(brand) ? 'm4a' : 'mp4';
  }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
  if (b.length >= 3 && b.toString('latin1', 0, 3) === 'ID3') return 'mp3';
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return (b[1] & 0x06) === 0 ? 'aac' : 'mp3';
  if (b.length >= 4 && b.toString('latin1', 0, 4) === 'OggS') return 'ogg';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE') return 'wav';
  if (b.length >= 4 && b.toString('latin1', 0, 4) === 'fLaC') return 'flac';
  return null;
}
const AUDIO_MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg; codecs=opus', wav: 'audio/wav', aac: 'audio/aac', flac: 'audio/flac' };
const VIDEO_KINDS = new Set(['mp4']);

const BAD_CONTENT_TYPE = /^(text\/|application\/(json|xml|xhtml|javascript)|image\/svg)/;

// ------------------------------------------------------------- input / API data

const VIDEO_WORDS = new Set(['فيديو', 'فديو', 'video', 'mp4']);
const AUDIO_WORDS = new Set(['صوت', 'اوديو', 'أوديو', 'audio', 'mp3']);
const LINK_START = /^[<(\[{"']*https?:\/\//i;
const LINK_IN_TEXT = /https?:\/\/[^\s<>"']+/i;
const cleanLink = (value) => String(value || '').trim().replace(/^[<(\[{"']+/, '').replace(/[>)\]}"',.;:!?،؛؟]+$/, '');

/**
 * Reads what the user typed: an optional mode word (video by default) and a link, which may also
 * come from the message they replied to. Returns link=null (show the usage) when there is none
 * or when there are leftover words.
 */
export function parseRequest(args, quoted = '') {
  const words = (Array.isArray(args) ? args : String(args || '').split(/\s+/)).map((w) => String(w).trim()).filter(Boolean);
  let mode = null;
  const rest = [];
  for (const word of words) {
    const lower = word.toLowerCase();
    if (!mode && VIDEO_WORDS.has(lower)) mode = 'video';
    else if (!mode && AUDIO_WORDS.has(lower)) mode = 'audio';
    else rest.push(word);
  }
  let link = rest.find((w) => LINK_START.test(w)) ?? null;
  if (link === null && rest.length === 1 && !VIDEO_WORDS.has(rest[0].toLowerCase()) && !AUDIO_WORDS.has(rest[0].toLowerCase())) link = rest[0];
  if (link === null && rest.length === 0) link = String(quoted || '').match(LINK_IN_TEXT)?.[0] ?? null;
  const extra = rest.filter((w) => w !== link).length;
  if (link === null || extra > 0) return { mode: mode || 'video', link: null };
  return { mode: mode || 'video', link: cleanLink(link) };
}

/** Validates the link the USER typed (it is only forwarded to the service, never fetched by the bot). */
export function validateSourceUrl(value) {
  return checkUrl(value, { protocols: ['http:', 'https:'], ports: [80, 443], allowIpLiteral: false, maxLength: 2048 });
}

/** Picks a media entry of the wanted type whose URL passes the media policy. */
export function pickMedia(data, mode, allowHttp = false) {
  const lists = [...(Array.isArray(data?.formats) ? data.formats : []), ...(Array.isArray(data?.medias) ? data.medias : [])];
  if (mode === 'audio' && data?.music) lists.push(data.music);
  const protocols = allowHttp ? ['https:', 'http:'] : ['https:'];
  const ports = allowHttp ? [80, 443] : [443];
  const valid = [];
  for (const item of lists) {
    if (!item || typeof item !== 'object' || item.type !== mode || typeof item.url !== 'string') continue;
    try {
      checkUrl(item.url, { protocols, ports, allowIpLiteral: false, maxLength: 2048 });
      valid.push(item);
    } catch { /* an unsafe or malformed media URL is simply skipped */ }
  }
  if (!valid.length) return null;
  const rank = (i) => (mode === 'video' ? (String(i.ext).toLowerCase() === 'mp4' ? 0 : 1) : (String(i.ext).toLowerCase() === 'mp3' ? 0 : 1));
  return [...valid].sort((a, b) => rank(a) - rank(b))[0];
}

const safeTitle = (data) => String(data?.meta?.title || data?.meta?.text || 'Asta Download')
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, ' ').trim().slice(0, 150) || 'Asta Download';

// ------------------------------------------------------------- provider plumbing

/** A provider failure: `userText` is shown to the user, `detail` only to developers/logs. `final` stops the fallback chain. */
export class ProviderError extends Error {
  constructor(reason, userText, { detail = '', final = false } = {}) {
    super(userText);
    this.name = 'ProviderError';
    this.reason = reason;
    this.userText = userText;
    this.detail = detail;
    this.final = final;
  }
}

const DIRECT_EXT = /\.(mp4|m4v|mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;
export const looksLikeDirectMedia = (url) => {
  try { return DIRECT_EXT.test(new URL(String(url)).pathname); } catch { return false; }
};

const TOOL_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SystemRoot', 'SYSTEMROOT', 'PREFIX', 'TERMUX_VERSION', 'PYTHONIOENCODING'];
/** The tool never sees the bot's secrets (API keys, dashboard passwords): only what a normal program needs to run. */
export function reducedEnv(env = process.env) {
  const out = {};
  for (const k of TOOL_ENV_KEYS) if (env[k] !== undefined) out[k] = env[k];
  out.PYTHONIOENCODING = 'utf-8';
  return out;
}

/** Default way to run an external program: execFile = no shell, arguments are never concatenated into a command line. */
export function defaultRunTool(cmd, args, { timeoutMs = 120_000, cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 2 * MB, windowsHide: true, cwd, env }, (err, stdout, stderr) => {
      if (err) { err.stdout = String(stdout || ''); err.stderr = String(stderr || ''); return reject(err); }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

const TERMUX_YTDLP = '/data/data/com.termux/files/usr/bin/yt-dlp';
function toolCandidates(envPath) {
  const list = [];
  if (envPath) list.push({ cmd: envPath, pre: [] });
  list.push({ cmd: 'yt-dlp', pre: [] }, { cmd: 'yt-dlp.exe', pre: [] }, { cmd: TERMUX_YTDLP, pre: [] },
    { cmd: 'python3', pre: ['-m', 'yt_dlp'] }, { cmd: 'python', pre: ['-m', 'yt_dlp'] });
  return list;
}

/** Why yt-dlp failed, in words a user can act on (no tool output is ever shown to users). */
export function classifyToolFailure(stderr = '') {
  const e = String(stderr).toLowerCase();
  if (/drm/.test(e)) return new ProviderError('protected', '🔒 المحتوى ده محمي (DRM) ومينفعش أحمّله.', { detail: 'DRM', final: true });
  if (/sign in|log in|login|private video|members[- ]only|premium|age[- ]restrict|confirm your age|cookies/.test(e)) return new ProviderError('auth_required', '🔒 المحتوى ده خاص أو محتاج تسجيل دخول، ومينفعش أحمّله.', { detail: 'AUTH_REQUIRED' });
  if (/unsupported url/.test(e)) return new ProviderError('unsupported', '❌ الرابط ده مش مدعوم للتحميل.', { detail: 'UNSUPPORTED_URL' });
  if (/file is larger than max-filesize|larger than/.test(e)) return new ProviderError('too_large', '❌ الملف أكبر من الحد المسموح للإرسال.', { detail: 'TOO_LARGE', final: true });
  if (/video unavailable|not available|removed|deleted|no video|404/.test(e)) return new ProviderError('unavailable', '❌ الفيديو ده مش متاح (اتمسح أو محجوب).', { detail: 'UNAVAILABLE' });
  if (/timed out|timeout|temporary failure|network|connection|unable to download/.test(e)) return new ProviderError('network', '❌ مقدرتش أوصل للمصدر، جرّب تاني بعد شوية.', { detail: 'NETWORK' });
  return new ProviderError('tool_failed', '❌ مقدرتش أحمّل من الرابط ده.', { detail: `EXIT ${String(stderr).trim().split('\n').pop()?.slice(0, 80) || ''}` });
}

// -------------------------------------------------------------------- factory

export function createDownloader({
  http = createSafeHttp(),
  getApiKey = () => process.env.SAVEAPI_KEY,
  dnsLookup = (host) => dns.promises.lookup(host, { all: true, verbatim: true }),
  tmpDir = () => process.env.ASTA_ACCOUNT_CACHE_DIR || os.tmpdir(),
  apiUrl = API_URL,
  now = Date.now,
  limits = {},
  log = console,
  runTool = defaultRunTool,
  toolPath = () => process.env.YTDLP_PATH,
  ffmpegRun = null,                       // (args) => Promise; defaults to utils/ffmpeg.js runFfmpeg
  providerOrder = () => String(process.env.ASTA_DOWNLOAD_PROVIDERS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),
} = {}) {
  const cfg = {
    maxVideoBytes: (limits.maxVideoMb ?? envMb('ASTA_DOWNLOAD_MAX_VIDEO_MB', 64)) * MB,
    maxAudioBytes: (limits.maxAudioMb ?? envMb('ASTA_DOWNLOAD_MAX_AUDIO_MB', 32)) * MB,
    apiTimeoutMs: limits.apiTimeoutMs ?? 30_000,
    downloadTimeoutMs: limits.downloadTimeoutMs ?? 90_000,
    toolTimeoutMs: limits.toolTimeoutMs ?? 150_000,
    perUserIntervalMs: limits.perUserIntervalMs ?? 20_000,
    maxConcurrent: limits.maxConcurrent ?? 2,
    allowHttpMedia: limits.allowHttpMedia ?? process.env.ASTA_DOWNLOAD_ALLOW_HTTP === '1',
  };
  const inFlight = new Set();      // user keys currently downloading
  const lastStart = new Map();     // user key -> timestamp
  let running = 0;
  const maxBytesFor = (mode) => (mode === 'video' ? cfg.maxVideoBytes : cfg.maxAudioBytes);

  function mapApiError(e) {
    if (e instanceof SafeHttpError) {
      if (e.code === 'TIMEOUT') return '⏱️ خدمة التحميل اتأخرت في الرد، جرّب تاني.';
      if (e.code === 'HTTP_STATUS') {
        if (e.status === 401 || e.status === 403) return '❌ خدمة التحميل رفضت الطلب (إعدادات الخدمة على البوت محتاجة مراجعة من المسؤول).';
        if (e.status === 429) return '⏳ خدمة التحميل مشغولة دلوقتي، جرّب بعد شوية.';
        const code = e.body?.error?.code;
        return `❌ خدمة التحميل رجّعت خطأ: ${typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : `HTTP_${e.status}`}`;
      }
      if (e.code === 'BAD_JSON' || e.code === 'TOO_LARGE') return '❌ رد غير صالح من خدمة التحميل.';
      return '❌ مقدرتش أوصل لخدمة التحميل، جرّب تاني بعد شوية.';
    }
    return '❌ حصل خطأ أثناء التحميل.';
  }

  function mapDownloadError(e) {
    if (e instanceof SafeHttpError) {
      switch (e.code) {
        case 'TOO_LARGE': return '❌ الملف أكبر من الحد المسموح للإرسال.';
        case 'TIMEOUT': return '⏱️ التحميل أخد وقت طويل واتلغى، جرّب تاني.';
        case 'BAD_TYPE': return '❌ الملف اللي رجعته الخدمة مش فيديو/صوت صالح.';
        case 'BLOCKED_ADDRESS': case 'BAD_URL': case 'BAD_PROTOCOL': return '❌ رابط الملف اللي رجعته الخدمة مش آمن، اتلغى.';
        case 'TOO_MANY_REDIRECTS': return '❌ رابط الملف بيحوّل كتير، اتلغى.';
        case 'HTTP_STATUS': return '❌ سيرفر الملف رجّع خطأ، جرّب تاني.';
        default: return '❌ فشل تحميل الملف من الخدمة، جرّب تاني.';
      }
    }
    return '❌ حصل خطأ أثناء التحميل.';
  }

  const detailOf = (e) => (e instanceof ProviderError ? (e.detail || e.reason)
    : e instanceof SafeHttpError ? `${e.code}${e.status ? ` ${e.status}` : ''}${e.body?.error?.code ? ` ${String(e.body.error.code).slice(0, 40)}` : ''}`
      : String(e?.message || e).slice(0, 120));

  /** Streams one media URL into `dest`; verifies the real type from the first bytes. */
  async function fetchMediaFile(url, dest, mode, { protocols, ports }) {
    const out = await http.downloadToFile(url, dest, {
      maxBytes: maxBytesFor(mode), timeoutMs: cfg.downloadTimeoutMs, protocols, ports,
      headers: { Accept: '*/*' },
      validateHead: ({ contentType }) => {
        if (BAD_CONTENT_TYPE.test(contentType)) throw new SafeHttpError('BAD_TYPE', `unexpected content-type ${contentType}`);
      },
      inspect: (head) => {
        const k = sniffMedia(head);
        const okKind = mode === 'video' ? VIDEO_KINDS.has(k) : Boolean(k && AUDIO_MIME[k]);
        if (!okKind) throw new SafeHttpError('BAD_TYPE', 'file content is not the requested media type');
        return k;
      },
    });
    return out.inspected;
  }

  // ------------------------------------------------------------ providers

  const saveapi = {
    name: 'saveapi',
    isAvailable: async () => Boolean(getApiKey()),
    supports: () => true,
    async fetch({ source, mode, newTmpFile }) {
      const apiKey = getApiKey();
      const query = new URL(apiUrl);
      query.searchParams.set('url', source.toString());
      let data;
      try {
        ({ json: data } = await http.getJson(query.toString(), { headers: { Authorization: `Bearer ${apiKey}` }, timeoutMs: cfg.apiTimeoutMs }));
      } catch (e) {
        throw new ProviderError('api_error', mapApiError(e), { detail: detailOf(e) });
      }
      if (!data || typeof data !== 'object' || data.success !== true) {
        const code = data?.error?.code;
        throw new ProviderError('api_failed', `❌ خدمة التحميل رجّعت خطأ: ${typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'INVALID_RESPONSE'}`, { detail: typeof code === 'string' ? code.slice(0, 40) : 'INVALID_RESPONSE' });
      }
      const selected = pickMedia(data, mode, cfg.allowHttpMedia);
      if (!selected) throw new ProviderError('no_media', `❌ ملقتش ${mode === 'video' ? 'فيديو' : 'ملف صوت'} مناسب للرابط ده.`, { detail: 'NO_MEDIA' });
      const file = newTmpFile('bin');
      const protocols = cfg.allowHttpMedia ? ['https:', 'http:'] : ['https:'];
      const ports = cfg.allowHttpMedia ? [80, 443] : [443];
      try {
        const kind = await fetchMediaFile(selected.url, file, mode, { protocols, ports });
        return { file, kind, title: safeTitle(data) };
      } catch (e) {
        throw new ProviderError('download_error', mapDownloadError(e), { detail: detailOf(e), final: e instanceof SafeHttpError && e.code === 'TOO_LARGE' });
      }
    },
  };

  const direct = {
    name: 'direct',
    isAvailable: async () => true,
    supports: (source) => looksLikeDirectMedia(source),
    async fetch({ source, mode, newTmpFile }) {
      const file = newTmpFile('bin');
      try {
        // the user's own link: public addresses only (checked at connect time), http or https on 80/443
        const kind = await fetchMediaFile(source.toString(), file, mode, { protocols: ['https:', 'http:'], ports: [80, 443] });
        return { file, kind, title: safeTitle({ meta: { title: decodeURIComponent(path.basename(source.pathname)).replace(/\.[A-Za-z0-9]+$/, '') } }) };
      } catch (e) {
        const text = e instanceof SafeHttpError && e.code === 'BAD_TYPE'
          ? `❌ الرابط ده مش ${mode === 'video' ? 'فيديو MP4' : 'ملف صوت'} صالح.`
          : e instanceof SafeHttpError && (e.code === 'BLOCKED_ADDRESS' || e.code === 'BAD_URL' || e.code === 'BAD_PROTOCOL') ? '❌ الرابط ده مش مسموح (عنوان داخلي أو محلي).'
            : mapDownloadError(e);
        throw new ProviderError('download_error', text, { detail: detailOf(e), final: e instanceof SafeHttpError && (e.code === 'TOO_LARGE' || e.code === 'BLOCKED_ADDRESS') });
      }
    },
  };

  // yt-dlp: found once, remembered for a minute (positive) / 30 s (negative)
  let toolCache = null;
  async function findTool(force = false) {
    if (!force && toolCache && now() - toolCache.at < (toolCache.tool ? 60_000 : 30_000)) return toolCache.tool;
    let found = null;
    for (const c of toolCandidates(toolPath())) {
      try {
        const { stdout } = await runTool(c.cmd, [...c.pre, '--version'], { timeoutMs: 10_000, env: reducedEnv() });
        const version = String(stdout).trim().split('\n')[0].slice(0, 40);
        if (version) { found = { ...c, version }; break; }
      } catch { /* try the next candidate */ }
    }
    toolCache = { at: now(), tool: found };
    return found;
  }

  async function ffmpegOk() {
    try { await (ffmpegRun || defaultFfmpeg)(['-version']); return true; } catch { return false; }
  }
  async function defaultFfmpeg(args, timeoutMs = 30_000) {
    return defaultRunTool(resolveFfmpegBinary(), args, { timeoutMs, env: reducedEnv() });
  }
  async function runFfmpegTool(args, timeoutMs) {
    return ffmpegRun ? ffmpegRun(args, timeoutMs) : defaultFfmpeg(args, timeoutMs);
  }

  async function publicHostOrThrow(source) {
    // yt-dlp does its own networking, so the link's host is resolved here first: nothing internal is handed to it
    let addrs;
    try { addrs = await dnsLookup(source.hostname); } catch { throw new ProviderError('network', '❌ مقدرتش أوصل للرابط ده (الدومين مش موجود).', { detail: 'DNS' }); }
    const list = (Array.isArray(addrs) ? addrs : [addrs]).map((a) => a?.address || a);
    if (!list.length || list.some((ip) => !isPublicAddress(ip))) throw new ProviderError('blocked', '❌ الرابط ده مش مسموح (عنوان داخلي أو محلي).', { detail: 'BLOCKED_ADDRESS', final: true });
  }

  const ytdlp = {
    name: 'ytdlp',
    isAvailable: async () => Boolean(await findTool()),
    supports: () => true,
    async fetch({ source, mode, newTmpDir }) {
      const tool = await findTool();
      if (!tool) throw new ProviderError('no_tool', '❌ أداة التحميل غير متاحة على البوت ده.', { detail: 'YTDLP_MISSING' });
      await publicHostOrThrow(source);
      const dir = newTmpDir();
      const maxMb = Math.floor(maxBytesFor(mode) / MB);
      const args = [
        '--ignore-config', '--no-playlist', '--no-warnings', '--no-progress', '--no-colors',
        '--max-filesize', `${maxMb}M`, '--socket-timeout', '20', '--retries', '2', '--fragment-retries', '2',
        '--restrict-filenames', '--no-simulate', '--print', '%(title).150s',
        ...(mode === 'video'
          ? ['-f', 'b[ext=mp4][height<=720]/bv*[ext=mp4][height<=720]+ba[ext=m4a]/b[ext=mp4]/b', '--merge-output-format', 'mp4']
          : ['-f', 'ba[ext=m4a]/ba/b']),
        '-o', path.join(dir, 'media.%(ext)s'),
        '--', source.toString(),
      ];
      let stdout = '';
      try {
        ({ stdout } = await runTool(tool.cmd, [...tool.pre, ...args], { timeoutMs: cfg.toolTimeoutMs, cwd: dir, env: reducedEnv() }));
      } catch (e) {
        if (e?.killed || e?.signal === 'SIGKILL' || e?.code === 'ETIMEDOUT') throw new ProviderError('timeout', '⏱️ التحميل أخد وقت طويل واتلغى، جرّب تاني.', { detail: 'TOOL_TIMEOUT' });
        throw classifyToolFailure(e?.stderr || e?.message);
      }
      const produced = fs.readdirSync(dir).filter((n) => !/\.(part|ytdl|temp)$/i.test(n)).map((n) => ({ n, size: fs.statSync(path.join(dir, n)).size })).filter((f) => f.size > 0).sort((a, b) => b.size - a.size);
      if (!produced.length) throw new ProviderError('no_file', '❌ الأداة خلصت بس ما طلعش ملف، جرّب رابط تاني.', { detail: 'NO_FILE' });
      let file = path.join(dir, produced[0].n);
      if (fs.statSync(file).size > maxBytesFor(mode)) throw new ProviderError('too_large', '❌ الملف أكبر من الحد المسموح للإرسال.', { detail: 'TOO_LARGE', final: true });
      let kind = sniffMedia(fs.readFileSync(file).subarray(0, 32));
      const wanted = (k) => (mode === 'video' ? VIDEO_KINDS.has(k) : Boolean(k && AUDIO_MIME[k]));
      if (!wanted(kind)) {
        // e.g. webm/mkv video or webm/opus audio: convert with ffmpeg (no shell) when it is there, otherwise say so
        if (!(await ffmpegOk())) throw new ProviderError('bad_type', '❌ الملف نزل بصيغة مش مدعومة وffmpeg مش متاح للتحويل.', { detail: `BAD_TYPE ${kind || 'unknown'}` });
        const out = path.join(dir, mode === 'video' ? 'converted.mp4' : 'converted.mp3');
        try {
          await runFfmpegTool(mode === 'video'
            ? ['-y', '-i', file, '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', out]
            : ['-y', '-i', file, '-vn', '-c:a', 'libmp3lame', '-q:a', '4', out], 120_000);
        } catch (e) { throw new ProviderError('convert_failed', '❌ فشل تحويل الملف لصيغة مدعومة.', { detail: 'FFMPEG' }); }
        if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new ProviderError('convert_failed', '❌ فشل تحويل الملف لصيغة مدعومة.', { detail: 'FFMPEG_EMPTY' });
        file = out; kind = sniffMedia(fs.readFileSync(out).subarray(0, 32));
        if (!wanted(kind)) throw new ProviderError('bad_type', '❌ الملف اللي اتحمّل مش فيديو/صوت صالح.', { detail: 'BAD_TYPE_AFTER_CONVERT' });
      }
      if (fs.statSync(file).size > maxBytesFor(mode)) throw new ProviderError('too_large', '❌ الملف أكبر من الحد المسموح للإرسال.', { detail: 'TOO_LARGE', final: true });
      const title = safeTitle({ meta: { title: String(stdout).trim().split('\n')[0] } });
      return { file, kind, title };
    },
  };

  const ALL = { direct, ytdlp, saveapi };

  /** Providers that can serve this link, in the order they will be tried. */
  async function selectProviders(source, mode) {
    const custom = providerOrder().filter((n) => ALL[n]);
    const order = custom.length ? [...new Set(custom)] : [...(direct.supports(source) ? ['direct'] : []), 'ytdlp', 'saveapi'];
    const out = [];
    for (const name of order) {
      const p = ALL[name];
      try {
        if (p.supports(source, mode) && await p.isAvailable()) out.push(p);
      } catch { /* an unavailable provider is simply skipped */ }
    }
    return out;
  }

  /**
   * @param {{sock:any, msg:any, args:string[]|string, userKey?:string}} p
   * @returns {Promise<{ok:boolean, reason?:string}>}
   */
  async function handle({ sock, msg, args, userKey, quoted = '', verbose = false }) {
    const jid = msg.key.remoteJid;
    const reply = (text, detail) => sock.sendMessage(jid, { text: verbose && detail ? `${text}\n🛠️ ${detail}` : text }, { quoted: msg });
    const who = String(userKey || msg.key.participant || jid);
    const tmpFiles = [];
    const tmpDirs = [];
    let locked = false;

    const newTmpFile = (ext) => {
      const dir = tmpDir();
      fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, `asta-dl-${crypto.randomBytes(8).toString('hex')}.${ext}`);
      tmpFiles.push(f);
      return f;
    };
    const newTmpDir = () => {
      const base = tmpDir();
      fs.mkdirSync(base, { recursive: true });
      const d = fs.mkdtempSync(path.join(base, 'asta-dl-'));
      tmpDirs.push(d);
      return d;
    };

    try {
      const parsed = parseRequest(args, quoted);
      if (!parsed.link) {
        await reply(USAGE);
        return { ok: false, reason: 'usage' };
      }
      const mode = parsed.mode;

      let source;
      try { source = validateSourceUrl(parsed.link); } catch (e) {
        await reply(e instanceof SafeHttpError && e.code === 'BAD_PROTOCOL' ? '❌ نوع الرابط غير مسموح.' : e instanceof SafeHttpError && e.code === 'BLOCKED_ADDRESS' ? '❌ الرابط ده مش مسموح (عنوان داخلي أو محلي).' : '❌ الرابط غير صحيح.');
        return { ok: false, reason: 'bad_url' };
      }

      const providers = await selectProviders(source, mode);
      if (!providers.length) {
        try { log.warn?.('[ASTA DOWNLOAD] no download provider is available (yt-dlp missing, no SAVEAPI_KEY, not a direct media link)'); } catch { /* ignore */ }
        await reply(verbose
          ? '❌ مفيش مصدر تحميل شغال. ثبّت yt-dlp على السيرفر (pip install -U yt-dlp أو pkg install yt-dlp في Termux) أو حدد YTDLP_PATH، وممكن كمان تضيف SAVEAPI_KEY في .env كخيار إضافي. للفحص: .تحميل فحص'
          : '❌ خدمة التحميل مش متاحة على البوت ده دلوقتي. كلّم مسؤول البوت.');
        return { ok: false, reason: 'no_provider' };
      }

      // repeated / parallel requests: one at a time per user, a pause between requests, a global cap
      const t = now();
      if (inFlight.has(who)) { await reply('⏳ عندك تحميل شغال دلوقتي، استنى لما يخلص.'); return { ok: false, reason: 'busy_user' }; }
      const last = lastStart.get(who) || 0;
      if (t - last < cfg.perUserIntervalMs) {
        await reply(`⏳ استنى ${Math.ceil((cfg.perUserIntervalMs - (t - last)) / 1000)} ثانية قبل تحميل جديد.`);
        return { ok: false, reason: 'rate' };
      }
      if (running >= cfg.maxConcurrent) { await reply('⏳ في تحميلات كتير شغالة دلوقتي، جرّب بعد شوية.'); return { ok: false, reason: 'busy_global' }; }
      inFlight.add(who); running += 1; locked = true; lastStart.set(who, t);
      if (lastStart.size > 2000) lastStart.delete(lastStart.keys().next().value);

      await reply('⏳ جاري تجهيز الملف، استنى شوية...');

      // try the providers in order; the next one is used when one fails (unless the failure is final for this link)
      let result = null;
      let usedProvider = null;
      const failures = [];
      for (const provider of providers) {
        try {
          result = await provider.fetch({ source, mode, newTmpFile, newTmpDir });
          if (!result?.file || !fs.existsSync(result.file) || fs.statSync(result.file).size === 0) {
            throw new ProviderError('no_file', '❌ الملف ما اتجهّزش، جرّب تاني.', { detail: 'EMPTY_RESULT' });
          }
          usedProvider = provider.name;
          break;
        } catch (e) {
          result = null;
          const pe = e instanceof ProviderError ? e : new ProviderError('unexpected', '❌ حصل خطأ أثناء التحميل.', { detail: detailOf(e) });
          failures.push({ provider: provider.name, error: pe });
          try { log.warn?.(`[ASTA DOWNLOAD] ${provider.name} failed:`, pe.detail || pe.reason); } catch { /* ignore */ }
          if (pe.final) break;
        }
      }
      if (!result) {
        const shown = failures[failures.length - 1].error;
        const chain = failures.map((f) => `${f.provider}: ${f.error.detail || f.error.reason}`).join(' → ');
        await reply(shown.userText, chain);
        return { ok: false, reason: shown.reason, providers: failures.map((f) => f.provider) };
      }

      // send (only now is "success" possible: the file exists, is non-empty and has the right real type)
      try {
        if (mode === 'video') {
          await sock.sendMessage(jid, { video: { url: result.file }, mimetype: 'video/mp4', caption: `🎬 ${result.title}\n\n⚡ Asta Bot` }, { quoted: msg });
        } else {
          await sock.sendMessage(jid, { audio: { url: result.file }, mimetype: AUDIO_MIME[result.kind] || 'audio/mpeg', ptt: false }, { quoted: msg });
        }
      } catch (e) {
        try { log.error?.('[ASTA DOWNLOAD] send failed:', e?.message); } catch { /* ignore */ }
        await reply('❌ الملف اتحمّل بس فشل إرساله على واتساب.', detailOf(e)).catch(() => {});
        return { ok: false, reason: 'send_failed' };
      }
      return { ok: true, provider: usedProvider };
    } catch (e) {
      try { log.error?.('[ASTA DOWNLOAD]', e?.message || e); } catch { /* ignore */ }
      await reply('❌ حصل خطأ أثناء التحميل أو إرسال الملف.').catch(() => {});
      return { ok: false, reason: 'unexpected' };
    } finally {
      for (const f of tmpFiles) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
      for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
      if (locked) { inFlight.delete(who); running = Math.max(0, running - 1); }
    }
  }

  /**
   * Developer check: which providers work (yt-dlp, ffmpeg, SaveAPI key/DNS/service). Never prints the key itself.
   * With a link it also asks SaveAPI for it (nothing is downloaded).
   */
  async function diagnose({ sock, msg, link = '' }) {
    const jid = msg.key.remoteJid;
    const lines = ['🔎 *فحص خدمة التحميل*', ''];
    const tool = await findTool(true);
    lines.push(tool ? `🧰 yt-dlp: ✅ موجود (${tool.version})` : '🧰 yt-dlp: ❌ مش موجود (pip install -U yt-dlp / pkg install yt-dlp / YTDLP_PATH)');
    lines.push(`🎞️ ffmpeg: ${(await ffmpegOk()) ? '✅ شغال' : '❌ مش متاح (مطلوب لتحويل بعض الصيغ)'}`);
    lines.push('🔗 روابط الملفات المباشرة (mp4/mp3/m4a...): ✅ شغالة من غير أي أداة');
    lines.push('');
    const apiKey = getApiKey();
    lines.push(apiKey ? `🔑 SAVEAPI_KEY: موجود (طوله ${String(apiKey).length})` : '🔑 SAVEAPI_KEY: ❌ مش موجود (اختياري - مش مطلوب لتشغيل الأمر)');

    const host = new URL(apiUrl).hostname;
    try {
      const addrs = await Promise.race([dnsLookup(host), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))]);
      const list = Array.isArray(addrs) ? addrs : [addrs];
      lines.push(`🌐 DNS ${host}: ✅ ${list.length} عنوان`);
    } catch (e) {
      lines.push(`🌐 DNS ${host}: ❌ ${String(e?.code || e?.message || e).slice(0, 60)}`);
    }

    let target = null;
    if (link) {
      try { target = validateSourceUrl(cleanLink(link)); } catch { lines.push('🔗 الرابط اللي كتبته مش صالح، فهفحص الاتصال بس.'); }
    }
    const query = new URL(apiUrl);
    if (target) query.searchParams.set('url', target.toString());
    try {
      const { json } = await http.getJson(query.toString(), { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, timeoutMs: cfg.apiTimeoutMs });
      lines.push('📡 الاتصال بالخدمة: ✅ ردّت');
      if (target) {
        const code = json?.error?.code;
        lines.push(json?.success === true ? '📦 الخدمة: ✅ نجح الطلب' : `📦 الخدمة: ❌ رفضت (${typeof code === 'string' ? code.slice(0, 40) : 'INVALID_RESPONSE'})`);
        const count = (type) => [...(Array.isArray(json?.formats) ? json.formats : []), ...(Array.isArray(json?.medias) ? json.medias : [])].filter((i) => i?.type === type).length;
        lines.push(`🎬 فيديو: ${count('video')} | 🎧 صوت: ${count('audio')}`);
        lines.push(`🧪 اختيار فيديو آمن: ${pickMedia(json, 'video', cfg.allowHttpMedia) ? '✅' : '❌'} | صوت: ${pickMedia(json, 'audio', cfg.allowHttpMedia) ? '✅' : '❌'}`);
      }
    } catch (e) {
      if (e instanceof SafeHttpError && e.code === 'HTTP_STATUS') {
        const hint = e.status === 401 || e.status === 403 ? 'المفتاح مرفوض أو منتهي' : e.status === 429 ? 'حد الاستخدام اتعدّى' : e.status === 400 || e.status === 422 ? 'الخدمة وصلتلها بس رفضت الطلب (طبيعي من غير رابط)' : '';
        const code = e.body?.error?.code;
        lines.push(`📡 الاتصال بالخدمة: ⚠️ HTTP ${e.status}${typeof code === 'string' ? ` (${code.slice(0, 40)})` : ''}${hint ? ` - ${hint}` : ''}`);
      } else {
        lines.push(`📡 الاتصال بالخدمة: ❌ ${detailOf(e)}`);
      }
    }
    const order = (await selectProviders(target || new URL('https://example.com/x'), 'video')).map((p) => p.name);
    lines.push('', `🧭 المصادر الشغالة بالترتيب: ${order.length ? order.join(' ← ') : 'مفيش'}`);
    lines.push('للتجربة الكاملة: {prefix}تحميل فحص <رابط>');
    await sock.sendMessage(jid, { text: lines.join('\n') }, { quoted: msg });
    return { ok: true };
  }

  return { handle, diagnose, config: cfg, providers: ALL, selectProviders, findTool };
}

export default createDownloader;
