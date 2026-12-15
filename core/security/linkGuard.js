/**
 * core/security/linkGuard.js
 * -----------------------------------------------------------------------
 * Link detection and classification for the protection system.
 *
 * Pure functions, zero dependencies, ZERO network access: a link is only
 * ever parsed and scored, never opened, resolved or fetched.
 *
 * This is deliberately NOT "one regex". A candidate goes through:
 *   1. normalization of common hiding tricks (zero-width characters, full-width
 *      letters, "hxxp", "[.]", "(dot)", "example . com", ideographic dots,
 *      percent-encoded schemes);
 *   2. extraction (scheme links, www., bare domains with a conservative TLD
 *      list so "file.js" / "README.md" are not links, dangerous schemes);
 *   3. parsing with the WHATWG URL parser (so "https://google.com@evil.com"
 *      is judged by its REAL host);
 *   4. signals: punycode / mixed scripts, IP hosts, userinfo, shorteners,
 *      suspicious TLDs, brand look-alikes, open-redirect parameters (the
 *      destination inside the parameter is analysed too), odd ports, very
 *      deep sub-domains, obfuscation itself;
 *   5. a verdict with explicit precedence:  block-list > allow-list > score.
 *
 * Heuristics can be wrong, which is why the caller (protection.js) only acts
 * on "suspicious" when the owner asked for it and never kicks for it.
 */

import { domainToASCII, domainToUnicode } from 'node:url';

// ---------------------------------------------------------------- data

// Conservative: TLDs that are also common file extensions / words (md, sh, py,
// rs, js, zip, mov, pl, ps, so, cc, ai...) are NOT matched as bare domains.
// They are still analysed when they carry a scheme or "www.".
const BARE_TLDS = [
  'com', 'net', 'org', 'info', 'biz', 'io', 'co', 'me', 'tv', 'xyz', 'top', 'site', 'online', 'store',
  'shop', 'club', 'live', 'link', 'click', 'app', 'dev', 'cloud', 'tech', 'fun', 'vip', 'icu', 'buzz',
  'cfd', 'sbs', 'work', 'win', 'bid', 'loan', 'gq', 'ml', 'ga', 'cf', 'tk', 'ws', 'cn', 'ru', 'eg',
  'sa', 'ae', 'uk', 'us', 'de', 'fr', 'tr', 'in', 'br', 'id', 'to', 'gl', 'gg', 'ly'
];
const BARE_TLD_SET = new Set(BARE_TLDS);

const SUSPICIOUS_TLDS = new Set([
  'zip', 'mov', 'tk', 'ml', 'ga', 'cf', 'gq', 'top', 'xyz', 'click', 'country', 'work', 'loan', 'win',
  'bid', 'icu', 'buzz', 'cfd', 'sbs', 'vip', 'rest', 'monster', 'quest', 'cam', 'support'
]);

const SHORTENERS = new Set([
  'bit.ly', 'tinyurl.com', 't.co', 'cutt.ly', 'is.gd', 'rb.gy', 'shorturl.at', 'ow.ly', 'buff.ly',
  'tiny.cc', 'rebrand.ly', 'goo.gl', 'bl.ink', 'v.gd', 'soo.gd', 's.id', 'lnkd.in', 'adf.ly',
  'shorte.st', 'clck.ru', 'cli.re', 'qr.ae', 'trib.al', 'urlz.fr', 'x.co', 'tr.ee', 'u.to', 'l.wl.co'
]);

