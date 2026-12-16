import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { startDashboard, stopDashboard } from "../server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
const PORT = 8801;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = ["primaryowner", "Owner-Pass-123!"];
const CLIENT_ID = "1234567890-integration.apps.googleusercontent.com";
const CLIENT_SECRET = "integration-secret-value";
const REDIRECT = "https://astabot.indevs.in/auth/google/callback";
const ALLOWED = "khalid@example.com";

const results = [];
const record = (name, pass, notes = "") => {
    results.push({ name, pass });
    console.log(`${pass ? "PASS" : "FAIL"} - ${name}${notes ? " :: " + notes : ""}`);
};

for (const f of ["admin.json", "settings.json", "scheduler.json", "audit.log", "google-signin-history.txt"]) {
    try { fs.rmSync(path.join(DATA_DIR, f), { force: true }); } catch (e) {}
}

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "integration-kid", alg: "RS256", use: "sig" };
const strangerKeys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

function idToken(email, { key = privateKey, kid = "integration-kid" } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
        iss: "https://accounts.google.com",
        aud: CLIENT_ID,
        sub: "1029384756",
        email,
        email_verified: true,
        iat: now - 30,
        exp: now + 3600,
    })).toString("base64url");
    const signature = crypto.sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key).toString("base64url");
    return `${header}.${payload}.${signature}`;
}

const realFetch = globalThis.fetch.bind(globalThis);
let googleCalls = 0;
globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.startsWith(BASE)) return realFetch(target, init);
    googleCalls += 1;
    if (target.includes("/certs")) return { ok: true, json: async () => ({ keys: [jwk] }) };
    if (target.includes("oauth2.googleapis.com/token")) {
        const body = new URLSearchParams(String(init.body || ""));
        if (body.get("client_secret") !== CLIENT_SECRET) return { ok: false, json: async () => ({ error: "invalid_client" }) };
        if (body.get("redirect_uri") !== REDIRECT) return { ok: false, json: async () => ({ error: "redirect_uri_mismatch" }) };
        if (body.get("grant_type") !== "authorization_code") return { ok: false, json: async () => ({ error: "unsupported_grant_type" }) };
        const code = body.get("code") || "";
        if (code === "good-code") return { ok: true, json: async () => ({ id_token: idToken(ALLOWED), access_token: "never-forwarded" }) };
        if (code === "stranger-code") return { ok: true, json: async () => ({ id_token: idToken("stranger@example.com") }) };
        if (code === "forged-code") return { ok: true, json: async () => ({ id_token: idToken(ALLOWED, { key: strangerKeys.privateKey }) }) };
        return { ok: false, json: async () => ({ error: "invalid_grant" }) };
    }
    return { ok: false, json: async () => ({}) };
};

const context = {
    getPlugins: () => ({}),
    reloadAllPlugins: async () => {},
    getBotStatus: () => ({ online: true, uptimeSeconds: 1 }),
    getStats: () => ({ totalCommands: 0, totalErrors: 0, topCommands: [], commandUsage: {}, knownUsers: 0, knownChats: 0 }),
    getHistoryPath: () => path.join(DATA_DIR, "google-signin-history.txt"),
    getHealth: () => ({ online: true }),
    getWatchdogReport: () => ({ ok: true }),
    restartBot: () => {},
    getAdvancedStats: () => ({ today: { commands: 0, errors: 0 }, weekly: { commands: 0, errors: 0 }, usageByHour: new Array(24).fill(0), dailyUsage: [], mostUsedPlugins: [], retentionDays: 30 }),
    getAlertInputs: () => ({ reconnectTimestamps: [], memoryUsageBytes: 1, errorTimestamps: [], pluginErrors: [] }),
    setPluginEnabled: () => ({ ok: true }),
    getPluginStateInfo: () => null,
    getLastPluginReload: () => new Date().toISOString(),
};

function cookiesOf(res) {
    const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
    return list.filter(Boolean);
}
function cookieValue(cookies, name) {
    for (const raw of cookies) {
        const first = raw.split(";")[0];
        const idx = first.indexOf("=");
        if (idx > 0 && first.slice(0, idx).trim() === name) return first.slice(idx + 1).trim();
    }
    return null;
}
const sessionCookieName = "asta_dashboard_sid";
const stateCookieName = "asta_google_state";

async function startFlow() {
    const res = await realFetch(`${BASE}/auth/google/start`, { redirect: "manual" });
    const cookies = cookiesOf(res);
    const location = res.headers.get("location") || "";
    const state = cookieValue(cookies, stateCookieName);
    return { res, cookies, location, state };
}

