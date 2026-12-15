
const KEY_VALUE = /\b(pass(?:word|wd|phrase)?|token|secret|api[_-]?key|apikey|auth(?:orization)?|cookie|session(?:id)?|creds?|private[_-]?key|noise[_-]?key|pairing[_-]?code)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi;
const LONG_B64 = /\b[A-Za-z0-9+\/]{40,}={0,2}\b/g;

export function redactSecrets(text) {
    if (typeof text !== "string" || text.length === 0) return text;

    return text
        .replace(BEARER, (m, scheme) => `${scheme} [redacted]`)
        .replace(KEY_VALUE, (m, key, sep) => `${key}${sep}[redacted]`)
        .replace(LONG_B64, "[redacted]");
}

export function redactLogEntries(entries) {
    return (entries || []).map((entry) => {
        const out = {};
        for (const [k, v] of Object.entries(entry)) out[k] = typeof v === "string" ? redactSecrets(v) : v;
        return out;
    });
}

export default { redactSecrets, redactLogEntries };
