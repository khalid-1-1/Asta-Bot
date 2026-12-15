import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import axios from "axios";
import { runFfmpeg } from "./ffmpeg.js";

export const VOICE_STYLES = Object.freeze({
  "ميسي": { pitch: 1.0, speed: 1.05 },
  "نيمار": { pitch: 1.05, speed: 1.1 },
  "مبابي": { pitch: 1.08, speed: 1.12 },
  "غوكو": { pitch: 1.12, speed: 1.15 },
  "زونغلي": { pitch: 0.78, speed: 0.95 },
  "ناهيدا": { pitch: 1.25, speed: 1.0 },
  "نامي": { pitch: 1.22, speed: 1.05 },
  "يوكي": { pitch: 1.3, speed: 1.1 },
  "ايمينيم": { pitch: 0.95, speed: 1.35 },
  "رابر": { pitch: 0.9, speed: 1.25 },
  "سنوب": { pitch: 0.82, speed: 0.9 },
  "دريك": { pitch: 0.88, speed: 1.0 },
  "كانيه": { pitch: 0.92, speed: 1.1 },
  "مورغان": { pitch: 0.75, speed: 0.88 },
  "صموئيل": { pitch: 0.85, speed: 0.95 },
  "ذاروك": { pitch: 0.7, speed: 0.85 },
  "جوروغان": { pitch: 0.9, speed: 1.2 },
  "اندروتيت": { pitch: 0.8, speed: 1.15 },
});

export const DEFAULT_STYLE = Object.freeze({ pitch: 0.8, speed: 0.88 });
export const VOICES = Object.freeze(Object.keys(VOICE_STYLES));

const API_TIMEOUT_MS = 45_000;
const DOWNLOAD_TIMEOUT_MS = 45_000;
const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const MIN_AUDIO_BYTES = 800;

export function apiBases(env = process.env) {
  const primary = String(env.ANIME_TTS_API || "https://engez.a7a.online/api/v1").trim();
  const extra = String(env.ANIME_TTS_API_FALLBACKS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return [primary, ...extra].map((s) => s.replace(/\/+$/, "")).filter(Boolean);
}

export function looksLikeAudio(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < MIN_AUDIO_BYTES) return false;
  const head = buf.subarray(0, 12);
  const ascii = head.toString("latin1");
  if (ascii.startsWith("ID3") || ascii.startsWith("OggS") || ascii.startsWith("RIFF") || ascii.startsWith("fLaC")) return true;
  if (ascii.slice(4, 8) === "ftyp") return true;
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return true;
  if (head[0] === 0x1a && head[1] === 0x45) return true;
  return false;
}