async function callback({ state, cookie, query = "" }) {
    const url = `${BASE}/auth/google/callback?${query}`;
    const headers = cookie ? { Cookie: `${stateCookieName}=${cookie}` } : {};
    const res = await realFetch(url, { redirect: "manual", headers });
    return { res, cookies: cookiesOf(res), location: res.headers.get("location") || "" };
}

let started = false;

async function run() {
    process.env.DASHBOARD_ENABLED = "true";
    process.env.DASHBOARD_HOST = "127.0.0.1";
    process.env.DASHBOARD_PORT = String(PORT);
    process.env.DASHBOARD_ADMIN_USER = OWNER[0];
    process.env.DASHBOARD_ADMIN_PASSWORD = OWNER[1];
    process.env.DASHBOARD_ADMIN_USER_2 = "";
    process.env.DASHBOARD_MAX_LOGIN_ATTEMPTS = "50";
    process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
    process.env.GOOGLE_CLIENT_SECRET = CLIENT_SECRET;
    process.env.GOOGLE_REDIRECT_URI = REDIRECT;
    process.env.GOOGLE_ALLOWED_EMAILS = ` ${ALLOWED.toUpperCase()} `;
    delete process.env.GOOGLE_OWNER_USERNAME;

    startDashboard(context);
    started = true;
    await new Promise((r) => setTimeout(r, 300));

    const status = await realFetch(`${BASE}/auth/google/status`);
    const statusBody = await status.json().catch(() => ({}));
    record("the login page is told Google sign-in is available", status.status === 200 && statusBody.enabled === true, JSON.stringify(statusBody));

    const flow = await startFlow();
    const authUrl = new URL(flow.location);
    record("the Google button starts a redirect to Google", flow.res.status === 302 && authUrl.origin === "https://accounts.google.com", String(flow.res.status));
    record("the request carries the registered redirect URI exactly", authUrl.searchParams.get("redirect_uri") === REDIRECT, String(authUrl.searchParams.get("redirect_uri")));
    record("the request asks for an authorization code with openid scope", authUrl.searchParams.get("response_type") === "code" && authUrl.searchParams.get("scope") === "openid email profile");
    record("a random state value is generated and sent to Google", Boolean(flow.state) && flow.state.length >= 40 && authUrl.searchParams.get("state") === flow.state);
    const stateCookieHeader = flow.cookies.find((c) => c.startsWith(`${stateCookieName}=`)) || "";
    record("the state is bound to an HttpOnly SameSite=Lax cookie on the callback path", /HttpOnly/i.test(stateCookieHeader) && /SameSite=Lax/i.test(stateCookieHeader) && /Path=\/auth\/google/.test(stateCookieHeader), stateCookieHeader.slice(0, 120));
    record("the client secret never reaches the browser", !flow.location.includes(CLIENT_SECRET) && !flow.cookies.join(" ").includes(CLIENT_SECRET));

    const noCookie = await callback({ state: flow.state, cookie: null, query: `code=good-code&state=${encodeURIComponent(flow.state)}` });
    record("a callback without the state cookie is refused", noCookie.res.status === 302 && noCookie.location === "/login?google=state", noCookie.location);

    const wrongState = await callback({ state: flow.state, cookie: flow.state, query: "code=good-code&state=forged-state" });
    record("a callback whose state does not match is refused", wrongState.res.status === 302 && wrongState.location === "/login?google=state", wrongState.location);
    record("a refused callback never sets a session cookie", !cookieValue(wrongState.cookies, sessionCookieName));

    const second = await startFlow();
    const badCode = await callback({ state: second.state, cookie: second.state, query: `code=unknown-code&state=${encodeURIComponent(second.state)}` });
    record("a rejected authorization code fails closed", badCode.res.status === 302 && badCode.location === "/login?google=failed" && !cookieValue(badCode.cookies, sessionCookieName), badCode.location);

    const spent = await callback({ state: second.state, cookie: second.state, query: `code=good-code&state=${encodeURIComponent(second.state)}` });
    record("a state is spent once it has been used, even when that attempt failed", spent.res.status === 302 && spent.location === "/login?google=state" && !cookieValue(spent.cookies, sessionCookieName), spent.location);

    const third = await startFlow();
    const stranger = await callback({ state: third.state, cookie: third.state, query: `code=stranger-code&state=${encodeURIComponent(third.state)}` });
    record("an email outside the allowlist is refused with a clear message", stranger.res.status === 302 && stranger.location === "/login?google=not_allowed" && !cookieValue(stranger.cookies, sessionCookieName), stranger.location);

    const fourth = await startFlow();
    const forged = await callback({ state: fourth.state, cookie: fourth.state, query: `code=forged-code&state=${encodeURIComponent(fourth.state)}` });
    record("a token signed by another key is refused", forged.res.status === 302 && forged.location === "/login?google=failed" && !cookieValue(forged.cookies, sessionCookieName), forged.location);

    const fifth = await startFlow();
    const denied = await callback({ state: fifth.state, cookie: fifth.state, query: "error=access_denied" });
    record("a cancelled consent screen returns to the login page", denied.res.status === 302 && denied.location === "/login?google=denied" && !cookieValue(denied.cookies, sessionCookieName), denied.location);

    const sixth = await startFlow();
    const ok = await callback({ state: sixth.state, cookie: sixth.state, query: `code=good-code&state=${encodeURIComponent(sixth.state)}` });
    const sid = cookieValue(ok.cookies, sessionCookieName);
    record("an allowlisted email signs in", ok.res.status === 302 && ok.location === "/" && Boolean(sid), `${ok.res.status} ${ok.location}`);
    record("the sign-in response clears the state cookie", ok.cookies.some((c) => c.startsWith(`${stateCookieName}=`) && /Max-Age=0/.test(c)));
    record("the callback response carries no Google token", !ok.cookies.join(" ").includes("never-forwarded") && !ok.location.includes("token"));

    const me = await realFetch(`${BASE}/api/auth/me`, { headers: { Cookie: `${sessionCookieName}=${sid}` } });
    const meBody = await me.json().catch(() => ({}));
    record("the Google session opens the dashboard as the owner", me.status === 200 && meBody.role === "owner" && meBody.username === OWNER[0], JSON.stringify({ status: me.status, role: meBody.role, username: meBody.username }));

    const reusedAfterSuccess = await callback({ state: sixth.state, cookie: sixth.state, query: `code=good-code&state=${encodeURIComponent(sixth.state)}` });
    record("the state cannot be reused after a successful sign-in", reusedAfterSuccess.res.status === 302 && reusedAfterSuccess.location === "/login?google=state", reusedAfterSuccess.location);

    const password = await realFetch(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: OWNER[0], password: OWNER[1] }),
    });
    const passwordBody = await password.json().catch(() => ({}));
    record("the username and password login still works", password.status === 200 && passwordBody.ok === true, String(password.status));

    const audit = fs.existsSync(path.join(DATA_DIR, "audit.log")) ? fs.readFileSync(path.join(DATA_DIR, "audit.log"), "utf8") : "";
    record("the sign-in is written to the audit log without the secret", audit.includes(`google:${ALLOWED}`) && !audit.includes(CLIENT_SECRET));

    await stopDashboard();
    await new Promise((r) => setTimeout(r, 150));

    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_REDIRECT_URI;
    delete process.env.GOOGLE_ALLOWED_EMAILS;
    startDashboard(context);
    await new Promise((r) => setTimeout(r, 300));

    const offStatus = await realFetch(`${BASE}/auth/google/status`);
    const offBody = await offStatus.json().catch(() => ({}));
    record("with the variables unset the button stays hidden", offStatus.status === 200 && offBody.enabled === false, JSON.stringify(offBody));
    const offStart = await realFetch(`${BASE}/auth/google/start`, { redirect: "manual" });
    record("with the variables unset the start route does not exist", offStart.status === 404, String(offStart.status));
    const offCallback = await realFetch(`${BASE}/auth/google/callback?code=x&state=y`, { redirect: "manual" });
    record("with the variables unset the callback route does not exist", offCallback.status === 404, String(offCallback.status));
    const stillPassword = await realFetch(`${BASE}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: OWNER[0], password: OWNER[1] }),
    });
    record("the dashboard behaves exactly as before when Google is off", stillPassword.status === 200, String(stillPassword.status));

    await stopDashboard();
    started = false;

    for (const f of ["google-signin-history.txt"]) {
        try { fs.rmSync(path.join(DATA_DIR, f), { force: true }); } catch (e) {}
    }
    const failed = results.filter((r) => !r.pass);
    console.log(`\n${results.length - failed.length}/${results.length} passed.`);
    if (failed.length) process.exitCode = 1;
}

run().catch(async (e) => {
    console.error("google sign-in test crashed:", e);
    process.exitCode = 1;
    if (started) {
        try { await stopDashboard(); } catch (err) { void err; }
    }
});
