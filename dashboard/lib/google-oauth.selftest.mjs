import crypto from "crypto";
import { loadGoogleOAuthConfig, createGoogleOAuth, GoogleAuthError } from "./google-oauth.js";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
    if (ok) {
        console.log(`PASS - ${name}`);
        passed++;
    } else {
        console.log(`FAIL - ${name}${detail ? " :: " + detail : ""}`);
        failed++;
    }
}

const CLIENT_ID = "1234567890-abc.apps.googleusercontent.com";
const CLIENT_SECRET = "top-secret-value";
const REDIRECT = "https://astabot.example.com/api/auth/google/callback";
const ALLOWED = "khalid@example.com";

function baseEnv(over = {}) {
    return {
        GOOGLE_CLIENT_ID: CLIENT_ID,
        GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
        GOOGLE_REDIRECT_URI: REDIRECT,
        GOOGLE_ALLOWED_EMAILS: ` ${ALLOWED.toUpperCase()} , other@example.com `,
        ...over,
    };
}

const off = loadGoogleOAuthConfig({});
check("no environment means the feature is off", off.enabled === false && off.allowedEmails.length === 0);

const partials = [
    loadGoogleOAuthConfig(baseEnv({ GOOGLE_CLIENT_ID: "" })),
    loadGoogleOAuthConfig(baseEnv({ GOOGLE_CLIENT_SECRET: "" })),
    loadGoogleOAuthConfig(baseEnv({ GOOGLE_REDIRECT_URI: "" })),
    loadGoogleOAuthConfig(baseEnv({ GOOGLE_REDIRECT_URI: "http://example.com/cb" })),
    loadGoogleOAuthConfig(baseEnv({ GOOGLE_ALLOWED_EMAILS: "not-an-email" })),
];
check("a missing or unusable value keeps the feature off", partials.every((c) => c.enabled === false));

const local = loadGoogleOAuthConfig(baseEnv({ GOOGLE_REDIRECT_URI: "http://127.0.0.1:2013/api/auth/google/callback" }));
check("a loopback redirect is allowed for local development", local.enabled === true);

const cfg = loadGoogleOAuthConfig(baseEnv());
check("a full configuration enables the feature", cfg.enabled === true);
check("allowlisted emails are trimmed, lowercased and deduplicated", JSON.stringify(cfg.allowedEmails) === JSON.stringify([ALLOWED, "other@example.com"]), JSON.stringify(cfg.allowedEmails));
check("the owner username defaults to the primary owner", cfg.ownerUsername === null);
check("an explicit owner username is kept", loadGoogleOAuthConfig(baseEnv({ GOOGLE_OWNER_USERNAME: " khalid " })).ownerUsername === "khalid");

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-kid", alg: "RS256", use: "sig" };
const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

function sign(claims, { kid = "test-kid", key = privateKey } = {}) {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signature = crypto.sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key).toString("base64url");
    return `${header}.${payload}.${signature}`;
}

const nowMs = 1_800_000_000_000;
const baseClaims = {
    iss: "https://accounts.google.com",
    aud: CLIENT_ID,
    sub: "1088",
    email: ALLOWED,
    email_verified: true,
    iat: Math.floor(nowMs / 1000) - 30,
    exp: Math.floor(nowMs / 1000) + 3600,
};

let jwksHits = 0;
const fetchImpl = async (url) => {
    if (String(url).includes("/certs")) {
        jwksHits++;
        return { ok: true, json: async () => ({ keys: [jwk] }) };
    }
    return { ok: false, json: async () => ({}) };
};
const oauth = createGoogleOAuth(cfg, { fetchImpl, now: () => nowMs });

const good = await oauth.verifyIdToken(sign(baseClaims));
check("a correctly signed token is accepted", good.email === ALLOWED && good.subject === "1088", JSON.stringify(good));

const tampered = (() => {
    const parts = sign(baseClaims).split(".");
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    claims.email = "attacker@example.com";
    parts[1] = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return parts.join(".");
})();
const rejects = [
    ["a tampered payload", tampered],
    ["a foreign signing key", sign(baseClaims, { key: other.privateKey })],
    ["an unknown key id", sign(baseClaims, { kid: "nope" })],
    ["a wrong audience", sign({ ...baseClaims, aud: "someone-else" })],
    ["a wrong issuer", sign({ ...baseClaims, iss: "https://evil.example.com" })],
    ["an expired token", sign({ ...baseClaims, exp: Math.floor(nowMs / 1000) - 120 })],
    ["an unverified email", sign({ ...baseClaims, email_verified: false })],
    ["a missing email", sign({ ...baseClaims, email: "" })],
    ["a malformed token", "not.a.jwt"],
    ["an empty token", ""],
];
for (const [label, token] of rejects) {
    let code = null;
    try {
        await oauth.verifyIdToken(token);
    } catch (e) {
        code = e instanceof GoogleAuthError ? e.code : "unexpected";
    }
    check(`${label} is refused`, code !== null, String(code));
}

const cacheHits = jwksHits;
await oauth.verifyIdToken(sign(baseClaims));
check("the key set is cached between logins", jwksHits === cacheHits);

check("an allowlisted email passes the allowlist", oauth.isAllowedEmail(" KHALID@Example.com ") === true);
check("an email outside the allowlist is refused", oauth.isAllowedEmail("stranger@example.com") === false);

