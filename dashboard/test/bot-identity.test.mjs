import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createIdentityStore, validateIdentityPatch, IdentityError, decodeAvatarPayload } from "../lib/bot-identity.js";
import { createMyRoutes } from "../lib/my-routes.js";

let passed = 0;
let failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);

function crc32(buf) {
    let c, crc = 0xffffffff;
    for (let n = 0; n < buf.length; n++) {
        c = (crc ^ buf[n]) & 0xff;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crc = (crc >>> 8) ^ c;
    }
    return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
}
function png(w, h) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const raw = Buffer.alloc((w * 3 + 1) * h);
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "asta-identity-"));

test("a fresh account has the default identity and nothing is written", () => {
    const dir = tmp();
    const store = createIdentityStore(dir);
    const v = store.get("acct_one");
    assert.strictEqual(v.name, null);
    assert.strictEqual(v.customized, false);
    assert.strictEqual(v.hasAvatar, false);
    assert.ok(!fs.existsSync(path.join(dir, "bot-identities.json")));
});

test("name and look are saved, normalised and survive a reload from disk", () => {
    const dir = tmp();
    const store = createIdentityStore(dir);
    store.update("acct_one", { name: "  Nova   Bot ", color: "royal", accent: "ice", shape: "circle", frame: "ring", icon: "rocket" });
    const again = createIdentityStore(dir).get("acct_one");
    assert.strictEqual(again.name, "Nova Bot");
    assert.strictEqual(again.color, "royal");
    assert.strictEqual(again.colorHex, "#2563EB");
    assert.strictEqual(again.shape, "circle");
    assert.strictEqual(again.icon, "rocket");
    assert.strictEqual(again.customized, true);
});

test("invalid values are rejected with per-field errors and nothing is stored", () => {
    const store = createIdentityStore(tmp());
    for (const patch of [{ name: "a" }, { name: "x".repeat(33) }, { name: "bad\u200Bname" }, { name: "evil\u202Ename" }, { color: "#ff0000" }, { color: "__proto__" }, { icon: "nope" }, { shape: "star" }, { frame: "x" }, { emoji: "ab" }, { emoji: "😀😀" }, { phone: "123" }, { source: "image" }, { source: "emoji" }]) {
        assert.throws(() => store.update("acct_one", patch), (e) => e instanceof IdentityError && e.code === "invalid");
    }
    assert.strictEqual(store.get("acct_one").customized, false);
});

test("emoji source needs an emoji, a valid emoji is accepted", () => {
    const store = createIdentityStore(tmp());
    const v = store.update("acct_one", { emoji: "🤖", source: "emoji" });
    assert.strictEqual(v.emoji, "🤖");
    assert.strictEqual(v.source, "emoji");
    assert.strictEqual(store.update("acct_one", { emoji: "👨‍💻" }).emoji, "👨‍💻");
});

test("an empty name returns to the default name", () => {
    const store = createIdentityStore(tmp());
    store.update("acct_one", { name: "Nova" });
    assert.strictEqual(store.update("acct_one", { name: "" }).name, null);
});

test("unknown or sensitive fields can never be written", () => {
    const r = validateIdentityPatch({ name: "Nova", accountId: "other", ownerUserId: "usr_x", phoneNumber: "1", settings: {} });
    assert.strictEqual(r.ok, false);
    assert.deepStrictEqual(Object.keys(r.errors).sort(), ["accountId", "ownerUserId", "phoneNumber", "settings"]);
});

test("avatar: PNG is stored, versioned, served back byte for byte and selected as the source", () => {
    const dir = tmp();
    const store = createIdentityStore(dir);
    const img = png(64, 64);
    const v = store.setAvatar("acct_one", img);
    assert.strictEqual(v.hasAvatar, true);
    assert.strictEqual(v.source, "image");
    assert.ok(v.avatarVersion);
    const got = store.readAvatar("acct_one");
    assert.strictEqual(got.mime, "image/png");
    assert.ok(got.buffer.equals(img));
});

test("avatar: wrong type, fake extension, SVG, oversize, tiny, huge and corrupt images are refused", () => {
    const store = createIdentityStore(tmp());
    const bad = [
        ["text", Buffer.from("hello world, definitely not an image")],
        ["svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
        ["html", Buffer.from("<html><script>alert(1)</script></html>")],
        ["tiny", png(8, 8)],
        ["huge", png(5000, 10)],
        ["oversize", Buffer.concat([png(64, 64), Buffer.alloc(600 * 1024)])],
        ["corrupt", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])],
        ["empty", Buffer.alloc(0)],
    ];
    for (const [label, buf] of bad) {
        assert.throws(() => store.setAvatar("acct_one", buf), (e) => e instanceof IdentityError, label);
    }
    assert.strictEqual(store.readAvatar("acct_one"), null);
});