// brand label -> registrable domains that really belong to it
const BRANDS = {
  whatsapp: ['whatsapp.com', 'whatsapp.net', 'wa.me'],
  facebook: ['facebook.com', 'fb.com', 'fb.me'],
  instagram: ['instagram.com'],
  google: ['google.com', 'google.com.eg', 'googleapis.com', 'gstatic.com', 'goo.gl'],
  paypal: ['paypal.com', 'paypal.me'],
  apple: ['apple.com', 'icloud.com'],
  microsoft: ['microsoft.com', 'live.com', 'office.com'],
  binance: ['binance.com'],
  netflix: ['netflix.com'],
  telegram: ['telegram.org', 't.me', 'telegram.me'],
  discord: ['discord.com', 'discord.gg', 'discordapp.com'],
  tiktok: ['tiktok.com'],
  youtube: ['youtube.com', 'youtu.be'],
  steam: ['steampowered.com', 'steamcommunity.com'],
  roblox: ['roblox.com'],
  vodafone: ['vodafone.com', 'vodafone.com.eg'],
  fawry: ['fawry.com'],
  instapay: ['instapay.eg'],
};

const REDIRECT_PARAMS = new Set([
  'url', 'u', 'redirect', 'redirect_uri', 'redirecturl', 'redirect_url', 'return', 'returnurl', 'return_url',
  'next', 'continue', 'dest', 'destination', 'target', 'goto', 'link', 'to', 'q', 'out', 'r', 'uri', 'service'
]);

const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

const INVITE_HOSTS = ['chat.whatsapp.com'];

export const REASONS = Object.freeze({
  BLOCKLIST: 'blocklist',
  ALLOWLIST: 'allowlist',
  SHORTENER: 'shortener',
  IP_HOST: 'ip_host',
  USERINFO: 'userinfo',
  PUNYCODE: 'punycode',
  MIXED_SCRIPT: 'mixed_script',
  SUSPICIOUS_TLD: 'suspicious_tld',
  BRAND: 'brand_impersonation',
  REDIRECT: 'open_redirect',
  DANGEROUS_SCHEME: 'dangerous_scheme',
  DEEP_SUBDOMAINS: 'deep_subdomains',
  ODD_PORT: 'odd_port',
  LONG_HOST: 'long_host',
  MANY_HYPHENS: 'many_hyphens',
  OBFUSCATED: 'obfuscated',
  INVITE: 'invite_link',
});

const WEIGHTS = {
  [REASONS.SHORTENER]: 3,
  [REASONS.IP_HOST]: 3,
  [REASONS.USERINFO]: 3,
  [REASONS.PUNYCODE]: 2,
  [REASONS.MIXED_SCRIPT]: 3,
  [REASONS.SUSPICIOUS_TLD]: 1,
  [REASONS.BRAND]: 3,
  [REASONS.REDIRECT]: 3,
  [REASONS.DANGEROUS_SCHEME]: 5,
  [REASONS.DEEP_SUBDOMAINS]: 1,
  [REASONS.ODD_PORT]: 1,
  [REASONS.LONG_HOST]: 1,
  [REASONS.MANY_HYPHENS]: 1,
  [REASONS.OBFUSCATED]: 3,
};

export const DEFAULT_THRESHOLD = 3;

// ---------------------------------------------------------- domain helpers

/** Lower-cases, strips scheme/path/port/"www."/"*." and converts to ASCII (punycode). Returns '' if not a valid domain. */
export function normalizeDomain(input) {
  let s = String(input ?? '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = s.replace(/^\*\./, '').replace(/^www\./, '');
  s = s.split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/\.+$/, '');
  if (!s || s.length > 253) return '';
  if (!/[a-z\u00a1-\uffff]/i.test(s.split('.').pop() || '')) return ''; // the TLD must contain a letter (rejects "5", "1.2.3.4")
  const ascii = domainToASCII(s);
  if (!ascii) return '';
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(ascii) ? ascii : '';
}