export function extractAudioUrl(payload) {
  if (!payload || typeof payload !== "object") return null;
  const candidates = [
    payload.response?.url, payload.response?.audio, payload.result?.url, payload.result?.audio,
    payload.data?.url, payload.data?.audio, payload.url, payload.audio, payload.audio_url,
    typeof payload.response === "string" ? payload.response : null,
    typeof payload.result === "string" ? payload.result : null,
  ];
  const url = candidates.find((c) => typeof c === "string" && /^https?:\/\//i.test(c));
  return url || null;
}

async function withRetries(fn, { retries = 1, delayMs = 800 } = {}) {
  let last;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn(i);
    } catch (err) {
      last = err;
      if (i < retries) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw last;
}

export async function fetchAnimeVoice({ text, voice, http = axios, bases = apiBases() }) {
  let lastError = new Error("لم يتم ضبط خدمة الأصوات");
  for (const base of bases) {
    try {
      return await withRetries(async () => {
        const params = new URLSearchParams({ text, voice });
        const res = await http.get(`${base}/tools/anime-tts?${params}`, {
          timeout: API_TIMEOUT_MS,
          responseType: "arraybuffer",
          maxContentLength: MAX_AUDIO_BYTES,
          validateStatus: (s) => s >= 200 && s < 300,
        });
        const body = Buffer.from(res.data);
        if (looksLikeAudio(body)) return body;
        let payload = null;
        try { payload = JSON.parse(body.toString("utf8")); } catch { payload = null; }
        if (!payload) throw new Error("رد غير مفهوم من خدمة الصوت");
        if (payload.success === false) throw new Error(payload.error || payload.message || "فشل توليد الصوت");
        const url = extractAudioUrl(payload);
        if (!url) throw new Error("لم يتم العثور على رابط الصوت");
        const file = await http.get(url, { timeout: DOWNLOAD_TIMEOUT_MS, responseType: "arraybuffer", maxContentLength: MAX_AUDIO_BYTES });
        const audio = Buffer.from(file.data);
        if (!looksLikeAudio(audio)) throw new Error("الملف الناتج ليس ملفًا صوتيًا صالحًا");
        return audio;
      }, { retries: 1 });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

export function googleTtsUrls(text, lang) {
  const q = encodeURIComponent(text);
  return [
    `https://translate.google.com/translate_tts?ie=UTF-8&q=${q}&tl=${lang}&client=tw-ob`,
    `https://translate.googleapis.com/translate_tts?ie=UTF-8&q=${q}&tl=${lang}&client=gtx`,
    `https://translate.google.com/translate_tts?ie=UTF-8&q=${q}&tl=${lang}&client=gtx&ttsspeed=1`,
  ];
}

export async function fetchGoogleVoice({ text, http = axios }) {
  const lang = /[\u0600-\u06FF]/.test(text) ? "ar" : "en";
  let lastError = new Error("فشل توليد الصوت");
  for (const url of googleTtsUrls(text, lang)) {
    try {
      return await withRetries(async () => {
        const res = await http.get(url, {
          timeout: 30_000,
          responseType: "arraybuffer",
          maxContentLength: MAX_AUDIO_BYTES,
          headers: { "User-Agent": "Mozilla/5.0", Referer: "https://translate.google.com/" },
        });
        const audio = Buffer.from(res.data);
        if (!looksLikeAudio(audio)) throw new Error("رد غير صالح من خدمة الصوت");
        return audio;
      }, { retries: 1 });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

export function buildFilter({ pitch = 1, speed = 1 } = {}) {
  const p = Math.min(2, Math.max(0.5, Number(pitch) || 1));
  const s = Math.min(2, Math.max(0.5, Number(speed) || 1));
  const tempo = Math.min(2, Math.max(0.5, s / p));
  return `asetrate=44100*${p.toFixed(3)},aresample=44100,atempo=${tempo.toFixed(3)}`;
}

export async function toWhatsAppVoice(buffer, { style = null, ffmpeg = runFfmpeg } = {}) {
  const dir = path.join(os.tmpdir(), "asta-voice");
  fs.mkdirSync(dir, { recursive: true });
  const id = `${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const input = path.join(dir, `in_${id}.bin`);
  const output = path.join(dir, `out_${id}.ogg`);
  try {
    fs.writeFileSync(input, buffer);
    const args = ["-y", "-i", input, "-vn"];
    if (style) args.push("-af", buildFilter(style));
    args.push("-c:a", "libopus", "-b:a", "48k", "-ar", "48000", "-ac", "1", "-f", "ogg", output);
    await ffmpeg(args);
    const out = fs.readFileSync(output);
    if (!out.length) throw new Error("فشل تحويل الصوت");
    return out;
  } finally {
    for (const f of [input, output]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
}

export async function synthesize({ text, voice = null, http = axios, ffmpeg = runFfmpeg, bases = apiBases() }) {
  if (!voice) {
    const raw = await fetchGoogleVoice({ text, http });
    const ogg = await toWhatsAppVoice(raw, { style: DEFAULT_STYLE, ffmpeg });
    return { buffer: ogg, mimetype: "audio/ogg; codecs=opus", ptt: true, via: "default" };
  }
  const style = VOICE_STYLES[voice] || DEFAULT_STYLE;
  let apiAudio = null;
  let apiError = null;
  try {
    apiAudio = await fetchAnimeVoice({ text, voice, http, bases });
  } catch (err) {
    apiError = err;
  }
  if (apiAudio) {
    try {
      const ogg = await toWhatsAppVoice(apiAudio, { ffmpeg });
      return { buffer: ogg, mimetype: "audio/ogg; codecs=opus", ptt: true, via: "api" };
    } catch {
      return { buffer: apiAudio, mimetype: "audio/mpeg", ptt: false, via: "api-raw" };
    }
  }
  const raw = await fetchGoogleVoice({ text, http });
  const ogg = await toWhatsAppVoice(raw, { style, ffmpeg });
  return { buffer: ogg, mimetype: "audio/ogg; codecs=opus", ptt: true, via: "style-fallback", apiError: apiError?.message || null };
}

export default { synthesize, VOICES, VOICE_STYLES, looksLikeAudio, extractAudioUrl, buildFilter };
