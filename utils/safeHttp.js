/**
 * utils/safeHttp.js
 * -----------------------------------------------------------------------
 * A small HTTP(S) client for fetching things the bot does NOT control
 * (a download service's JSON, the media file it points to).
 *
 * Defences, in the order a request meets them:
 *   1. URL policy: allowed protocols, allowed ports, no embedded credentials,
 *      bounded length, no localhost / *.local / *.internal names.
 *   2. Address policy: every address the host resolves to must be public.
 *      The check runs INSIDE the `lookup` the socket itself uses, so the
 *      address that was validated is the address that is connected to
 *      (a DNS-rebinding answer that changes between "check" and "connect"
 *      cannot slip through). IP-literal hosts are checked directly.
 *   3. Redirects are followed manually (max 3) and each hop goes through 1+2
 *      again, so a public URL cannot bounce the bot to an internal one.
 *   4. A hard overall deadline plus an idle timeout; sockets are destroyed on
 *      every failure path and timers are always cleared.
 *   5. Bodies are streamed with a byte cap (never buffered unbounded);
 *      downloads go straight to a file and are deleted if anything fails.
 *
 * An AbortController alone would only cancel the request; it is NOT relied on
 * as the protection - the policy checks above are.
 */

import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class SafeHttpError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'SafeHttpError';
    this.code = code;
    Object.assign(this, extra);
  }
}

// ------------------------------------------------------------ address policy

function ipv4ToInt(ip) {
  return ip.split('.').reduce((n, p) => (n * 256) + Number(p), 0);
}
const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, bits]) => ({ base: ipv4ToInt(base), mask: bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0 }));

function isPublicV4(ip) {
  const n = ipv4ToInt(ip) >>> 0;
  return !V4_BLOCKED.some((r) => ((n & r.mask) >>> 0) === ((r.base & r.mask) >>> 0));
}

function expandV6(ip) {
  let s = ip.toLowerCase().split('%')[0];
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const [a, b, c, d] = v4[1].split('.').map(Number);
    s = s.replace(v4[1], `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`);
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : null;
  const fill = t === null ? [] : Array(8 - h.length - t.length).fill('0');
  return [...h, ...fill, ...(t || [])].map((x) => parseInt(x || '0', 16));
}

function isPublicV6(ip) {
  const g = expandV6(ip);
  if (g.length !== 8 || g.some(Number.isNaN)) return false;
  const embeddedV4 = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g.every((x) => x === 0)) return false;                                  // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false;        // ::1
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return isPublicV4(embeddedV4(g[6], g[7])); // v4-mapped / compatible
  if (g[0] === 0x64 && g[1] === 0xff9b) return isPublicV4(embeddedV4(g[6], g[7])); // NAT64
  if (g[0] === 0x2002) return isPublicV4(embeddedV4(g[1], g[2]));              // 6to4
  if ((g[0] & 0xfe00) === 0xfc00) return false;                                // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return false;                                // fe80::/10 link local
  if ((g[0] & 0xff00) === 0xff00) return false;                                // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;                        // documentation
  return true;
}

/** True only for a globally routable address. Anything unparsable is treated as NOT public. */
export function isPublicAddress(ip) {
  const v = net.isIP(String(ip));
  if (v === 4) return isPublicV4(ip);
  if (v === 6) return isPublicV6(ip);
  return false;
}

const BLOCKED_NAME = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|private)$/i;

// ---------------------------------------------------------------- URL policy

/**
 * Validates a URL string against a policy. Returns the parsed URL or throws SafeHttpError.
 * @param {string} value
 * @param {{protocols?:string[], ports?:number[]|null, allowIpLiteral?:boolean, allowPrivate?:boolean, maxLength?:number}} [policy]
 */