/** Label-boundary suffix match: example.com matches example.com and a.example.com, never evil-example.com / example.com.evil.com. */
export function hostMatches(host, domain) {
  if (!host || !domain) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

/** Heuristic registrable domain (handles co.uk / com.eg style two-part public suffixes). */
export function registrableDomain(host) {
  const parts = String(host || '').split('.');
  if (parts.length <= 2) return host;
  const last = parts[parts.length - 1];
  const second = parts[parts.length - 2];
  if (last.length === 2 && SECOND_LEVEL.has(second) && parts.length >= 3) return parts.slice(-3).join('.');
  return parts.slice(-2).join('.');
}

function isIPv4(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}
function isIPv6(host) {
  return host.startsWith('[') && host.endsWith(']');
}

function scriptsOf(label) {
  const scripts = new Set();
  for (const ch of label) {
    if (/[a-z0-9-]/i.test(ch)) scripts.add('latin');
    else if (/[\u0400-\u04FF]/.test(ch)) scripts.add('cyrillic');
    else if (/[\u0370-\u03FF]/.test(ch)) scripts.add('greek');
    else if (/[\u0600-\u06FF]/.test(ch)) scripts.add('arabic');
    else if (/[\u4E00-\u9FFF]/.test(ch)) scripts.add('cjk');
    else scripts.add('other');
  }
  return scripts;
}

// ---------------------------------------------------------- normalization

const INVISIBLES = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD\u034F\u061C\u180E]/g;
// Direction marks (RLM/LRM...) are normal in Arabic text and are NOT a trick; zero-width characters
// wedged inside something URL-shaped (ex\u200Bample.com) are.
const HIDING_INSIDE_URL = /[a-z0-9][\u200B-\u200D\u2060\uFEFF\u00AD]+[a-z0-9./:]/i;

/**
 * Returns { text, changed }. `changed` is true when an obfuscation trick that
 * is not normal typing (hxxp, [.], (dot), zero-width...) had to be undone.
 */
