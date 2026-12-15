import fs from "fs";
import path from "path";
import crypto from "crypto";

export const ACCOUNT_ID_RE = /^[a-zA-Z0-9_-]{3,64}$/;
export const NAME_MIN = 2;
export const NAME_MAX = 32;
export const AVATAR_MAX_BYTES = 512 * 1024;
export const AVATAR_MIN_SIDE = 32;
export const AVATAR_MAX_SIDE = 4096;

export const COLORS = Object.freeze({
    azure: "#3B82F6",
    royal: "#2563EB",
    cobalt: "#1D4ED8",
    sky: "#38BDF8",
    ice: "#7DD3FC",
    cyan: "#22D3EE",
    periwinkle: "#6C8CFF",
    indigo: "#4F6BFF",
    violet: "#8B5CF6",
    purple: "#7C3AED",
    lavender: "#A78BFA",
    orchid: "#C084FC",
    plum: "#9333EA",
    magenta: "#D946EF",
});
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function normalizeColor(value) {
    if (typeof value !== "string") return null;
    const v = value.trim();
    if (Object.prototype.hasOwnProperty.call(COLORS, v)) return v;
    return HEX_COLOR.test(v) ? v.toUpperCase() : null;
}

export function colorToHex(value) {
    const c = normalizeColor(value);
    if (!c) return null;
    return c.startsWith("#") ? c : COLORS[c];
}

export const ICON_IDS = Object.freeze(["bot", "spark", "bolt", "shield", "rocket", "crown", "star", "flame", "diamond", "globe", "heart", "gamepad", "music", "camera", "chat", "ghost"]);
export const SHAPES = Object.freeze(["circle", "rounded", "squircle", "hexagon"]);
export const FRAMES = Object.freeze(["none", "ring", "glow", "gradient"]);
export const SOURCES = Object.freeze(["icon", "emoji", "image"]);

export const DEFAULT_IDENTITY = Object.freeze({
    name: null,
    source: "icon",
    icon: "bot",
    emoji: "",
    color: "azure",
    accent: "cyan",
    shape: "rounded",
    frame: "glow",
});

const MIME_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const EXT_MIME = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

export class IdentityError extends Error {
    constructor(code, message, fields) {
        super(message);
        this.name = "IdentityError";
        this.code = code;
        this.fields = fields || null;
    }
}

const graphemes = (s) => {
    if (typeof Intl !== "undefined" && Intl.Segmenter) return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)].map((x) => x.segment);
    return Array.from(s);
};

export function normalizeName(value) {
    if (value === null || value === undefined) return { ok: true, value: null };
    if (typeof value !== "string") return { ok: false, error: "Bot name must be text" };
    const cleaned = value.normalize("NFC").replace(/\s+/g, " ").trim();
    if (cleaned === "") return { ok: true, value: null };
    if (/[\p{C}\p{Zl}\p{Zp}]/u.test(cleaned)) return { ok: false, error: "Bot name contains characters that are not allowed" };
    const length = Array.from(cleaned).length;
    if (length < NAME_MIN || length > NAME_MAX) return { ok: false, error: `Bot name must be between ${NAME_MIN} and ${NAME_MAX} characters` };
    return { ok: true, value: cleaned };
}

export function normalizeEmoji(value) {
    if (value === null || value === undefined || value === "") return { ok: true, value: "" };
    if (typeof value !== "string" || value.length > 24) return { ok: false, error: "Choose a single emoji" };
    const parts = graphemes(value.normalize("NFC"));
    if (parts.length !== 1) return { ok: false, error: "Choose a single emoji" };
    if (!/\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u0030-\u0039#*]\uFE0F?\u20E3/u.test(parts[0])) return { ok: false, error: "Choose a single emoji" };
    return { ok: true, value: parts[0] };
}

export function validateIdentityPatch(patch) {
    const errors = {};
    const clean = {};
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return { ok: false, errors: { _: "Identity must be an object" } };
    }
    const allowed = ["name", "source", "icon", "emoji", "color", "accent", "shape", "frame"];
    for (const key of Object.keys(patch)) {
        if (!allowed.includes(key)) { errors[key] = "Unknown or read-only field"; continue; }
        const value = patch[key];
        if (key === "name") {
            const r = normalizeName(value);
            if (r.ok) clean.name = r.value; else errors.name = r.error;
        } else if (key === "emoji") {
            const r = normalizeEmoji(value);
            if (r.ok) clean.emoji = r.value; else errors.emoji = r.error;
        } else if (key === "icon") {
            if (ICON_IDS.includes(value)) clean.icon = value; else errors.icon = "Unknown icon";
        } else if (key === "color" || key === "accent") {
            const picked = normalizeColor(value);
            if (picked) clean[key] = picked; else errors[key] = "Invalid color";
        } else if (key === "shape") {
            if (SHAPES.includes(value)) clean.shape = value; else errors.shape = "Unknown shape";
        } else if (key === "frame") {
            if (FRAMES.includes(value)) clean.frame = value; else errors.frame = "Unknown frame";
        } else if (key === "source") {
            if (SOURCES.includes(value)) clean.source = value; else errors.source = "Unknown source";
        }
    }
    if (Object.keys(errors).length) return { ok: false, errors };
    if (!Object.keys(clean).length) return { ok: false, errors: { _: "Nothing to update" } };
    return { ok: true, patch: clean };
}