test("avatar payload decoding accepts data URLs and rejects garbage", () => {
    const img = png(40, 40);
    assert.ok(decodeAvatarPayload("data:image/png;base64," + img.toString("base64")).equals(img));
    assert.ok(decodeAvatarPayload(img.toString("base64")).equals(img));
    assert.throws(() => decodeAvatarPayload("%%%not base64%%%"), IdentityError);
    assert.throws(() => decodeAvatarPayload(""), IdentityError);
    assert.throws(() => decodeAvatarPayload(null), IdentityError);
});

test("removing the avatar falls back to emoji or icon and deletes the file", () => {
    const dir = tmp();
    const store = createIdentityStore(dir);
    store.update("acct_one", { emoji: "🔥" });
    store.setAvatar("acct_one", png(64, 64));
    const v = store.removeAvatar("acct_one");
    assert.strictEqual(v.hasAvatar, false);
    assert.strictEqual(v.source, "emoji");
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, "identity-avatars")), []);
});

test("reset restores the defaults and deletes the image; remove drops everything for a deleted bot", () => {
    const dir = tmp();
    const store = createIdentityStore(dir);
    store.update("acct_one", { name: "Nova" });
    store.setAvatar("acct_one", png(64, 64));
    const v = store.reset("acct_one");
    assert.strictEqual(v.customized, false);
    assert.strictEqual(store.readAvatar("acct_one"), null);
    store.update("acct_two", { name: "Other" });
    store.setAvatar("acct_two", png(64, 64));
    assert.strictEqual(store.remove("acct_two"), true);
    assert.strictEqual(store.get("acct_two").customized, false);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, "identity-avatars")), []);
});

test("account ids that could escape the data folder are refused", () => {
    const store = createIdentityStore(tmp());
    for (const id of ["../etc", "a/b", "a\\b", "..", "ab", "x".repeat(65), "", null, undefined]) {
        assert.throws(() => store.setAvatar(id, png(64, 64)), IdentityError);
        assert.throws(() => store.update(id, { name: "Nova" }), IdentityError);
    }
    assert.strictEqual(store.peek("../etc").customized, false);
});

test("identities of different accounts never mix", () => {
    const store = createIdentityStore(tmp());
    store.update("acct_one", { name: "Alpha" });
    store.update("acct_two", { name: "Beta" });
    assert.strictEqual(store.get("acct_one").name, "Alpha");
    assert.strictEqual(store.get("acct_two").name, "Beta");
});

test("a damaged identities file never crashes the dashboard", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "bot-identities.json"), "{ not json");
    const store = createIdentityStore(dir);
    assert.strictEqual(store.get("acct_one").customized, false);
    assert.strictEqual(store.update("acct_one", { name: "Nova" }).name, "Nova");
});

function harness() {
    const dir = tmp();
    const identityStore = createIdentityStore(dir);
    const accounts = {
        acct_alice: { accountId: "acct_alice", ownerUserId: "u_alice", worker: null },
        acct_bob: { accountId: "acct_bob", ownerUserId: "u_bob", worker: null },
    };
    const users = {
        alice: { userId: "u_alice", username: "alice", accountId: "acct_alice", provisioning: "complete" },
        bob: { userId: "u_bob", username: "bob", accountId: "acct_bob", provisioning: "complete" },
        mallory: { userId: "u_mal", username: "mallory", accountId: "acct_bob", provisioning: "complete" },
    };
    const audits = [];
    const limiter = { check: () => ({ allowed: true }) };
    const handle = createMyRoutes({
        sendJson: (res, status, body) => { res.status = status; res.body = body; },
        sendError: (res, status, message) => { res.status = status; res.body = { ok: false, error: message }; },
        readJsonBody: async (req) => req.body,
        requireCsrf: (req, res) => { if (req.headers["x-csrf-token"] === "t") return true; res.status = 403; res.body = { ok: false, error: "csrf" }; return false; },
        getSupervisor: () => ({
            getAccount: async (id) => accounts[id] || null,
            getSettings: async () => ({ prefix: ".", bot: "on", mode: "public" }),
        }),
        mapAccountError: (e, msg, status) => ({ status, message: msg }),
        auditLog: { recordAudit: (a) => audits.push(a) },
        notifications: { notifyAdminAction() {} },
        authStore: {},
        sessionStore: {},
        provisioner: { ensureProvisioned: async (u) => ({ user: u }) },
        actionLimiter: limiter, pairLimiter: limiter, settingsLimiter: limiter, deleteLimiter: limiter,
        readLogPage: () => ({}), redactLogEntries: (x) => x, LOG_CATEGORIES: [], logsPageSize: 50,
        buildClearCookie: () => "", isHttps: () => false, getDevelopers: () => [],
        identityStore,
    });
    const call = async (username, method, pathname, body, csrf = "t") => {
        const res = { writeHead(s, h) { this.status = s; this.headers = h; }, end(b) { this.raw = b; } };
        const req = { method, body, headers: { "x-csrf-token": csrf } };
        await handle(req, res, pathname, { session: { username, csrfToken: "t" }, user: users[username] });
        return res;
    };
    return { identityStore, call, audits };
}