export function checkUrl(value, { protocols = ['https:'], ports = [443], allowIpLiteral = false, allowPrivate = false, maxLength = 2048 } = {}) {
  const raw = String(value ?? '');
  if (!raw || raw.length > maxLength) throw new SafeHttpError('BAD_URL', 'invalid url length');
  let url;
  try { url = new URL(raw); } catch { throw new SafeHttpError('BAD_URL', 'unparsable url'); }
  if (!protocols.includes(url.protocol)) throw new SafeHttpError('BAD_PROTOCOL', `protocol not allowed: ${url.protocol}`);
  if (url.username || url.password) throw new SafeHttpError('BAD_URL', 'credentials in url are not allowed');
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
  if (ports && !ports.includes(port)) throw new SafeHttpError('BAD_URL', `port not allowed: ${port}`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new SafeHttpError('BAD_URL', 'missing host');
  if (net.isIP(host)) {
    if (!allowIpLiteral) throw new SafeHttpError('BLOCKED_ADDRESS', 'ip literal hosts are not allowed');
    if (!allowPrivate && !isPublicAddress(host)) throw new SafeHttpError('BLOCKED_ADDRESS', 'non-public address');
  } else if (!allowPrivate && BLOCKED_NAME.test(host)) {
    throw new SafeHttpError('BLOCKED_ADDRESS', 'internal host name');
  }
  return url;
}

// --------------------------------------------------------------------- client

/**
 * @param {{lookup?:Function, allowPrivate?:boolean, isPublic?:Function}} [deps] test seams only: production uses dns.lookup, allowPrivate=false and isPublicAddress
 */
export function createSafeHttp({ lookup = dns.lookup, allowPrivate = false, isPublic = isPublicAddress } = {}) {
  function guardedLookup(hostname, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : (options || {});
    lookup(hostname, { all: true, verbatim: true, family: opts.family || 0 }, (err, addrs) => {
      if (err) return cb(err);
      const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: net.isIP(addrs) }];
      if (!list.length || (!allowPrivate && list.some((a) => !isPublic(a.address)))) {
        return cb(new SafeHttpError('BLOCKED_ADDRESS', 'host resolves to a non-public address'));
      }
      return opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
    });
  }

  /**
   * Performs the request (following validated redirects) and hands the response to `onResponse`.
   * `onResponse(res, url)` must consume or destroy the stream; its return value is returned.
   */
  async function fetchStream(startUrl, {
    method = 'GET', headers = {}, timeoutMs = 30_000, maxRedirects = 3,
    protocols = ['https:'], ports = [443], allowIpLiteral = false,
  } = {}, onResponse) {
    const deadline = Date.now() + timeoutMs;
    let current = startUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const url = checkUrl(current, { protocols, ports, allowIpLiteral, allowPrivate });
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new SafeHttpError('TIMEOUT', 'deadline exceeded');

      const outcome = await new Promise((resolve, reject) => {
        const lib = url.protocol === 'https:' ? https : http;
        let settled = false;
        let req;
        // before the response: reject; after it: tear the socket down so the body read fails too
        const expire = () => { if (!settled) fail(new SafeHttpError('TIMEOUT', 'deadline exceeded')); else { try { req?.destroy(); } catch { /* ignore */ } } };
        const timer = setTimeout(expire, remaining);
        const clear = () => clearTimeout(timer);
        function fail(e) {
          if (settled) return;
          settled = true; clear();
          try { req?.destroy(); } catch { /* ignore */ }
          reject(e instanceof SafeHttpError ? e : new SafeHttpError('NETWORK', e?.message || 'network error', { cause: e }));
        }
        try {
          req = lib.request(url, { method, headers, lookup: guardedLookup, agent: false, timeout: Math.min(remaining, 20_000) }, (res) => {
            if (settled) { res.destroy(); return; }
            settled = true;
            const status = res.statusCode || 0;
            if (status >= 300 && status < 400 && res.headers.location) {
              res.resume(); clear(); req.destroy();
              resolve({ redirect: new URL(res.headers.location, url).toString() });
              return;
            }
            // the deadline keeps running while the caller reads the body
            Promise.resolve()
              .then(() => onResponse(res, url))
              .then((v) => { clear(); resolve({ value: v }); },
                (e) => {
                  clear(); try { res.destroy(); req.destroy(); } catch { /* ignore */ }
                  // a socket torn down by our own deadline is a timeout, not a network fault
                  const late = Date.now() >= deadline - 50;
                  reject(e instanceof SafeHttpError ? e : late ? new SafeHttpError('TIMEOUT', 'deadline exceeded') : new SafeHttpError('NETWORK', e?.message || 'network error', { cause: e }));
                });
          });
          req.on('timeout', () => { if (!settled) fail(new SafeHttpError('TIMEOUT', 'socket idle timeout')); else { try { req.destroy(); } catch { /* ignore */ } } });
          req.on('error', (e) => { if (settled) return; fail(e); });
          req.end();
        } catch (e) { fail(e); }
      });

      if (outcome.redirect) {
        if (hop === maxRedirects) throw new SafeHttpError('TOO_MANY_REDIRECTS', 'too many redirects');
        current = outcome.redirect;
        continue;
      }
      return outcome.value;
    }
    throw new SafeHttpError('TOO_MANY_REDIRECTS', 'too many redirects');
  }

  /** GET a JSON document (body capped). Throws SafeHttpError('HTTP_STATUS', {status}) on non-2xx. */
  async function getJson(url, { headers = {}, timeoutMs = 30_000, maxBytes = 1_000_000, ...policy } = {}) {
    return fetchStream(url, { headers: { Accept: 'application/json', ...headers }, timeoutMs, ...policy }, async (res) => {
      const chunks = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.length;
        if (size > maxBytes) { res.destroy(); throw new SafeHttpError('TOO_LARGE', 'response too large'); }
        chunks.push(chunk);
      }
      const status = res.statusCode || 0;
      const text = Buffer.concat(chunks).toString('utf8');
      let json;
      try { json = text ? JSON.parse(text) : null; } catch { json = undefined; }
      if (status < 200 || status >= 300) throw new SafeHttpError('HTTP_STATUS', `http ${status}`, { status, body: json });
      if (json === undefined) throw new SafeHttpError('BAD_JSON', 'response is not valid json', { status });
      return { status, json };
    });
  }

  /**
   * Streams a file to `destPath`. `inspect(head, contentType)` is called with the first bytes and must return
   * a value (kept in the result) or throw; the file is removed on ANY failure.
   */
  async function downloadToFile(url, destPath, { headers = {}, timeoutMs = 90_000, maxBytes, validateHead, inspect, ...policy } = {}) {
    const startedAt = Date.now();
    try {
      const out = await fetchStream(url, { headers, timeoutMs, ...policy }, async (res) => {
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) throw new SafeHttpError('HTTP_STATUS', `http ${status}`, { status });
        const contentType = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) throw new SafeHttpError('TOO_LARGE', 'file too large', { declared });
        if (validateHead) validateHead({ contentType, contentLength: Number.isFinite(declared) ? declared : null });

        let size = 0;
        let inspected;
        let head = Buffer.alloc(0);
        let done = false;
        const gate = new Transform({
          transform(chunk, _enc, cb) {
            size += chunk.length;
            if (size > maxBytes) return cb(new SafeHttpError('TOO_LARGE', 'file too large while streaming'));
            if (!done) {
              head = Buffer.concat([head, chunk]);
              if (head.length >= 32) {
                try { inspected = inspect ? inspect(head, contentType) : undefined; } catch (e) { return cb(e); }
                done = true;
              }
            }
            return cb(null, chunk);
          },
          flush(cb) {
            if (!done) {
              try { inspected = inspect ? inspect(head, contentType) : undefined; } catch (e) { return cb(e); }
            }
            return cb();
          },
        });
        const ac = new AbortController();
        const killer = setTimeout(() => ac.abort(), Math.max(1000, timeoutMs));
        try {
          await pipeline(res, gate, fs.createWriteStream(destPath, { flags: 'wx', mode: 0o600 }), { signal: ac.signal });
        } catch (e) {
          if (e instanceof SafeHttpError) throw e;
          if (e?.name === 'AbortError' || Date.now() - startedAt >= timeoutMs - 50) throw new SafeHttpError('TIMEOUT', 'download deadline exceeded');
          throw new SafeHttpError('NETWORK', e?.message || 'download failed', { cause: e });
        } finally { clearTimeout(killer); }
        return { bytes: size, contentType, inspected };
      });
      return out;
    } catch (e) {
      try { fs.rmSync(destPath, { force: true }); } catch { /* ignore */ }
      throw e;
    }
  }

  return { fetchStream, getJson, downloadToFile };
}

export default { createSafeHttp, checkUrl, isPublicAddress, SafeHttpError };