function detectMime(buf) {
    if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
    if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
    return null;
}

function pngSize(buf) {
    if (buf.length < 24 || buf.toString("ascii", 12, 16) !== "IHDR") return null;
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

function jpegSize(buf) {
    let i = 2;
    while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i += 1; continue; }
        const marker = buf[i + 1];
        if (marker === 0xff) { i += 1; continue; }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) return null;
        if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        }
        i += 2 + len;
    }
    return null;
}

function webpSize(buf) {
    if (buf.length < 30) return null;
    const kind = buf.toString("ascii", 12, 16);
    if (kind === "VP8X") return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
    if (kind === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    if (kind === "VP8L") {
        const b = buf.readUInt32LE(21);
        return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 };
    }
    return null;
}

export function inspectAvatar(buf) {
    if (!Buffer.isBuffer(buf) || buf.length === 0) throw new IdentityError("avatar_empty", "The image is empty");
    if (buf.length > AVATAR_MAX_BYTES) throw new IdentityError("avatar_too_large", `The image is larger than ${Math.round(AVATAR_MAX_BYTES / 1024)} KB`);
    const mime = detectMime(buf);
    if (!mime) throw new IdentityError("avatar_type", "Only PNG, JPEG or WebP images are allowed");
    const size = mime === "image/png" ? pngSize(buf) : mime === "image/jpeg" ? jpegSize(buf) : webpSize(buf);
    if (!size || !size.w || !size.h) throw new IdentityError("avatar_corrupt", "The image could not be read");
    if (size.w < AVATAR_MIN_SIDE || size.h < AVATAR_MIN_SIDE) throw new IdentityError("avatar_small", `The image must be at least ${AVATAR_MIN_SIDE}x${AVATAR_MIN_SIDE} pixels`);
    if (size.w > AVATAR_MAX_SIDE || size.h > AVATAR_MAX_SIDE) throw new IdentityError("avatar_big", `The image must not exceed ${AVATAR_MAX_SIDE}x${AVATAR_MAX_SIDE} pixels`);
    return { mime, ext: MIME_EXT[mime], width: size.w, height: size.h };
}

export function decodeAvatarPayload(data) {
    if (typeof data !== "string" || data.length === 0) throw new IdentityError("avatar_empty", "No image was sent");
    let b64 = data;
    const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,/i.exec(data);
    if (m) b64 = data.slice(m[0].length);
    b64 = b64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 === 1) throw new IdentityError("avatar_corrupt", "The image could not be read");
    return Buffer.from(b64, "base64");
}

function normalizeRecord(raw) {
    const r = raw && typeof raw === "object" ? raw : {};
    const name = normalizeName(r.name);
    const emoji = normalizeEmoji(r.emoji);
    const pick = (value, list, fallback) => (list.includes(value) ? value : fallback);
    const color = normalizeColor(r.color) || DEFAULT_IDENTITY.color;
    const accent = normalizeColor(r.accent) || DEFAULT_IDENTITY.accent;
    const avatar = r.avatar && typeof r.avatar === "object" && EXT_MIME[r.avatar.ext] && typeof r.avatar.version === "string"
        ? { ext: r.avatar.ext, version: r.avatar.version, size: Number(r.avatar.size) || 0 }
        : null;
    let source = pick(r.source, SOURCES, DEFAULT_IDENTITY.source);
    const cleanEmoji = emoji.ok ? emoji.value : "";
    if (source === "image" && !avatar) source = cleanEmoji ? "emoji" : "icon";
    if (source === "emoji" && !cleanEmoji) source = avatar ? "image" : "icon";
    return {
        name: name.ok ? name.value : null,
        source,
        icon: pick(r.icon, ICON_IDS, DEFAULT_IDENTITY.icon),
        emoji: cleanEmoji,
        color,
        accent,
        shape: pick(r.shape, SHAPES, DEFAULT_IDENTITY.shape),
        frame: pick(r.frame, FRAMES, DEFAULT_IDENTITY.frame),
        avatar,
        updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : null,
    };
}

export function toPublicIdentity(record) {
    const n = normalizeRecord(record);
    return {
        name: n.name,
        source: n.source,
        icon: n.icon,
        emoji: n.emoji,
        color: n.color,
        colorHex: colorToHex(n.color),
        accent: n.accent,
        accentHex: colorToHex(n.accent),
        shape: n.shape,
        frame: n.frame,
        hasAvatar: Boolean(n.avatar),
        avatarVersion: n.avatar ? n.avatar.version : null,
        updatedAt: n.updatedAt,
        customized: Boolean(record),
    };
}