test("route: a user edits only the bot of their own account; the account id is never taken from the request", async () => {
    const h = harness();
    const r = await h.call("alice", "PUT", "/api/my/identity", { name: "Alice Bot", accountId: "acct_bob" });
    assert.strictEqual(r.status, 400);
    assert.ok(r.body.fields.accountId);
    assert.strictEqual(h.identityStore.get("acct_bob").customized, false);
    const ok = await h.call("alice", "PUT", "/api/my/identity", { name: "Alice Bot" });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(h.identityStore.get("acct_alice").name, "Alice Bot");
    assert.strictEqual(h.identityStore.get("acct_bob").customized, false);
});

test("route: ownership is checked in the backend - a user pointing at someone else's bot is forbidden", async () => {
    const h = harness();
    const r = await h.call("mallory", "PUT", "/api/my/identity", { name: "Hijacked" });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(h.identityStore.get("acct_bob").customized, false);
    assert.ok(h.audits.some((a) => a.action === "security_violation"));
    const up = await h.call("mallory", "POST", "/api/my/identity/avatar", { data: png(64, 64).toString("base64") });
    assert.strictEqual(up.status, 403);
    assert.strictEqual(h.identityStore.readAvatar("acct_bob"), null);
    const rs = await h.call("mallory", "POST", "/api/my/identity/reset");
    assert.strictEqual(rs.status, 403);
});

test("route: every change needs the CSRF token", async () => {
    const h = harness();
    for (const [m, p, b] of [["PUT", "/api/my/identity", { name: "Nova" }], ["POST", "/api/my/identity/avatar", { data: "x" }], ["DELETE", "/api/my/identity/avatar"], ["POST", "/api/my/identity/reset"]]) {
        const r = await h.call("alice", m, p, b, "wrong");
        assert.strictEqual(r.status, 403, `${m} ${p}`);
    }
    assert.strictEqual(h.identityStore.get("acct_alice").customized, false);
});

test("route: upload, fetch, remove and reset work end to end and the overview carries the identity", async () => {
    const h = harness();
    const img = png(64, 64);
    const up = await h.call("alice", "POST", "/api/my/identity/avatar", { data: "data:image/png;base64," + img.toString("base64") });
    assert.strictEqual(up.status, 200);
    assert.ok(up.body.identity.avatarUrl.startsWith("/api/my/identity/avatar?v="));
    const get = await h.call("alice", "GET", "/api/my/identity/avatar");
    assert.strictEqual(get.status, 200);
    assert.strictEqual(get.headers["Content-Type"], "image/png");
    assert.strictEqual(get.headers["X-Content-Type-Options"], "nosniff");
    assert.ok(get.raw.equals(img));
    const bobGet = await h.call("bob", "GET", "/api/my/identity/avatar");
    assert.strictEqual(bobGet.status, 404);
    const ov = await h.call("alice", "GET", "/api/my/overview");
    assert.strictEqual(ov.body.identity.hasAvatar, true);
    const del = await h.call("alice", "DELETE", "/api/my/identity/avatar");
    assert.strictEqual(del.body.identity.hasAvatar, false);
    await h.call("alice", "PUT", "/api/my/identity", { name: "Alice Bot" });
    const rs = await h.call("alice", "POST", "/api/my/identity/reset");
    assert.strictEqual(rs.body.identity.name, null);
});

test("route: a bad image is answered with a clear 400 and the bot keeps its previous identity", async () => {
    const h = harness();
    await h.call("alice", "PUT", "/api/my/identity", { name: "Alice Bot" });
    const r = await h.call("alice", "POST", "/api/my/identity/avatar", { data: Buffer.from("<svg onload=alert(1)>").toString("base64") });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(h.identityStore.get("acct_alice").name, "Alice Bot");
    assert.strictEqual(h.identityStore.get("acct_alice").hasAvatar, false);
});

test("route: changing the identity touches no account, settings or connection data", async () => {
    const h = harness();
    const before = JSON.stringify(await h.call("alice", "GET", "/api/my/settings"));
    await h.call("alice", "PUT", "/api/my/identity", { name: "Alice Bot", color: "sky" });
    assert.strictEqual(JSON.stringify(await h.call("alice", "GET", "/api/my/settings")), before);
});

for (const [name, fn] of queue) {
    try { await fn(); console.log(`PASS - ${name}`); passed++; } catch (e) { console.log(`FAIL - ${name} :: ${e.message}`); failed++; }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
