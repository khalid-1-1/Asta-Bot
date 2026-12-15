/**
 * utils/audioMerge.js
 * -----------------------------------------------------------------------
 * Engine behind the "دمج_صوت" command (plugins/ادوات/audio-merge.js is the thin
 * WhatsApp wrapper, same split as تحميل -> utils/downloader.js).
 *
 * Flow of one merge session (one per chat + sender):
 *   start -> addClip x N (each clip is saved, checked by its real bytes and decoded by the
 *   shared runFfmpeg to the SAME format: 44.1 kHz / stereo / 16-bit PCM WAV) -> finish
 *   (concat demuxer over the uniform WAV files -> ONE encode to MP3) -> the caller delivers
 *   the MP3 -> the session folder is deleted, whatever happened.
 *
 * Nothing here knows about Baileys: a clip is just `open()` -> a readable stream, so the whole
 * engine runs (and is tested) with real ffmpeg and without a WhatsApp connection.
 *
 * Safety / resources (every limit is tunable with an AUDIO_MERGE_* variable, see limitsFromEnv):
 *   - all temp paths are generated here (random ids) - a name sent by the user is never used;
 *   - ffmpeg only ever gets an args ARRAY (no shell) and only the local `file` protocol;
 *   - caps: clips per session, bytes per clip / per session, seconds per clip / per session,
 *     parallel sessions, parallel decodes, download / decode / merge time limits;
 *   - idle sessions expire (sweep), a session can't be merged twice at once, and the session
 *     folder is removed after success, failure, cancel and expiry. Only folders created by this
 *     module (s_<16 hex>) inside its own base directory are ever deleted.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { runFfmpeg as sharedRunFfmpeg } from './ffmpeg.js';
import { sniffMedia } from './downloader.js';

const MB = 1024 * 1024;

// Uniform intermediate format. Seconds are computed from the WAV size, so no ffprobe is needed
// (it isn't guaranteed to exist next to ffmpeg on every host).
const SAMPLE_RATE = 44100;
const CHANNELS = 2;
const BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * 2; // s16
const WAV_HEADER_BYTES = 44;
const MIN_CLIP_SECONDS = 0.05;
const MP3_BITRATE = '128k';

const SESSION_DIR_RE = /^s_[0-9a-f]{16}$/;
const ORPHAN_MIN_AGE_MS = 60_000;

export const DEFAULT_LIMITS = Object.freeze({
  maxClips: 30,
  maxClipBytes: 100 * MB,
  maxTotalBytes: 200 * MB,
  maxClipSeconds: 3600,     // ساعة للمقطع الواحد
  maxTotalSeconds: 5400,    // ساعة ونصف للإجمالي
  maxSessions: 20,
  maxParallelDecode: 2,
  idleMs: 10 * 60_000,
  downloadTimeoutMs: 300_000,
  decodeTimeoutMs: 300_000,
  mergeTimeoutMs: 600_000,
  maxOutputBytes: 100 * MB, // 100 ميجابايت
  sweepEveryMs: 30_000,
});

function envNumber(env, key, fallback, { min, max, scale = 1 }) {
  const raw = env[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n * scale;
}

/** Limits = defaults, overridden by valid AUDIO_MERGE_* variables (invalid values are ignored). */
export function limitsFromEnv(env = process.env) {
  const d = DEFAULT_LIMITS;
  return {
    maxClips: envNumber(env, 'AUDIO_MERGE_MAX_CLIPS', d.maxClips, { min: 2, max: 100 }),
    maxClipBytes: envNumber(env, 'AUDIO_MERGE_MAX_CLIP_MB', d.maxClipBytes, { min: 1, max: 100, scale: MB }),
    maxTotalBytes: envNumber(env, 'AUDIO_MERGE_MAX_TOTAL_MB', d.maxTotalBytes, { min: 1, max: 500, scale: MB }),
    maxClipSeconds: envNumber(env, 'AUDIO_MERGE_MAX_CLIP_SECONDS', d.maxClipSeconds, { min: 5, max: 3600 }),
    maxTotalSeconds: envNumber(env, 'AUDIO_MERGE_MAX_TOTAL_SECONDS', d.maxTotalSeconds, { min: 10, max: 3600 }),
    maxSessions: envNumber(env, 'AUDIO_MERGE_MAX_SESSIONS', d.maxSessions, { min: 1, max: 200 }),
    idleMs: envNumber(env, 'AUDIO_MERGE_IDLE_MINUTES', d.idleMs, { min: 1, max: 120, scale: 60_000 }),
    mergeTimeoutMs: envNumber(env, 'AUDIO_MERGE_TIMEOUT_SECONDS', d.mergeTimeoutMs, { min: 10, max: 900, scale: 1000 }),
  };
}

