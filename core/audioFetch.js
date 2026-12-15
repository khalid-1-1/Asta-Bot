export const MAX_AUDIO = 60 * 1024 * 1024;
const MAX_PARALLEL = 3;
let active = 0;

export async function fetchAudio(url, { fetcher = fetch, maxBytes = MAX_AUDIO, timeoutMs = 120000 } = {}) {
  if (new URL(url).protocol !== "https:") throw new Error("رابط التلاوة غير صالح.");
  if (active >= MAX_PARALLEL) throw new Error("فيه تحميلات كتير دلوقتي، جرّب بعد شوية.");
  active += 1;
  try {
    const res = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok || !res.body) throw new Error("التلاوة مش متاحة على السيرفر.");
    if (!/^(audio\/|application\/octet-stream)/i.test(res.headers.get("content-type") || "")) throw new Error("السيرفر مرجعش ملف صوت.");
    if (Number(res.headers.get("content-length")) > maxBytes) throw new Error("حجم التلاوة أكبر من المسموح.");
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > maxBytes) throw new Error("حجم التلاوة أكبر من المسموح.");
      chunks.push(chunk);
    }
    if (size < 1024) throw new Error("ملف التلاوة فاضي أو تالف.");
    return Buffer.concat(chunks);
  } catch (err) {
    if (err?.name === "TimeoutError") throw new Error("انتهت مهلة تحميل التلاوة.");
    throw err;
  } finally {
    active -= 1;
  }
}
