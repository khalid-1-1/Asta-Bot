import fs from 'fs';
import path from 'path';
import { execFile, spawnSync } from 'child_process';
import { promisify } from 'util';
import { isTermux, isWindows } from './environment.js';

const execFileAsync = promisify(execFile);
const TERMUX_FFMPEG_PATH = '/data/data/com.termux/files/usr/bin/ffmpeg';
const DEFAULT_PATHS = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/snap/bin/ffmpeg'];

let cached = null; // { bin, at }
const CACHE_MS = 5 * 60_000;

/** True when running `<bin> -version` works. Never throws. */
function works(bin) {
  try {
    const r = spawnSync(bin, ['-version'], { timeout: 8000, windowsHide: true, stdio: 'ignore' });
    return r.status === 0;
  } catch { return false; }
}

/**
 * The ffmpeg to use, in order: FFMPEG_PATH (only if it really runs - a stale path in .env must not break a
 * machine that has ffmpeg in PATH), the Termux binary, "ffmpeg" from PATH, the usual install locations.
 * Nothing needs to be configured when ffmpeg is installed normally. The answer is remembered for a few minutes;
 * when nothing works it falls back to the bare name "ffmpeg" so the error message stays "not installed".
 */
export function resolveFfmpegBinary({ refresh = false } = {}) {
  if (!refresh && cached && Date.now() - cached.at < CACHE_MS) return cached.bin;
  const candidates = [];
  if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
  if (isTermux()) candidates.push(TERMUX_FFMPEG_PATH);
  candidates.push(isWindows() ? 'ffmpeg.exe' : 'ffmpeg', 'ffmpeg');
  if (!isWindows()) candidates.push(...DEFAULT_PATHS);
  else candidates.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin', 'ffmpeg.exe'), 'C:\\ffmpeg\\bin\\ffmpeg.exe');
  for (const c of [...new Set(candidates)]) {
    if (path.isAbsolute(c) && !fs.existsSync(c)) continue;
    if (works(c)) { cached = { bin: c, at: Date.now() }; return c; }
  }
  cached = { bin: 'ffmpeg', at: Date.now() };
  return 'ffmpeg';
}

export async function runFfmpeg(args, { timeoutMs = 60_000 } = {}) {
  try {
    return await execFileAsync(resolveFfmpegBinary(), args, {
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (e) {
    if (e.code === 'ENOENT') {
      cached = null;
      throw new Error('ffmpeg غير مثبت أو غير موجود في PATH (يمكنك تحديد مساره في FFMPEG_PATH داخل .env)');
    }
    throw e;
  }
}

/** True when this ffmpeg can write WebP (libwebp) - needed for stickers. Cached with the binary. */
let webpCache = null;
export async function ffmpegHasWebp() {
  const bin = resolveFfmpegBinary();
  if (webpCache && webpCache.bin === bin) return webpCache.ok;
  let ok = false;
  try {
    const { stdout } = await execFileAsync(bin, ['-hide_banner', '-encoders'], { timeout: 10_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    ok = /libwebp/.test(String(stdout));
  } catch { ok = false; }
  webpCache = { bin, ok };
  return ok;
}

export default { resolveFfmpegBinary, runFfmpeg, ffmpegHasWebp };