/**
 * Error with a stable `code` the WhatsApp layer maps to a user message. `message` is for logs only
 * (it is never shown to the user).
 *   BAD_REQUEST ALREADY_ACTIVE LIMIT_SESSIONS NOT_ACTIVE BUSY DUPLICATE LIMIT_CLIPS TOO_BIG
 *   TOTAL_TOO_BIG BAD_AUDIO EMPTY CLIP_TOO_LONG TOTAL_TOO_LONG DOWNLOAD_FAILED TOO_FEW
 *   OUTPUT_TOO_BIG PROCESS_FAILED
 */
export class MergeError extends Error {
  constructor(code, detail) {
    super(detail || code);
    this.name = 'MergeError';
    this.code = code;
  }
}

/** Container check from the first bytes (reuses the project's sniffMedia, adds AMR). null = not audio we accept. */
export function sniffAudio(head) {
  const b = Buffer.isBuffer(head) ? head : Buffer.from(head || []);
  if (b.length >= 6 && b.toString('latin1', 0, 5) === '#!AMR') return 'amr';
  const kind = sniffMedia(b);
  return kind || null;
}

/** "201000000000:12@s.whatsapp.net" -> "201000000000". */
export function normalizeId(value) {
  if (value === undefined || value === null) return '';
  return String(value).split('@')[0].split(':')[0].trim();
}

function createSemaphore(max) {
  let active = 0;
  const waiting = [];
  return {
    async acquire() {
      if (active < max) { active++; return; }
      await new Promise((resolve) => waiting.push(resolve)); // the slot is handed over by release()
    },
    release() {
      const next = waiting.shift();
      if (next) next();
      else active--;
    },
  };
}

/**
 * Streams `source` (any async iterable of Buffers) into a NEW file, refusing to go over `maxBytes`
 * and giving up after `timeoutMs`. Returns the number of bytes written.
 */
export async function saveStreamToFile(source, dest, { maxBytes, timeoutMs }) {
  const out = fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 });
  out.on('error', () => { /* surfaced through `failed` below */ });
  const failed = new Promise((_, reject) => out.once('error', reject)); // disk full, folder removed meanwhile, ...
  failed.catch(() => {});
  let size = 0;
  let aborted = false;
  let timer;

  const work = (async () => {
    for await (const chunk of source) {
      if (aborted) break;
      size += chunk.length;
      if (size > maxBytes) throw new MergeError('TOO_BIG', `clip exceeded ${maxBytes} bytes`);
      if (!out.write(chunk)) await once(out, 'drain');
    }
    if (aborted) throw new MergeError('DOWNLOAD_FAILED', 'aborted');
    out.end();
    await once(out, 'finish');
    return size;
  })();
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new MergeError('DOWNLOAD_FAILED', 'download timed out')), timeoutMs); // short-lived, cleared in finally
  });

  try {
    return await Promise.race([work, timeout, failed]);
  } catch (e) {
    aborted = true;
    out.destroy(new Error('aborted'));
    if (!out.closed) await new Promise((resolve) => { out.once('close', resolve); setTimeout(resolve, 2000).unref?.(); }); // the file may still be opening: let it settle so the caller's delete really removes it
    try { source.destroy?.(); } catch { /* best-effort */ }
    work.catch(() => {});
    if (e instanceof MergeError) throw e;
    throw new MergeError('DOWNLOAD_FAILED', e?.message || String(e));
  } finally {
    clearTimeout(timer);
  }
}

const defaultLog = {
  warn: (...a) => console.warn('[audio-merge]', ...a),
  error: (...a) => console.error('[audio-merge]', ...a),
};

const tail = (s, n = 400) => String(s || '').trim().slice(-n);

/**
 * @param {object} opts
 * @param {string} opts.baseDir     private folder for this account's session folders
 * @param {string} [opts.accountId] only used for logs
 * @param {object} [opts.limits]    overrides of DEFAULT_LIMITS
 * @param {Function} [opts.run]     runFfmpeg-compatible (args, {timeoutMs}) - defaults to utils/ffmpeg.js
 * @param {Function} [opts.now]
 * @param {boolean} [opts.startTimer] run the idle sweep on an unref'd timer (default true)
 */
