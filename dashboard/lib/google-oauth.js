import crypto from "crypto";
import { ROLES } from "./roles.js";

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const JWKS_ENDPOINT = "https://www.googleapis.com/oauth2/v3/certs";
const VALID_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const SCOPE = "openid email profile";
const STATE_COOKIE = "asta_google_state";
const STATE_COOKIE_PATH = "/auth/google";
const STATE_TTL_MS = 10 * 60 * 1000;
const STATE_COOKIE_MAX_AGE_SECONDS = 600;
const CLOCK_SKEW_MS = 60 * 1000;
const HTTP_TIMEOUT_MS = 10 * 1000;
const JWKS_TTL_MS = 60 * 60 * 1000;

export class GoogleAuthError extends Error {
    constructor(code) {
        super(code);
        this.name = "GoogleAuthError";
        this.code = code;
    }
}

function splitEmails(raw) {
    const out = [];
    for (const piece of String(raw || "").split(/[\s,;]+/)) {
        const email = piece.trim().toLowerCase();
        if (!email) continue;
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) continue;
        if (!out.includes(email)) out.push(email);
    }
    return out;
}

function isUsableRedirect(uri) {
    let parsed;
    try {
        parsed = new URL(uri);
    } catch (e) {
        return false;
    }
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol !== "http:") return false;
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
}

export function loadGoogleOAuthConfig(env = process.env) {
    const clientId = String(env.GOOGLE_CLIENT_ID || "").trim();
    const clientSecret = String(env.GOOGLE_CLIENT_SECRET || "").trim();
    const redirectUri = String(env.GOOGLE_REDIRECT_URI || "").trim();
    const allowedEmails = splitEmails(env.GOOGLE_ALLOWED_EMAILS);
    const ownerUsername = String(env.GOOGLE_OWNER_USERNAME || "").trim() || null;
    const redirectOk = Boolean(redirectUri) && isUsableRedirect(redirectUri);
    const enabled = Boolean(clientId && clientSecret && redirectOk && allowedEmails.length);
    return { enabled, clientId, clientSecret, redirectUri, allowedEmails, ownerUsername };
}

function constantTimeEqual(a, b) {
    const left = Buffer.from(String(a == null ? "" : a));
    const right = Buffer.from(String(b == null ? "" : b));
    if (left.length !== right.length || left.length === 0) {
        const filler = Buffer.alloc(Math.max(left.length, right.length, 1));
        crypto.timingSafeEqual(filler, filler);
        return false;
    }
    return crypto.timingSafeEqual(left, right);
}

function readJsonPart(part) {
    let decoded;
    try {
        decoded = Buffer.from(String(part), "base64url").toString("utf8");
    } catch (e) {
        throw new GoogleAuthError("invalid_token");
    }
    try {
        const parsed = JSON.parse(decoded);
        if (!parsed || typeof parsed !== "object") throw new Error("not an object");
        return parsed;
    } catch (e) {
        throw new GoogleAuthError("invalid_token");
    }
}

