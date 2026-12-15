// utils/http.js
// Small fetch helpers shared by the plugins that talk to external services.
// The point: when a service is down/blocked, the user sees WHY (HTTP status,
// DNS/timeout, short body) instead of a silent failure or a generic "error".

export class HttpError extends Error {
  constructor(message, { status = 0, body = '', url = '' } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

export const hostOf = (url) => {
  try { return new URL(url).host; } catch { return String(url).slice(0, 40); }
};

/** Short, human-readable reason for any error thrown by fetch/our helpers. */
export function describeError(err) {
  if (!err) return 'خطأ غير معروف';
  if (err instanceof HttpError && err.status) {
    const snippet = String(err.body || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return `HTTP ${err.status}${snippet ? ` — ${snippet}` : ''}`;
  }
  const code = err.cause?.code || err.code;
  if (err.name === 'TimeoutError' || err.name === 'AbortError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'انتهت المهلة (السيرفر بطيء أو محجوب)';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'الدومين غير موجود أو مفيش إنترنت (DNS)';
  if (code === 'ECONNREFUSED') return 'السيرفر رفض الاتصال';
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return 'الاتصال اتقطع من السيرفر';
  if (code === 'CERT_HAS_EXPIRED' || String(code).startsWith('ERR_TLS') || String(code).startsWith('UNABLE_TO')) return `مشكلة شهادة SSL (${code})`;
  return String(err.message || err).slice(0, 160);
}

/** fetch with a hard timeout; throws HttpError (with status + body snippet) on non-2xx. */
export async function request(url, { method = 'GET', headers, body, timeoutMs = 20_000, as = 'json' } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const err = new HttpError(describeError(e), { url });
    err.cause = e;
    throw err;
  }
  if (!res.ok) {
    let text = '';
    try { text = await res.text(); } catch { /* ignore */ }
    throw new HttpError(`HTTP ${res.status}`, { status: res.status, body: text, url });
  }
  if (as === 'buffer') {
    return { res, data: Buffer.from(await res.arrayBuffer()) };
  }
  const text = await res.text();
  if (as === 'text') return { res, data: text };
  try {
    return { res, data: JSON.parse(text) };
  } catch {
    // كثير من الخدمات الميتة بترجّع صفحة HTML بدل JSON
    throw new HttpError('الرد مش JSON (الخدمة غالبًا واقفة أو اتغيّرت)', { status: res.status, body: text.slice(0, 120), url });
  }
}

export default { HttpError, hostOf, describeError, request };