export function createAudioMergeService({
  baseDir,
  accountId = 'default',
  limits = {},
  run = sharedRunFfmpeg,
  now = () => Date.now(),
  log = defaultLog,
  startTimer = true,
} = {}) {
  if (!baseDir || typeof baseDir !== 'string') throw new Error('audioMerge: baseDir is required');
  const L = Object.freeze({ ...DEFAULT_LIMITS, ...limits });
  const root = path.resolve(baseDir);
  const sessions = new Map();
  const decodeSlots = createSemaphore(L.maxParallelDecode);

  // ------------------------------------------------------------------ folders

  const isOurDir = (dir) => {
    const resolved = path.resolve(dir);
    return path.dirname(resolved) === root && SESSION_DIR_RE.test(path.basename(resolved));
  };

  function removeDir(dir) {
    if (!isOurDir(dir)) return; // never delete anything that isn't one of our own session folders
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (e) {
      log.warn(`could not delete ${path.basename(dir)}: ${e?.message || e}`); // sweep retries it
    }
  }

  /** Folders nobody owns (left by a crash, or by a failed delete). Never touches a live session's folder. */
  function sweepOrphans({ minAgeMs = 0 } = {}) {
    let names;
    try { names = fs.readdirSync(root); } catch { return 0; }
    let removed = 0;
    for (const name of names) {
      if (!SESSION_DIR_RE.test(name) || sessions.has(name)) continue;
      const dir = path.join(root, name);
      try {
        if (minAgeMs && now() - fs.statSync(dir).mtimeMs < minAgeMs) continue;
      } catch { continue; }
      removeDir(dir);
      removed++;
    }
    return removed;
  }

  sweepOrphans(); // a fresh process owns no session, so whatever is here is garbage

  // ------------------------------------------------------------------ sessions

  const idsOf = (ids) => [...new Set((Array.isArray(ids) ? ids : [ids]).map(normalizeId).filter(Boolean))];

  function findSession(chatId, ids) {
    const wanted = idsOf(ids);
    if (!chatId || !wanted.length) return null;
    for (const s of sessions.values()) {
      if (s.chatId !== chatId || s.state === 'closed') continue;
      if (wanted.some((id) => s.ids.has(id))) return s;
    }
    return null;
  }

  function startSession({ chatId, ids, meta = {}, onExpire = null }) {
    const owner = idsOf(ids);
    if (!chatId || typeof chatId !== 'string' || !owner.length) throw new MergeError('BAD_REQUEST', 'chat or sender missing');
    if (findSession(chatId, owner)) throw new MergeError('ALREADY_ACTIVE');
    if (sessions.size >= L.maxSessions) throw new MergeError('LIMIT_SESSIONS');
    const id = `s_${crypto.randomBytes(8).toString('hex')}`;
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const session = {
      id, dir, chatId, ids: new Set(owner), meta, onExpire,
      state: 'collecting', createdAt: now(), lastActivity: now(),
      slots: [], seq: 0, seenIds: new Set(), pending: new Set(),
      totalBytes: 0, totalSeconds: 0,
    };
    sessions.set(id, session);
    return session;
  }

  const touch = (s) => { s.lastActivity = now(); };
  const activeSlots = (s) => s.slots.filter((x) => x.state !== 'failed');

  function closeSession(session) {
    session.state = 'closed';
    sessions.delete(session.id);
    removeDir(session.dir);
  }

  function status(session) {
    touch(session);
    const live = activeSlots(session);
    const ready = live.filter((x) => x.state === 'ready');
    return {
      state: session.state,
      clips: live.length,
      ready: ready.length,
      pending: live.length - ready.length,
      seconds: ready.reduce((sum, x) => sum + x.seconds, 0),
    };
  }

  // ------------------------------------------------------------------ clips

  /**
   * Reserves the clip's place SYNCHRONOUSLY (so the order is the order of arrival even when
   * downloads finish out of order) and processes it in the background.
   * Throws a MergeError for refusals known up front; otherwise returns
   * { index, done } where `done` never rejects: { ok:true, index, seconds } | { ok:false, index, code }.
   * @param {{ open: () => (AsyncIterable|Promise<AsyncIterable>), declaredBytes?: number, sourceId?: string }} clip
   */
  function addClip(session, { open, declaredBytes = 0, sourceId = '' }) {
    if (session.state === 'merging') throw new MergeError('BUSY');
    if (session.state !== 'collecting') throw new MergeError('NOT_ACTIVE');
    if (typeof open !== 'function') throw new MergeError('BAD_REQUEST', 'open() missing');
    if (sourceId && session.seenIds.has(sourceId)) throw new MergeError('DUPLICATE');
    if (Number.isFinite(declaredBytes) && declaredBytes > L.maxClipBytes) throw new MergeError('TOO_BIG', 'declared size over the limit');
    if (activeSlots(session).length >= L.maxClips) throw new MergeError('LIMIT_CLIPS');

    if (sourceId) session.seenIds.add(sourceId);
    const slot = { n: ++session.seq, state: 'pending', file: null, seconds: 0 };
    session.slots.push(slot);
    const index = activeSlots(session).length;
    touch(session);

    const task = processClip(session, slot, open).then(
      (seconds) => ({ ok: true, index, seconds }),
      (e) => {
        // Cancelled / expired while this clip was in flight: that is not a failure of the clip.
        if (session.state === 'closed') return { ok: false, index, code: 'NOT_ACTIVE' };
        const err = e instanceof MergeError ? e : new MergeError('PROCESS_FAILED', e?.message || String(e));
        if (err.code === 'PROCESS_FAILED' || err.code === 'DOWNLOAD_FAILED') log.error(`clip ${slot.n} of ${session.id} failed: ${err.message}`);
        return { ok: false, index, code: err.code };
      },
    );
    session.pending.add(task);
    task.finally(() => session.pending.delete(task));
    return { index, done: task };
  }

  async function processClip(session, slot, open) {
    const src = path.join(session.dir, `c${slot.n}.src`);
    const wav = path.join(session.dir, `c${slot.n}.wav`);
    let counted = 0;
    const alive = () => {
      if (session.state === 'closed') throw new MergeError('NOT_ACTIVE', 'session closed while processing');
    };
    try {
      alive();
      const stream = await open();
      const bytes = await saveStreamToFile(stream, src, { maxBytes: L.maxClipBytes, timeoutMs: L.downloadTimeoutMs });
      alive();
      if (session.totalBytes + bytes > L.maxTotalBytes) throw new MergeError('TOTAL_TOO_BIG');
      session.totalBytes += bytes;
      counted = bytes;

      const fd = await fs.promises.open(src, 'r');
      let head;
      try {
        head = Buffer.alloc(16);
        const { bytesRead } = await fd.read(head, 0, 16, 0);
        head = head.subarray(0, bytesRead);
      } finally { await fd.close(); }
      if (!sniffAudio(head)) throw new MergeError('BAD_AUDIO', 'not a supported audio container');

      await decodeSlots.acquire();
      try {
        alive();
        await run([
          '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
          '-protocol_whitelist', 'file',
          '-i', src,
          '-vn', '-sn', '-dn', '-map', '0:a:0',
          '-t', String(L.maxClipSeconds + 1),
          '-ar', String(SAMPLE_RATE), '-ac', String(CHANNELS),
          '-c:a', 'pcm_s16le', '-map_metadata', '-1', '-f', 'wav', wav,
        ], { timeoutMs: L.decodeTimeoutMs });
      } catch (e) {
        if (e instanceof MergeError) throw e;
        // ffmpeg ran and refused the data => the clip is the problem; anything else (missing binary, timeout kill) is ours.
        const refused = typeof e?.code === 'number' && !e?.killed;
        log.error(`ffmpeg decode failed (clip ${slot.n}): ${tail(e?.stderr || e?.message)}`);
        throw new MergeError(refused ? 'BAD_AUDIO' : 'PROCESS_FAILED', tail(e?.message));
      } finally {
        decodeSlots.release();
      }
      alive();

      const size = fs.statSync(wav).size;
      const seconds = Math.max(0, (size - WAV_HEADER_BYTES) / BYTES_PER_SECOND);
      if (seconds < MIN_CLIP_SECONDS) throw new MergeError('EMPTY');
      if (seconds > L.maxClipSeconds) throw new MergeError('CLIP_TOO_LONG');
      if (session.totalSeconds + seconds > L.maxTotalSeconds) throw new MergeError('TOTAL_TOO_LONG');
      session.totalSeconds += seconds;
      slot.file = path.basename(wav);
      slot.seconds = seconds;
      slot.state = 'ready';
      touch(session);
      return seconds;
    } catch (e) {
      slot.state = 'failed';
      if (counted) session.totalBytes -= counted;
      throw e;
    } finally {
      for (const p of [src, ...(slot.state === 'ready' ? [] : [wav])]) {
        try { fs.rmSync(p, { force: true }); } catch { /* the folder removal below/at close covers it */ }
      }
      if (session.state === 'closed') removeDir(session.dir); // cancelled/expired while this was running
    }
  }

  // ------------------------------------------------------------------ finish / cancel / expire

  /**
   * Waits for clips still being processed, merges the ready ones in arrival order and hands the MP3 to
   * `deliver({ buffer, seconds, clips })`. The session folder is deleted afterwards no matter what
   * (except TOO_FEW, which keeps the session so the user can add more clips).
   */
  async function finish(session, deliver) {
    if (session.state === 'merging') throw new MergeError('BUSY');
    if (session.state !== 'collecting') throw new MergeError('NOT_ACTIVE');
    session.state = 'merging';
    touch(session);
    let keep = false;
    try {
      await Promise.allSettled([...session.pending]);
      if (session.state !== 'merging') throw new MergeError('NOT_ACTIVE'); // closed by expiry/cancel meanwhile
      const ready = session.slots.filter((x) => x.state === 'ready').sort((a, b) => a.n - b.n);
      if (ready.length < 2) { keep = true; throw new MergeError('TOO_FEW', `${ready.length} clip(s)`); }

      const list = path.join(session.dir, 'list.txt');
      const out = path.join(session.dir, 'merged.mp3');
      // Relative names + concat's default safe mode: the list can only reach files next to it.
      fs.writeFileSync(list, ready.map((x) => `file '${x.file}'`).join('\n') + '\n');
      try {
        await run([
          '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
          '-protocol_whitelist', 'file',
          '-f', 'concat', '-i', list,
          '-vn', '-c:a', 'libmp3lame', '-b:a', MP3_BITRATE,
          '-ar', String(SAMPLE_RATE), '-ac', String(CHANNELS), '-map_metadata', '-1',
          out,
        ], { timeoutMs: L.mergeTimeoutMs });
      } catch (e) {
        log.error(`ffmpeg merge failed (${session.id}): ${tail(e?.stderr || e?.message)}`);
        throw new MergeError('PROCESS_FAILED', tail(e?.message));
      }
      const size = fs.statSync(out).size;
      if (size > L.maxOutputBytes) throw new MergeError('OUTPUT_TOO_BIG', `${size} bytes`);
      const buffer = fs.readFileSync(out);
      const seconds = ready.reduce((sum, x) => sum + x.seconds, 0);
      return await deliver({ buffer, seconds, clips: ready.length });
    } finally {
      if (keep && session.state === 'merging') { session.state = 'collecting'; touch(session); } else closeSession(session);
    }
  }

  /** Ends the session and deletes its files. Refused while a merge is running. */
  function cancel(session) {
    if (session.state === 'merging') throw new MergeError('BUSY');
    if (session.state === 'closed') throw new MergeError('NOT_ACTIVE');
    closeSession(session); // clips still in flight notice the closed state and clean up after themselves
  }

  /** Expires idle sessions and retries folders a failed delete left behind. */
  function sweep() {
    const t = now();
    let expired = 0;
    for (const s of [...sessions.values()]) {
      if (s.state !== 'collecting' || t - s.lastActivity <= L.idleMs) continue;
      const { chatId, meta, onExpire } = s;
      closeSession(s);
      expired++;
      if (typeof onExpire === 'function') {
        try { Promise.resolve(onExpire({ chatId, meta })).catch(() => {}); } catch { /* notification is best-effort */ }
      }
    }
    sweepOrphans({ minAgeMs: ORPHAN_MIN_AGE_MS });
    return expired;
  }

  let timer = null;
  if (startTimer) {
    timer = setInterval(sweep, L.sweepEveryMs);
    timer.unref?.();
  }

  function dispose() {
    if (timer) clearInterval(timer);
    timer = null;
    for (const s of [...sessions.values()]) closeSession(s);
  }

  return {
    limits: L,
    accountId,
    baseDir: root,
    hasSessions: () => sessions.size > 0,
    sessionCount: () => sessions.size,
    findSession,
    startSession,
    addClip,
    status,
    finish,
    cancel,
    sweep,
    dispose,
  };
}

export default { createAudioMergeService, limitsFromEnv, MergeError, sniffAudio, saveStreamToFile, DEFAULT_LIMITS };