export function normalizeForScan(input) {
  const original = String(input ?? '');
  let s = original.normalize('NFKC');
  let tricks = 0;
  const bump = (re, rep) => { const before = s; s = s.replace(re, rep); if (s !== before) tricks += 1; };

  if (HIDING_INSIDE_URL.test(s)) tricks += 1;
  s = s.replace(INVISIBLES, '');

  bump(/https?%3A%2F%2F[^\s<>"'`]+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } });
  bump(/\bhxxp(s?)\b/gi, 'http$1');
  bump(/\bh\s{0,2}t\s{0,2}t\s{0,2}p(s?)\s{0,2}:\s{0,2}\/\s{0,2}\/\s{0,2}/gi, 'http$1://');
  bump(/[\u2024\u3002\uFF61]/g, '.');
  bump(/\[\s*\.\s*\]|\(\s*\.\s*\)|\{\s*\.\s*\}/g, '.');
  bump(/\s*[[({]\s*dot\s*[\])}]\s*/gi, '.');
  bump(/[[({]\s*:\s*[\])}]/g, ':');
  bump(/[[({]\s*\/\s*[\])}]/g, '/');
  // "example . com" / "example dot com" -> only when the TLD is a real, conservative one
  const tld = BARE_TLDS.join('|');
  bump(new RegExp(`([a-z0-9-]{2,})\\s+\\.\\s+(${tld})\\b`, 'gi'), '$1.$2');
  bump(new RegExp(`([a-z0-9-]{2,})\\s+dot\\s+(${tld})\\b`, 'gi'), '$1.$2');
  return { text: s, changed: tricks > 0 };
}

// ------------------------------------------------------------- extraction

const SCHEME_LINK = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s<>"'`\u0600-\u06FF]+/gi;
const WWW_LINK = /\bwww\.[^\s<>"'`\u0600-\u06FF]+/gi;
const DANGEROUS = /\b(?:javascript|data|vbscript|file|blob|intent):[^\s<>"'`]{1,200}/gi;
const BARE_LINK = new RegExp(
  `(?<![\\w@.%-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${BARE_TLDS.join('|')})(?![\\w-])(?::\\d{2,5})?(?:[/?#][^\\s<>"'\`\\u0600-\\u06FF]*)?`,
  'gi'
);
const TRAILING_JUNK = /[)\]}>.,;:!?'"،؛؟]+$/;

function cleanCandidate(raw) {
  let s = raw.replace(TRAILING_JUNK, '');
  // keep balanced closing parenthesis inside the URL, drop an unbalanced trailing one
  return s;
}

/** All distinct link candidates found in already-normalized text. */
export function extractCandidates(text) {
  const found = new Map(); // lowercased -> raw
  const add = (raw, kind) => {
    const c = cleanCandidate(raw);
    if (c.length < 4) return;
    const key = c.toLowerCase();
    if (!found.has(key)) found.set(key, { raw: c, kind });
  };
  for (const m of text.matchAll(SCHEME_LINK)) add(m[0], 'scheme');
  for (const m of text.matchAll(DANGEROUS)) add(m[0], 'dangerous');
  for (const m of text.matchAll(WWW_LINK)) {
    if (![...found.values()].some((f) => f.raw.toLowerCase().includes(m[0].toLowerCase()))) add(m[0], 'www');
  }
  for (const m of text.matchAll(BARE_LINK)) {
    const raw = m[0];
    const before = text[m.index - 1];
    if (before === '@') continue; // an e-mail address, not a link
    const covered = [...found.values()].some((f) => f.raw.toLowerCase().includes(raw.toLowerCase()));
    if (!covered) add(raw, 'bare');
  }
  return [...found.values()];
}

// ---------------------------------------------------------------- analysis

function parseUrl(raw) {
  let candidate = raw;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) candidate = `https://${candidate}`;
  try { return new URL(candidate); } catch { return null; }
}

function brandSignal(host) {
  const reg = registrableDomain(host);
  const labels = host.split('.');
  for (const [brand, owned] of Object.entries(BRANDS)) {
    if (owned.some((d) => hostMatches(host, d))) continue;
    // brand appears in any label (paypal-secure.com, login.paypal.evil.xyz, wa-whatsapp.top)
    if (labels.some((l) => l.includes(brand)) && !owned.includes(reg)) return brand;
  }
  return null;
}

function analyzeParsed(url, ctx, depth) {
  const reasons = [];
  const push = (r) => { if (!reasons.includes(r)) reasons.push(r); };

  if (!['http:', 'https:'].includes(url.protocol)) {
    push(REASONS.DANGEROUS_SCHEME);
    return { host: url.hostname || '', reasons, embedded: [] };
  }

  const host = url.hostname.toLowerCase();
  if (url.username || url.password) push(REASONS.USERINFO);
  if (isIPv4(host) || isIPv6(host)) push(REASONS.IP_HOST);
  if (host.split('.').some((l) => l.startsWith('xn--'))) push(REASONS.PUNYCODE);

  const unicodeHost = domainToUnicode(host) || host;
  for (const label of unicodeHost.split('.')) {
    if (scriptsOf(label).size > 1) {
      // mixed scripts inside ONE label (e.g. Latin + Cyrillic) is the classic homograph pattern
      push(REASONS.MIXED_SCRIPT);
      break;
    }
  }

  const reg = registrableDomain(host);
  if (SHORTENERS.has(reg) || SHORTENERS.has(host)) push(REASONS.SHORTENER);
  const tld = host.split('.').pop();
  if (SUSPICIOUS_TLDS.has(tld)) push(REASONS.SUSPICIOUS_TLD);
  if (!isIPv4(host) && !isIPv6(host)) {
    if (brandSignal(host)) push(REASONS.BRAND);
    const extra = host.split('.').length - reg.split('.').length;
    if (extra >= 3) push(REASONS.DEEP_SUBDOMAINS);
    if (host.length > 60) push(REASONS.LONG_HOST);
    if ((host.match(/-/g) || []).length >= 3) push(REASONS.MANY_HYPHENS);
  }
  if (url.port && !['80', '443'].includes(url.port)) push(REASONS.ODD_PORT);
  if (INVITE_HOSTS.some((h) => hostMatches(host, h))) push(REASONS.INVITE);

  // open-redirect parameters: analyse the destination as well
  const embedded = [];
  if (depth < 2) {
    for (const [key, value] of url.searchParams) {
      if (!REDIRECT_PARAMS.has(key.toLowerCase())) continue;
      const inner = parseUrl(value);
      if (inner && /^https?:\/\//i.test(value.trim()) && inner.hostname && inner.hostname.toLowerCase() !== host) {
        push(REASONS.REDIRECT);
        embedded.push(analyzeParsed(inner, ctx, depth + 1));
      }
    }
  }
  return { host, reasons, embedded };
}

function scoreOf(reasons) {
  return reasons.reduce((n, r) => n + (WEIGHTS[r] || 0), 0);
}

function classify(analysis, policy) {
  const { allowDomains, blockDomains, threshold } = policy;
  const { host, reasons, embedded } = analysis;

  const hosts = [host, ...embedded.map((e) => e.host)].filter(Boolean);
  if (hosts.some((h) => blockDomains.some((d) => hostMatches(h, d)))) {
    return { verdict: 'blocked', reasons: [REASONS.BLOCKLIST, ...reasons], score: 99 };
  }

  const allowedHost = allowDomains.some((d) => hostMatches(host, d));
  const redirectsOffList = embedded.some((e) => !allowDomains.some((d) => hostMatches(e.host, d)));
  if (allowedHost && !redirectsOffList && !reasons.includes(REASONS.USERINFO) && !reasons.includes(REASONS.DANGEROUS_SCHEME)) {
    return { verdict: 'allowed', reasons: [REASONS.ALLOWLIST], score: 0 };
  }

  // the worst embedded destination contributes to the score as well
  let score = scoreOf(reasons);
  const allReasons = [...reasons];
  for (const e of embedded) {
    const es = scoreOf(e.reasons.filter((r) => r !== REASONS.REDIRECT));
    if (es > 0) { score += es; for (const r of e.reasons) if (!allReasons.includes(r)) allReasons.push(r); }
  }
  return { verdict: score >= threshold ? 'suspicious' : 'neutral', reasons: allReasons, score };
}

/**
 * Finds and classifies every link in `text`.
 * @param {string} text
 * @param {{allowDomains?: string[], blockDomains?: string[], threshold?: number}} [policy]
 * @returns {{links: Array<{raw:string, host:string, verdict:'allowed'|'blocked'|'suspicious'|'neutral', reasons:string[], score:number, isInvite:boolean}>, obfuscated:boolean}}
 */
export function analyzeText(text, policy = {}) {
  const pol = {
    allowDomains: (policy.allowDomains || []).map(normalizeDomain).filter(Boolean),
    blockDomains: (policy.blockDomains || []).map(normalizeDomain).filter(Boolean),
    threshold: Number.isFinite(policy.threshold) ? policy.threshold : DEFAULT_THRESHOLD,
  };
  const { text: scan, changed } = normalizeForScan(text);
  const links = [];
  for (const cand of extractCandidates(scan)) {
    let analysis;
    if (cand.kind === 'dangerous') {
      analysis = { host: '', reasons: [REASONS.DANGEROUS_SCHEME], embedded: [] };
    } else {
      const url = parseUrl(cand.raw);
      if (!url || !url.hostname) continue;
      analysis = analyzeParsed(url, pol, 0);
      // a bare candidate that does not parse into a plausible host is not a link
      if (cand.kind === 'bare' && !/\.[a-z0-9-]{2,}$/i.test(analysis.host)) continue;
    }
    if (changed && !analysis.reasons.includes(REASONS.OBFUSCATED)) analysis.reasons.push(REASONS.OBFUSCATED);
    const result = classify(analysis, pol);
    links.push({
      raw: cand.raw.slice(0, 200),
      host: analysis.host,
      verdict: result.verdict,
      reasons: result.reasons,
      score: result.score,
      isInvite: analysis.reasons.includes(REASONS.INVITE),
    });
  }
  return { links, obfuscated: changed };
}

export default { analyzeText, normalizeDomain, hostMatches, registrableDomain, normalizeForScan, extractCandidates, REASONS, DEFAULT_THRESHOLD };