export function createGoogleOAuth(config, deps = {}) {
    const fetchImpl = deps.fetchImpl || ((url, init) => globalThis.fetch(url, init));
    const now = deps.now || (() => Date.now());
    const states = new Map();
    let jwksCache = { keys: null, expiresAt: 0 };

    function sweepStates() {
        const current = now();
        for (const [key, record] of states) {
            if (record.expiresAt <= current) states.delete(key);
        }
    }

    function issueState() {
        sweepStates();
        const state = crypto.randomBytes(32).toString("base64url");
        states.set(state, { expiresAt: now() + STATE_TTL_MS });
        return state;
    }

    function stateMatches(cookieValue, queryValue) {
        if (!cookieValue || !queryValue) return false;
        return constantTimeEqual(cookieValue, queryValue);
    }

    function consumeState(state) {
        if (typeof state !== "string" || !state) return false;
        const record = states.get(state);
        states.delete(state);
        if (!record) return false;
        return record.expiresAt > now();
    }

    function buildAuthUrl(state) {
        const url = new URL(AUTH_ENDPOINT);
        url.searchParams.set("client_id", config.clientId);
        url.searchParams.set("redirect_uri", config.redirectUri);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("scope", SCOPE);
        url.searchParams.set("state", state);
        url.searchParams.set("access_type", "online");
        url.searchParams.set("prompt", "select_account");
        return url.toString();
    }

    async function requestJson(url, init, failureCode) {
        let response;
        try {
            response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
        } catch (e) {
            throw new GoogleAuthError(failureCode);
        }
        if (!response || !response.ok) throw new GoogleAuthError(failureCode);
        try {
            return await response.json();
        } catch (e) {
            throw new GoogleAuthError(failureCode);
        }
    }

    async function readJwks(force) {
        if (!force && jwksCache.keys && jwksCache.expiresAt > now()) return jwksCache.keys;
        const body = await requestJson(JWKS_ENDPOINT, { method: "GET", headers: { Accept: "application/json" } }, "keys");
        const keys = Array.isArray(body?.keys) ? body.keys.filter((k) => k && typeof k.kid === "string") : [];
        if (!keys.length) throw new GoogleAuthError("keys");
        jwksCache = { keys, expiresAt: now() + JWKS_TTL_MS };
        return keys;
    }

    async function verifyIdToken(idToken) {
        const parts = String(idToken || "").split(".");
        if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) throw new GoogleAuthError("invalid_token");
        const header = readJsonPart(parts[0]);
        const claims = readJsonPart(parts[1]);
        if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) throw new GoogleAuthError("invalid_token");

        let keys = await readJwks(false);
        let jwk = keys.find((k) => k.kid === header.kid) || null;
        if (!jwk) {
            keys = await readJwks(true);
            jwk = keys.find((k) => k.kid === header.kid) || null;
        }
        if (!jwk) throw new GoogleAuthError("invalid_token");

        let publicKey;
        try {
            publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
        } catch (e) {
            throw new GoogleAuthError("invalid_token");
        }
        let signatureOk = false;
        try {
            signatureOk = crypto.verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], "base64url"));
        } catch (e) {
            signatureOk = false;
        }
        if (!signatureOk) throw new GoogleAuthError("invalid_token");

        const current = now();
        if (typeof claims.iss !== "string" || !VALID_ISSUERS.includes(claims.iss)) throw new GoogleAuthError("invalid_token");
        const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        if (!audience.includes(config.clientId)) throw new GoogleAuthError("invalid_token");
        if (typeof claims.exp !== "number" || claims.exp * 1000 + CLOCK_SKEW_MS <= current) throw new GoogleAuthError("invalid_token");
        if (typeof claims.iat !== "number" || claims.iat * 1000 - CLOCK_SKEW_MS > current) throw new GoogleAuthError("invalid_token");
        if (typeof claims.azp === "string" && claims.azp && claims.azp !== config.clientId) throw new GoogleAuthError("invalid_token");

        const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
        if (!email) throw new GoogleAuthError("invalid_token");
        const verified = claims.email_verified === true || claims.email_verified === "true";
        if (!verified) throw new GoogleAuthError("unverified_email");

        return {
            email,
            subject: typeof claims.sub === "string" ? claims.sub : null,
            name: typeof claims.name === "string" ? claims.name : null,
        };
    }

    function isAllowedEmail(email) {
        const wanted = String(email || "").trim().toLowerCase();
        if (!wanted) return false;
        return config.allowedEmails.includes(wanted);
    }

    function ownerAccount(authStore) {
        let users = [];
        try {
            users = authStore.listUsers() || [];
        } catch (e) {
            return null;
        }
        let user = null;
        if (config.ownerUsername) {
            const wanted = config.ownerUsername.toLowerCase();
            user = users.find((u) => String(u.username || "").toLowerCase() === wanted) || null;
        } else {
            user = users.find((u) => u && u.isPrimaryOwner) || null;
        }
        if (!user || user.disabled) return null;
        if (user.role !== ROLES.OWNER) return null;
        return user;
    }

    async function signIn({ code, authStore }) {
        if (typeof code !== "string" || !code.trim()) throw new GoogleAuthError("exchange");
        const body = new URLSearchParams({
            code: code.trim(),
            client_id: config.clientId,
            client_secret: config.clientSecret,
            redirect_uri: config.redirectUri,
            grant_type: "authorization_code",
        }).toString();
        const token = await requestJson(TOKEN_ENDPOINT, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
            body,
        }, "exchange");
        if (typeof token?.id_token !== "string" || !token.id_token) throw new GoogleAuthError("exchange");
        const identity = await verifyIdToken(token.id_token);
        if (!isAllowedEmail(identity.email)) throw new GoogleAuthError("not_allowed");
        const user = ownerAccount(authStore);
        if (!user) throw new GoogleAuthError("no_account");
        return { user, email: identity.email, name: identity.name };
    }

    function buildStateCookie(state, { secure } = {}) {
        const parts = [
            `${STATE_COOKIE}=${state}`,
            `Path=${STATE_COOKIE_PATH}`,
            "HttpOnly",
            "SameSite=Lax",
            `Max-Age=${STATE_COOKIE_MAX_AGE_SECONDS}`,
        ];
        if (secure) parts.push("Secure");
        return parts.join("; ");
    }

    function buildClearStateCookie({ secure } = {}) {
        const parts = [
            `${STATE_COOKIE}=`,
            `Path=${STATE_COOKIE_PATH}`,
            "HttpOnly",
            "SameSite=Lax",
            "Max-Age=0",
        ];
        if (secure) parts.push("Secure");
        return parts.join("; ");
    }

    return {
        enabled: Boolean(config.enabled),
        stateCookieName: STATE_COOKIE,
        allowedEmails: config.allowedEmails,
        issueState,
        consumeState,
        stateMatches,
        buildAuthUrl,
        verifyIdToken,
        isAllowedEmail,
        ownerAccount,
        signIn,
        buildStateCookie,
        buildClearStateCookie,
    };
}