const state = oauth.issueState();
check("a state value is random and long", typeof state === "string" && state.length >= 40);
check("the state matches its own cookie value", oauth.stateMatches(state, state) === true);
check("a different state does not match", oauth.stateMatches(state, "other") === false);
check("an empty cookie does not match", oauth.stateMatches("", state) === false);
check("a state is accepted once", oauth.consumeState(state) === true);
check("the same state is refused the second time", oauth.consumeState(state) === false);
check("an invented state is refused", oauth.consumeState("invented-state") === false);

const expiredState = oauth.issueState();
const later = createGoogleOAuth(cfg, { fetchImpl, now: () => nowMs + 11 * 60 * 1000 });
check("an expired state is refused", later.consumeState(expiredState) === false);

const authUrl = new URL(oauth.buildAuthUrl("state-value"));
check("the authorization URL points at Google", authUrl.origin === "https://accounts.google.com" && authUrl.pathname === "/o/oauth2/v2/auth");
check("the authorization URL carries the exact redirect and client id", authUrl.searchParams.get("redirect_uri") === REDIRECT && authUrl.searchParams.get("client_id") === CLIENT_ID);
check("the authorization URL asks for a code with openid scope", authUrl.searchParams.get("response_type") === "code" && authUrl.searchParams.get("scope") === "openid email profile");
check("the authorization URL carries the state", authUrl.searchParams.get("state") === "state-value");

const secureCookie = oauth.buildStateCookie("abc", { secure: true });
const plainCookie = oauth.buildStateCookie("abc", { secure: false });
check("the state cookie is HttpOnly, Lax and scoped to the callback path", /HttpOnly/.test(secureCookie) && /SameSite=Lax/.test(secureCookie) && /Path=\/auth\/google/.test(secureCookie));
check("the state cookie is Secure only on https", /Secure/.test(secureCookie) && !/Secure/.test(plainCookie));
check("clearing the state cookie expires it", /Max-Age=0/.test(oauth.buildClearStateCookie({ secure: false })));

const fakeStore = (users) => ({ listUsers: () => users });
const owner = { username: "khalid", role: "owner", isPrimaryOwner: true, disabled: false };
check("the primary owner account is the default target", oauth.ownerAccount(fakeStore([{ username: "adm", role: "admin", isPrimaryOwner: false, disabled: false }, owner]))?.username === "khalid");
check("a disabled owner is refused", oauth.ownerAccount(fakeStore([{ ...owner, disabled: true }])) === null);
check("a non-owner account is never the target", oauth.ownerAccount(fakeStore([{ username: "viewer1", role: "viewer", isPrimaryOwner: true, disabled: false }])) === null);
check("an empty user list is refused", oauth.ownerAccount(fakeStore([])) === null);
const named = createGoogleOAuth(loadGoogleOAuthConfig(baseEnv({ GOOGLE_OWNER_USERNAME: "second" })), { fetchImpl, now: () => nowMs });
check("a named owner username is honoured", named.ownerAccount(fakeStore([owner, { username: "second", role: "owner", isPrimaryOwner: false, disabled: false }]))?.username === "second");

const tokenFetch = async (url, init) => {
    if (String(url).includes("/certs")) return { ok: true, json: async () => ({ keys: [jwk] }) };
    const body = new URLSearchParams(String(init?.body || ""));
    if (body.get("code") !== "good-code") return { ok: false, json: async () => ({ error: "invalid_grant" }) };
    if (body.get("client_secret") !== CLIENT_SECRET || body.get("redirect_uri") !== REDIRECT) return { ok: false, json: async () => ({ error: "invalid_client" }) };
    return { ok: true, json: async () => ({ id_token: sign(baseClaims), access_token: "ignored" }) };
};
const flow = createGoogleOAuth(cfg, { fetchImpl: tokenFetch, now: () => nowMs });
const store = fakeStore([owner]);
const signedIn = await flow.signIn({ code: "good-code", authStore: store });
check("a good code signs in the owner account", signedIn.user.username === "khalid" && signedIn.email === ALLOWED);

let exchangeCode = null;
try {
    await flow.signIn({ code: "bad-code", authStore: store });
} catch (e) {
    exchangeCode = e instanceof GoogleAuthError ? e.code : "unexpected";
}
check("a rejected code fails cleanly", exchangeCode === "exchange", String(exchangeCode));

const strangerFlow = createGoogleOAuth(cfg, {
    fetchImpl: async (url, init) => {
        if (String(url).includes("/certs")) return { ok: true, json: async () => ({ keys: [jwk] }) };
        void init;
        return { ok: true, json: async () => ({ id_token: sign({ ...baseClaims, email: "stranger@example.com" }) }) };
    },
    now: () => nowMs,
});
let strangerCode = null;
try {
    await strangerFlow.signIn({ code: "any", authStore: store });
} catch (e) {
    strangerCode = e instanceof GoogleAuthError ? e.code : "unexpected";
}
check("an email outside the allowlist is refused before any session", strangerCode === "not_allowed", String(strangerCode));

const noAccountFlow = createGoogleOAuth(cfg, {
    fetchImpl: async (url) => {
        if (String(url).includes("/certs")) return { ok: true, json: async () => ({ keys: [jwk] }) };
        return { ok: true, json: async () => ({ id_token: sign(baseClaims) }) };
    },
    now: () => nowMs,
});
let noAccountCode = null;
try {
    await noAccountFlow.signIn({ code: "any", authStore: fakeStore([]) });
} catch (e) {
    noAccountCode = e instanceof GoogleAuthError ? e.code : "unexpected";
}
check("an allowed email with no owner account is refused", noAccountCode === "no_account", String(noAccountCode));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