export function identityOptions() {
    return {
        colors: Object.entries(COLORS).map(([id, hex]) => ({ id, hex })),
        icons: [...ICON_IDS],
        shapes: [...SHAPES],
        frames: [...FRAMES],
        sources: [...SOURCES],
        nameMin: NAME_MIN,
        nameMax: NAME_MAX,
        avatarMaxBytes: AVATAR_MAX_BYTES,
        avatarTypes: Object.keys(MIME_EXT),
    };
}

export function createIdentityStore(dataDir) {
    const file = path.join(dataDir, "bot-identities.json");
    const avatarDir = path.join(dataDir, "identity-avatars");
    let cache = null;

    function assertId(accountId) {
        if (typeof accountId !== "string" || !ACCOUNT_ID_RE.test(accountId)) throw new IdentityError("bad_account", "Invalid account");
    }

    function load() {
        if (cache) return cache;
        let parsed = {};
        try {
            parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch (e) {
            parsed = {};
        }
        const identities = parsed && typeof parsed.identities === "object" && parsed.identities && !Array.isArray(parsed.identities) ? parsed.identities : {};
        cache = { version: 1, identities };
        return cache;
    }

    function persist() {
        fs.mkdirSync(dataDir, { recursive: true });
        const tmp = `${file}.tmp.${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
        fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, file);
    }

    function avatarPath(accountId, ext) {
        return path.join(avatarDir, `${accountId}.${ext}`);
    }

    function clearAvatarFiles(accountId) {
        for (const ext of Object.keys(EXT_MIME)) {
            try { fs.unlinkSync(avatarPath(accountId, ext)); } catch (e) {}
        }
    }

    function raw(accountId) {
        assertId(accountId);
        return load().identities[accountId] || null;
    }

    function mutate(accountId, fn) {
        assertId(accountId);
        const data = load();
        const current = normalizeRecord(data.identities[accountId]);
        const next = fn({ ...current });
        next.updatedAt = new Date().toISOString();
        data.identities[accountId] = normalizeRecord(next);
        persist();
        return toPublicIdentity(data.identities[accountId]);
    }

    return {
        get(accountId) {
            return toPublicIdentity(raw(accountId));
        },

        peek(accountId) {
            if (typeof accountId !== "string" || !ACCOUNT_ID_RE.test(accountId)) return toPublicIdentity(null);
            return toPublicIdentity(load().identities[accountId] || null);
        },

        update(accountId, patch) {
            const v = validateIdentityPatch(patch);
            if (!v.ok) throw new IdentityError("invalid", "Invalid identity", v.errors);
            const current = normalizeRecord(raw(accountId));
            if (v.patch.source === "image" && !current.avatar) {
                throw new IdentityError("invalid", "Invalid identity", { source: "Upload an image first" });
            }
            if (v.patch.source === "emoji" && !(v.patch.emoji ?? current.emoji)) {
                throw new IdentityError("invalid", "Invalid identity", { emoji: "Choose an emoji first" });
            }
            return mutate(accountId, (rec) => ({ ...rec, ...v.patch }));
        },

        setAvatar(accountId, buffer) {
            assertId(accountId);
            const info = inspectAvatar(buffer);
            const version = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 16);
            fs.mkdirSync(avatarDir, { recursive: true });
            const target = avatarPath(accountId, info.ext);
            const tmp = `${target}.tmp.${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
            fs.writeFileSync(tmp, buffer, { mode: 0o600 });
            clearAvatarFiles(accountId);
            fs.renameSync(tmp, target);
            return mutate(accountId, (rec) => ({ ...rec, source: "image", avatar: { ext: info.ext, version, size: buffer.length } }));
        },

        removeAvatar(accountId) {
            assertId(accountId);
            clearAvatarFiles(accountId);
            return mutate(accountId, (rec) => ({ ...rec, avatar: null, source: rec.source === "image" ? (rec.emoji ? "emoji" : "icon") : rec.source }));
        },

        reset(accountId) {
            assertId(accountId);
            clearAvatarFiles(accountId);
            const data = load();
            delete data.identities[accountId];
            persist();
            return toPublicIdentity(null);
        },

        remove(accountId) {
            if (typeof accountId !== "string" || !ACCOUNT_ID_RE.test(accountId)) return false;
            clearAvatarFiles(accountId);
            const data = load();
            if (!data.identities[accountId]) return false;
            delete data.identities[accountId];
            persist();
            return true;
        },

        readAvatar(accountId) {
            assertId(accountId);
            const rec = normalizeRecord(raw(accountId));
            if (!rec.avatar) return null;
            try {
                const buffer = fs.readFileSync(avatarPath(accountId, rec.avatar.ext));
                return { buffer, mime: EXT_MIME[rec.avatar.ext], version: rec.avatar.version };
            } catch (e) {
                return null;
            }
        },

        reload() {
            cache = null;
        },
    };
}

export default { createIdentityStore, validateIdentityPatch, toPublicIdentity, identityOptions, IdentityError };
