import crypto from "crypto";
import { createNumberGuard } from "../../core/install/numberGuard.js";
import fs from "fs";
import os from "os";
import { fileURLToPath } from "url";
import path from "path";
import { getAccountDataDir, getAccountId } from "../../core/account/paths.js";
import { readJsonSafe, writeJsonAtomic } from "../../core/account/safeJson.js";
import { withFileLock } from "../../core/fileLock.js";
import { getDevAccessCodeService } from "../../core/security/devAccessCode.js";
import { normAr } from "../../utils/astaText.js";
import {
  createInstallPolicy,
  digitsOfJid,
  isSafeCredentialTarget,
  privateJidOf as policyPrivateJidOf,
  ROLE,
} from "../../core/install/installPolicy.js";

/**
 * تنصيب — install a bot for a number straight from WhatsApp.
 *
 * Permission model (enforced INSIDE execute(), before anything sensitive runs):
 *   - any user      : `تنصيب <رقمك>` only - request pairing + dashboard login for THEIR OWN number
 *                     (the WhatsApp-authenticated sender number must equal the requested number).
 *   - developer     : everything else (كود / باسورد / حالة / تمديد / الغاء / قايمة / حدود), and may
 *                     install a number for a customer. Developers/owners/panel owners are protected
 *                     targets for destructive admin operations; a developer may install any number.
 * Roles come from handlers/permissions.js (isDeveloper / isOwner / isProtectedTarget); this file
 * keeps no list of its own.
 */

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PHONE_RE = /^[0-9]{8,15}$/;
const PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
const HOUR_MS = 3_600_000;
const MAX_CLEANUP_ATTEMPTS = 5;
const NO_EXPIRY = Number.MAX_SAFE_INTEGER;
const SWEEPER_KEY = Symbol.for("asta.install.sweeper");
const STALE_PROVISIONING_MS = 120_000;
const MAX_BACKOFF_MS = HOUR_MS;
const MAX_TOKENS = 8;

export const MSG = Object.freeze({
  LINKED_ELSEWHERE: "🚫 الرقم ده مربوط ببوت تاني بالفعل، فمفيش أي حاجة اتعملت.",
  NO_PERMISSION: "❌ ليس لديك صلاحية لتنفيذ هذه العملية.",
  PROTECTED_INSTALL: "🛡️ لا يمكن تنصيب هذا الرقم لأنه محمي ضمن نظام صلاحيات Asta.",
  PROTECTED_OP: "🛡️ هذا الرقم محمي ضمن نظام صلاحيات Asta ولا يمكن تنفيذ هذه العملية عليه.",
  EXISTS: "ℹ️ هذا الرقم لديه حساب بالفعل.",
  LINKED: "✅ تم ربط الرقم بنجاح وأصبح البوت متصلًا.",
  EXPIRED: "⌛ انتهت مهلة الربط وتمت معالجة الحساب وفق سياسة التنظيف.",
  OWN_NUMBER_ONLY: "❌ تقدر تنصّب رقمك إنت بس، ولازم تبعت الأمر من نفس الرقم.",
  NO_PRIVATE: "❌ مقدرتش أحدد محادثتك الخاصة بأمان. كلّم البوت في الخاص وجرّب تاني.",
  IN_PROGRESS: "⏳ في تنصيب شغال لنفس الرقم دلوقتي. استنى شوية.",
  CHECK_FAILED: "❌ مقدرتش أتحقق من حالة الرقم دلوقتي. جرّب بعد شوية.",
  BUSY: "⏳ السيستم مشغول دلوقتي. جرّب بعد شوية.",
  GENERIC: "❌ حصل خطأ غير متوقع. جرّب تاني بعد شوية.",
});

export const AstaPlugin = Object.freeze({
  command: ["تنصيب", "install"],
  description: "تنصيب بوت لرقمك: كود الربط + حساب لوحة التحكم، بحدود ومهلة ربط",
  usage: "تنصيب <رقمك بكود الدولة>",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  asta: "on",
});

const USER_HELP = [
  "🧰 *تنصيب — بوت جديد لرقمك*",
  "",
  "• `{prefix}تنصيب 201012345678` — حساب لوحة تحكم + حساب بوت لرقمك، وبيانات الدخول وكود الربط في الخاص",
  "",
  "⏳ التنصيب الجديد لازم يتربط خلال مهلة محددة وإلا بيتحذف تلقائي.",
  "اكتب رقمك بكود الدولة من غير + (مثال مصر: 201012345678) وابعت الأمر من نفس الرقم.",
].join("\n");

const DEV_HELP = [
  "🧰 *تنصيب — بوت جديد لعميل* (مطور)",
  "",
  "• `{prefix}تنصيب 201012345678` — حساب لوحة تحكم + حساب بوت للرقم، وبيانات الدخول وكود الربط في الخاص",
  "• `{prefix}تنصيب <الرقم> كود` — كود ربط جديد",
  "• `{prefix}تنصيب <رقم مطور> <الكود الأمني اليومي>` — تنصيب رقم محمي (الكود من لوحة المطور)",
  "• `{prefix}تنصيب كود_امني` — الكود الأمني اليومي للمطورين (في الخاص فقط)",
  "• `{prefix}تنصيب <الرقم> باسورد` — باسورد جديد للوحة (في الخاص)",
  "• `{prefix}تنصيب <الرقم> حالة` — حالة العميل",
  "• `{prefix}تنصيب <الرقم> تمديد` — يمدد مهلة الربط",
  "• `{prefix}تنصيب الغاء <الرقم>` — يلغي تنصيب لسه ماتربطش ويحذفه",
  "• `{prefix}تنصيب قايمة` — كل العملاء والمعلّق منهم",
  "• `{prefix}تنصيب حدود` — الحدود الحالية وعدادات الاستخدام",
  "",
  "🛡️ أرقام المطورين والأونرات وحسابات لوحة التحكم محمية من تغيير الباسورد والإلغاء والتمديد، والمطور يقدر ينصّب أي رقم.",
  "⏳ أي تنصيب جديد لازم يتربط خلال مهلة محددة وإلا بيتحذف تلقائي.",
].join("\n");

const WORDS = {
  code: ["كود", "code", "ربط"],
  password: ["باسورد", "كلمة_السر", "password", "pass", "باسوورد"],
  status: ["حالة", "status", "حاله"],
  list: ["قايمة", "قائمة", "list", "العملاء"],
  cancel: ["الغاء", "إلغاء", "cancel", "حذف"],
  extend: ["تمديد", "مد", "extend"],
  limits: ["حدود", "ليميت", "limits", "limit"],
  devcode: ["كود_امني", "الكود_الامني", "devcode", "securecode"],
  help: ["مساعدة", "help"],
};
const ADMIN_ACTIONS = new Set(["code", "password", "status", "list", "cancel", "extend", "limits", "devcode"]);

const wordOf = (text) => {
  const n = normAr(text);
  return Object.entries(WORDS).find(([, list]) => list.some((w) => normAr(w) === n))?.[0] || null;
};

export function normalizePhone(text) {
  const latin = String(text ?? "").replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  const digits = latin.replace(/[\s\-()+]/g, "");
  return /^\d+$/.test(digits) ? digits : null;
}

export function validatePhone(digits) {
  if (!digits) return { ok: false, error: "اكتب الرقم صح (أرقام بس بكود الدولة)." };
  if (digits.startsWith("0")) return { ok: false, error: "اكتب الرقم بكود الدولة من غير صفر في الأول (مثال مصر: 201012345678)." };
  if (!PHONE_RE.test(digits)) return { ok: false, error: "الرقم لازم يكون من 8 لـ 15 رقم بكود الدولة." };
  return { ok: true };
}

export function generatePassword(length = 14, randomInt = crypto.randomInt) {
  let out = "";
  for (let i = 0; i < length; i++) out += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  return out;
}

export function formatCode(code) {
  const clean = String(code || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

const maskPhone = (digits) => `${"*".repeat(Math.max(0, String(digits).length - 3))}${String(digits).slice(-3)}`;
const isRunning = (account) => Boolean(account?.worker && !["offline", "failed"].includes(account.worker.status));
const statusOf = (account) => account?.worker?.status || "stopped";
const isNotFound = (e) => /not found|does not exist|ACCOUNT_NOT_FOUND/i.test(`${e?.code || ""} ${e?.message || ""}`);
const isUnavailable = (e) => e?.name === "SupervisorUnavailableError" || e?.code === "LOCK_TIMEOUT";


// Real cause of an unreachable Supervisor (typed by dashboard/lib/supervisor-client.js), instead of one generic line.
// Only the failing code and the socket path are shown - never credentials or account data.
export function supervisorReasonText(e) {
  const reason = e?.reason || "";
  const where = (e?.attempts || []).map((a) => a.path).filter(Boolean)[0];
  const tail = where ? ` (المسار: ${where})` : "";
  switch (reason) {
    case "ENOENT":
      return `قناة الـ Supervisor مش موجودة${tail}. غالبًا index.js مش شغال، أو السوبرفايزر شغال بمسار تاني. شغّل index.js وجرّب تاني بعد ثواني.`;
    case "ECONNREFUSED":
      return `القناة موجودة بس مفيش حد سامع عليها${tail}. غالبًا index.js وقف أو اتقفل بشكل غير سليم. أعد تشغيله.`;
    case "EACCES":
    case "EPERM":
      return `مفيش صلاحية للوصول لقناة الـ Supervisor${tail}. شغّل البوت بنفس المستخدم، أو اضبط SUPERVISOR_SOCKET_PATH على مسار تقدر تكتب عليه.`;
    case "ENAMETOOLONG":
      return "مسار قناة الـ Supervisor طويل جدًا. حط SUPERVISOR_SOCKET_PATH على مسار أقصر.";
    case "TIMEOUT":
      return "الـ Supervisor موجود بس مردّش في الوقت المحدد. جرّب تاني بعد شوية.";
    case "ECONNRESET":
      return "الاتصال بالـ Supervisor اتقطع في النص. جرّب تاني.";
    default:
      return "السوبرفايزر مش متاح دلوقتي (تأكد إن index.js شغال).";
  }
}

// Supervisor may still be booting (index.js just started, workers come up before the control channel in rare cases).
// Retry the cheap "list" probe a few times BEFORE anything is created, so a slow start never leaves a half-made
// account and never makes a user retry into a duplicate. Non-availability errors are rethrown immediately.
export async function waitForSupervisor(supervisor, { tries = 4, delayMs = 1500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let lastError = null;
  for (let i = 0; i < tries; i++) {
    try {
      return await supervisor.listAccounts();
    } catch (e) {
      if (e?.name !== "SupervisorUnavailableError") throw e;
      lastError = e;
      if (i < tries - 1) await sleep(delayMs);
    }
  }
  throw lastError;
}

export function describeError(e) {
  const code = e?.code;
  if (e?.name === "SupervisorUnavailableError") return supervisorReasonText(e);
  if (code === "LOCK_TIMEOUT") return MSG.BUSY.replace(/^⏳ /, "");
  if (code === "ACCOUNT_LIMIT") return "وصلت للحد الأقصى من الحسابات (MAX_ACCOUNTS).";
  if (code === "OWNER_HAS_ACCOUNT") return "الرقم ده عنده حساب بوت بالفعل.";
  if (code === "invalid_username" || code === "duplicate_username" || code === "weak_password") return String(e.message).slice(0, 160);
  return "حصل خطأ غير متوقع.";
}

/** Safe private chat of the REQUESTER, or null. Never a group id. (see core/install/installPolicy.js) */
export function privateJidOf(msg, sender, chatId) {
  return policyPrivateJidOf(msg, sender, chatId);
}

function readNumber(env, name, fallback, { allowZero = true } = {}) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n === 0 && !allowZero) return fallback;
  return n;
}

export function readLimits(env = process.env) {
  const perHour = (name, fallback) => {
    const n = readNumber(env, name, fallback);
    return n === 0 ? Infinity : n;
  };
  const ttlMin = readNumber(env, "INSTALL_PENDING_TTL_MIN", 10);
  const maxMin = readNumber(env, "INSTALL_PENDING_MAX_MIN", 60, { allowZero: false });
  return {
    ttlMs: ttlMin === 0 ? Infinity : ttlMin * 60_000,
    maxLifetimeMs: Math.max(maxMin, ttlMin) * 60_000,
    installsPerHour: perHour("INSTALL_MAX_PER_HOUR", 5),
    maxPending: perHour("INSTALL_MAX_PENDING", 3),
    codeCooldownMs: readNumber(env, "INSTALL_CODE_COOLDOWN_SEC", 60) * 1000,
    codesPerHour: perHour("INSTALL_CODE_MAX_PER_HOUR", 5),
    passwordsPerHour: perHour("INSTALL_PASSWORD_MAX_PER_HOUR", 3),
    // New, optional (safe defaults; 0 = unlimited like the others)
    installsPerActorPerHour: perHour("INSTALL_MAX_PER_ACTOR_PER_HOUR", 2),
    pendingPerActor: perHour("INSTALL_MAX_PENDING_PER_ACTOR", 1),
    codesGlobalPerHour: perHour("INSTALL_CODE_GLOBAL_PER_HOUR", 30),
    passwordsGlobalPerHour: perHour("INSTALL_PASSWORD_GLOBAL_PER_HOUR", 10),
  };
}

const emptyState = () => ({
  pending: {},
  events: { installs: [], byActor: {}, codes: {}, codesAll: [], passwords: {}, passwordsAll: [] },
  linked: {},
  notices: [],
});

const objectOr = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const arrayOr = (v) => (Array.isArray(v) ? v : []);

function normalizeState(raw) {
  const s = objectOr(raw);
  const pending = objectOr(s.pending);
  for (const entry of Object.values(pending)) if (entry && typeof entry === "object" && !entry.phase) entry.phase = "awaiting_link"; // files written by the previous version
  return {
    pending,
    events: {
      installs: arrayOr(s.events?.installs),
      byActor: objectOr(s.events?.byActor),
      codes: objectOr(s.events?.codes),
      codesAll: arrayOr(s.events?.codesAll),
      passwords: objectOr(s.events?.passwords),
      passwordsAll: arrayOr(s.events?.passwordsAll),
    },
    linked: objectOr(s.linked),
    notices: arrayOr(s.notices),
  };
}

const recentOf = (list, now, windowMs) => (list || []).filter((t) => Number.isFinite(t) && now - t < windowMs);

function checkWindow(list, now, windowMs, max) {
  const recent = recentOf(list, now, windowMs);
  if (!Number.isFinite(max) || recent.length < max) return { ok: true, used: recent.length };
  return { ok: false, used: recent.length, retryMs: Math.max(1000, Math.min(...recent) + windowMs - now) };
}

const minutesText = (ms) => {
  const m = Math.max(1, Math.ceil(ms / 60_000));
  return m === 1 ? "دقيقة" : `${m} دقيقة`;
};
const limitText = (n) => (Number.isFinite(n) ? String(n) : "∞");

export function createInstallCommand({
  getPermissions = async () => (await import("../../handlers/permissions.js")).default,
  getAuthStore = async () => {
    const [{ createAuthStore }, { resolveDataDir }] = await Promise.all([import("../../dashboard/lib/auth-store.js"), import("../../dashboard/lib/data-dir.js")]);
    return createAuthStore(resolveDataDir());
  },
  getSupervisor = async () => (await import("../../dashboard/lib/supervisor-client.js")).createSupervisorClient({ projectRoot: PROJECT_ROOT }),
  makeProvisioner = async (authStore, supervisor, onEvent) => (await import("../../dashboard/lib/provisioning.js")).createProvisioner({ authStore, supervisor, onEvent }),
  getAudit = async () => {
    try {
      return (await (await import("../../core/security/index.js")).getProtection())?.audit || null;
    } catch {
      return null;
    }
  },
  publicIp = async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch("https://api.ipify.org?format=json", { signal: ctrl.signal });
      return String((await res.json()).ip || "") || null;
    } finally {
      clearTimeout(timer);
    }
  },
  env = process.env,
  // ONE state file for every bot (database/ is shared by the Supervisor and all Workers), so limits, locks and the
  // pending list are global no matter which bot the command is typed in.
  statePath = () => path.join(PROJECT_ROOT, "database", "install-state.json"),
  legacyStatePath = () => path.join(getAccountDataDir(path.join(process.cwd(), "asta")), "install-state.json"),
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = (level, event, detail) => {
    // reason codes only - never passwords, codes, sessions or message text
    const line = `[install] ${event}${detail ? ` ${JSON.stringify(detail)}` : ""}`;
    (level === "error" ? console.error : console.warn)(line);
  },
  pollIntervalMs = 1000,
  waitReadyMs = 60_000,
  waitCodeMs = 30_000,
  watchConnectMs = 180_000,
  watchIntervalMs = 3000,
  staleProvisioningMs = STALE_PROVISIONING_MS,
  genPassword = generatePassword,
  guided = false,
  askConfirm = null,
  sendCode = null,
  lookupNumber = null,
} = {}) {
  const watching = new Set();
  let lastSock = null;
  let sweeping = false;
  let policyPromise = null;

  const getPolicy = () => (policyPromise ||= getPermissions().then((permissions) => createInstallPolicy({ permissions })));

  let migrated = false;
  function migrateLegacyState() {
    if (migrated) return;
    migrated = true;
    try {
      const target = statePath();
      const legacy = legacyStatePath();
      if (legacy && legacy !== target && !fs.existsSync(target) && fs.existsSync(legacy)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(legacy, target); // the old file is left in place, untouched
      }
    } catch { /* a fresh state is fine */ }
  }
  const loadState = () => {
    migrateLegacyState();
    return normalizeState(readJsonSafe(statePath(), emptyState(), { label: "install-state.json" }));
  };

  /**
   * The ONLY way state is changed: lock (cross-process) -> read fresh -> mutate -> atomic write.
   * Every limit check and its matching counter increment happen inside one call, so concurrent
   * requests (even from another process) can never both pass the same check.
   */
  async function updateState(mutator) {
    return withFileLock(statePath(), async () => {
      const state = loadState();
      const result = await mutator(state);
      writeJsonAtomic(statePath(), state);
      return result;
    });
  }

  function pruneEvents(state, t) {
    state.events.installs = recentOf(state.events.installs, t, HOUR_MS);
    state.events.codesAll = recentOf(state.events.codesAll, t, HOUR_MS);
    state.events.passwordsAll = recentOf(state.events.passwordsAll, t, HOUR_MS);
    for (const group of ["codes", "passwords", "byActor"]) {
      for (const key of Object.keys(state.events[group])) {
        const list = recentOf(state.events[group][key], t, HOUR_MS);
        if (list.length) state.events[group][key] = list;
        else delete state.events[group][key];
      }
    }
    const keep = Object.entries(state.linked).sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0)).slice(0, 300);
    state.linked = Object.fromEntries(keep);
  }

  async function waitFor(fn, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await fn();
      if (value) return value;
      if (Date.now() >= deadline) return null;
      await sleep(pollIntervalMs);
    }
  }

  async function dashboardUrl() {
    const publicUrl = (env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
    if (publicUrl) return publicUrl;
    const port = Number.parseInt(env.DASHBOARD_PORT, 10) || 8787;
    let host = null;
    try {
      host = await publicIp();
    } catch {}
    if (!host) host = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && (a.family === "IPv4" || a.family === 4))?.address || "IP-السيرفر";
    return `http://${host}:${port}`;
  }

  /** Audit trail: who (actor) did what (action) to which account/number (target) with which result. Never secrets. */
  async function audit({ chatId, actor, action, digits, accountId, result, details }) {
    try {
      (await getAudit())?.log?.({
        type: "install",
        group: chatId || null,
        actor: actor || "system",
        target: accountId || (digits ? maskPhone(digits) : null),
        action,
        result,
        details: { phone: digits ? maskPhone(digits) : undefined, ...(details || {}) },
      });
    } catch {
      /* logging must never break the command */
    }
  }

  async function notify(entry, text) {
    const target = entry.privateJid || entry.chatId;
    if (!target) return;
    if (lastSock) {
      try {
        await lastSock.sendMessage(target, { text });
        return;
      } catch {}
    }
    await updateState((state) => {
      state.notices.push({ jid: target, text, at: now() });
      state.notices = state.notices.slice(-20);
    }).catch(() => {});
  }

  async function deliverNotices(sock) {
    const notices = await updateState((state) => {
      const list = state.notices;
      state.notices = [];
      return list;
    }).catch(() => []);
    for (const n of notices) {
      try {
        await sock.sendMessage(n.jid, { text: `📬 ${n.text}` });
      } catch {}
    }
  }

  const dropPending = (digits) =>
    updateState((state) => {
      if (!state.pending[digits]) return false;
      delete state.pending[digits];
      return true;
    });

  async function markLinked(digits, entry) {
    const pending = await updateState((state) => {
      const found = state.pending[digits] || null;
      delete state.pending[digits];
      state.linked[digits] = { at: now(), requester: entry?.requester || null, accountId: entry?.accountId || null };
      return found;
    });
    if (!pending?.credsOnLink) return;
    const retry = `✅ رقمك اتربط. اكتب \`{prefix}تنصيب ${digits} باسورد\` عشان تستلم بيانات لوحة التحكم.`;
    if (!lastSock) return notify(pending, retry);
    try {
      const password = genPassword();
      (await getAuthStore()).resetPassword(digits, password);
      if (!(await sendCredentials(lastSock, pending.privateJid, credentialsText({ url: await dashboardUrl(), username: digits, password })))) await notify(pending, retry);
    } catch (e) {
      log("error", "credentials_after_link_failed", { code: e?.code || e?.name });
      await notify(pending, retry);
    }
  }

  /**
   * Remove an unlinked install: stop+delete its bot account, then its dashboard user, then the record.
   * The record is dropped ONLY when both are verifiably gone. Never touches a connected account, an account
   * it cannot prove belongs to this entry's user, or a protected / non-customer dashboard user.
   * @returns {{ ok: boolean, removed?: boolean, connected?: boolean, transient?: boolean, conflict?: boolean, error?: string }}
   */
  async function cleanupEntry(digits, entry, reason) {
    let supervisor;
    let authStore;
    try {
      supervisor = await getSupervisor();
      authStore = await getAuthStore();
    } catch (e) {
      return { ok: false, transient: true, error: describeError(e) };
    }
    if (!entry.userId) {
      // The record was written before the customer existed (a crash during provisioning). Without the userId we
      // cannot prove any user / account with this name is ours, so we never delete one on a guess.
      let user = null;
      try {
        user = authStore.getUser(entry.username || digits);
      } catch (e) {
        return { ok: false, transient: true, error: describeError(e) };
      }
      if (!user) {
        await dropPending(digits); // nothing was created: just free the slot
        return { ok: true, removed: true };
      }
      return { ok: false, conflict: true, error: "unverified_owner" };
    }
    let account = null;
    try {
      account = entry.accountId ? await supervisor.getAccount(entry.accountId) : null;
      if (!account && entry.userId) {
        // provisioning may have created the account right before a crash / timeout: find it by owner
        const list = await supervisor.listAccounts();
        const all = Array.isArray(list) ? list : list?.accounts || [];
        account = all.find((a) => a?.ownerUserId === entry.userId) || null;
      }
    } catch (e) {
      // An unknown error is NOT proof the account is gone.
      return { ok: false, transient: true, error: describeError(e) };
    }
    if (account) {
      const owner = account.ownerUserId ?? null;
      if (!owner || owner !== entry.userId) {
        log("error", "cleanup_ownership_mismatch", { phone: maskPhone(digits) });
        return { ok: false, conflict: true, error: "ownership_mismatch" };
      }
      if (statusOf(account) === "connected") {
        await markLinked(digits, entry);
        return { ok: true, connected: true };
      }
      const id = account.accountId || account.id || entry.accountId;
      try {
        await supervisor.deleteAccount(id);
      } catch (e) {
        if (!isNotFound(e)) return { ok: false, transient: isUnavailable(e), error: describeError(e) };
      }
      try {
        if (await supervisor.getAccount(id)) return { ok: false, error: "account_still_exists" };
      } catch (e) {
        return { ok: false, transient: true, error: describeError(e) };
      }
    }
    try {
      const user = authStore.getUser(entry.username);
      if (user) {
        if (user.userId !== entry.userId || user.role !== "user" || user.isPrimaryOwner) {
          log("error", "cleanup_user_mismatch", { phone: maskPhone(digits) });
          return { ok: false, conflict: true, error: "user_mismatch" };
        }
        authStore.removeUserById(entry.userId);
      }
    } catch (e) {
      return { ok: false, transient: isUnavailable(e), error: describeError(e) };
    }
    await dropPending(digits);
    await audit({ chatId: entry.chatId, actor: "system", action: reason, digits, accountId: entry.accountId, result: "removed" });
    return { ok: true, removed: true };
  }

  const backoffMs = (attempts) => Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** Math.max(0, attempts - 1));

  async function recordCleanupFailure(digits, result) {
    return updateState((state) => {
      const current = state.pending[digits];
      if (!current) return null;
      const t = now();
      if (!result.transient) current.attempts = (current.attempts || 0) + 1;
      current.lastError = String(result.error || "").slice(0, 120);
      current.nextTryAt = t + backoffMs(current.attempts || 1);
      let exhausted = false;
      if (current.attempts >= MAX_CLEANUP_ATTEMPTS && current.phase !== "manual") {
        current.phase = "manual"; // keep the record: the account may still exist
        exhausted = true;
      }
      return { entry: { ...current }, exhausted };
    });
  }

  function dueEntries(state, t) {
    const due = [];
    for (const [digits, entry] of Object.entries(state.pending)) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.nextTryAt && t < entry.nextTryAt) continue;
      const phase = entry.phase || "awaiting_link";
      if (phase === "awaiting_link" && t >= (entry.expiresAt ?? NO_EXPIRY)) due.push([digits, entry, "expired"]);
      else if (phase === "rollback" || phase === "manual") due.push([digits, entry, "rollback"]);
      else if (phase === "provisioning" && t - (entry.startedAt || 0) > staleProvisioningMs) due.push([digits, entry, "stale_provisioning"]);
    }
    return due;
  }

  // Every bot loads this command, so only one process may sweep at a time.
  async function sweep() {
    if (sweeping) return { checked: 0, removed: 0 };
    try {
      return await withFileLock(`${statePath()}.sweep`, () => sweepLocked(), { timeoutMs: 0 });
    } catch (e) {
      if (e?.code === "LOCK_TIMEOUT") return { checked: 0, removed: 0 }; // another process is sweeping right now
      throw e;
    }
  }

  async function sweepLocked() {
    if (sweeping) return { checked: 0, removed: 0 };
    sweeping = true;
    let checked = 0;
    let removed = 0;
    try {
      for (const [digits, entry, reason] of dueEntries(loadState(), now())) {
        checked++;
        const result = await cleanupEntry(digits, entry, reason);
        if (result.ok && result.removed) {
          removed++;
          if (reason === "expired") await notify(entry, `${MSG.EXPIRED}\nلو لسه عايزه اكتب: \`{prefix}تنصيب ${digits}\``);
          else await audit({ chatId: entry.chatId, actor: "system", action: "rollback_done", digits, accountId: entry.accountId, result: "removed" });
        } else if (result.ok && result.connected) {
          await audit({ chatId: entry.chatId, actor: "system", action: "link_success", digits, accountId: entry.accountId, result: "connected" });
          await notify(entry, MSG.LINKED);
        } else {
          const failed = await recordCleanupFailure(digits, result);
          log("warn", "cleanup_failed", { phone: maskPhone(digits), reason, error: result.error, attempts: failed?.entry?.attempts });
          await audit({ chatId: entry.chatId, actor: "system", action: "cleanup_failed", digits, accountId: entry.accountId, result: result.conflict ? "conflict" : "failed", details: { error: result.error } });
          if (failed?.exhausted) await notify(entry, `⚠️ مقدرتش أحذف تنصيب +${digits} تلقائيًا (${failed.entry.lastError}). السجل اتحفظ وهيتعاد المحاولة، أو احذفه من لوحة التحكم.`);
        }
      }
    } finally {
      sweeping = false;
    }
    return { checked, removed };
  }

  async function refreshPending() {
    const awaiting = Object.entries(loadState().pending).filter(([, e]) => (e.phase || "awaiting_link") === "awaiting_link");
    if (!awaiting.length) return;
    let supervisor;
    try {
      supervisor = await getSupervisor();
    } catch {
      return;
    }
    for (const [digits, entry] of awaiting) {
      try {
        if (statusOf(await supervisor.getAccount(entry.accountId)) === "connected") {
          await markLinked(digits, entry);
          await audit({ chatId: entry.chatId, actor: "system", action: "link_success", digits, accountId: entry.accountId, result: "connected" });
        }
      } catch {}
    }
  }

  async function obtainCode(supervisor, accountId, digits, authz) {
    const account = await supervisor.getAccount(accountId);
    if (statusOf(account) === "connected") return { state: "connected" };
    if (!isRunning(account)) await supervisor.startAccount(accountId);

    const readyStates = ["waiting", "pairing", "connected", "failed"];
    let pairing = null;
    let restarted = false;
    for (;;) {
      pairing = await waitFor(async () => {
        const a = await supervisor.getAccount(accountId);
        if (statusOf(a) === "connected") return { state: "connected" };
        const p = a?.worker?.pairing;
        return p && readyStates.includes(p.state) ? p : null;
      }, waitReadyMs);
      if (pairing?.state === "failed" && !restarted) {
        restarted = true;
        await supervisor.restartAccount(accountId);
        continue;
      }
      break;
    }
    if (!pairing) return { state: "timeout" };
    if (pairing.state === "connected") return { state: "connected" };
    if (pairing.state === "failed") return { state: "failed" };
    if (pairing.state === "pairing" && pairing.code) return { state: "code", code: pairing.code };

    await supervisor.pairAccount(accountId, digits, undefined, authz);
    const done = await waitFor(async () => {
      const a = await supervisor.getAccount(accountId);
      const p = a?.worker?.pairing;
      if (statusOf(a) === "connected") return { state: "connected" };
      if (p?.state === "pairing" && p.code) return { state: "code", code: p.code };
      if (p?.state === "failed") return { state: "failed" };
      return null;
    }, waitCodeMs);
    return done || { state: "timeout" };
  }

  function watchConnection({ supervisor, accountId, digits, entry, send }) {
    if (watching.has(accountId)) return;
    watching.add(accountId);
    (async () => {
      try {
        const deadline = Date.now() + watchConnectMs;
        while (Date.now() < deadline) {
          await sleep(watchIntervalMs);
          const a = await supervisor.getAccount(accountId);
          if (statusOf(a) === "connected") {
            await markLinked(digits, entry);
            await audit({ chatId: entry?.chatId, actor: entry?.requesterLabel, action: "link_success", digits, accountId, result: "connected" });
            await send(MSG.LINKED);
            return;
          }
          if (a?.worker?.pairing?.state === "failed") {
            await audit({ chatId: entry?.chatId, actor: entry?.requesterLabel, action: "link_failed", digits, accountId, result: "failed" });
            const failed = loadState().pending[digits];
            if (guided && failed?.credsOnLink) await cleanupEntry(digits, failed, "link_failed");
            await send(`❌ ربط +${digits} فشل. جرّب تاني.`);
            return;
          }
        }
        await send(`⌛ +${digits} لسه مش متصل. لو الكود خلص اطلب من المطور كود جديد.`);
      } catch {
      } finally {
        watching.delete(accountId);
      }
    })();
  }

  function setPending(state, digits, base, limits) {
    const t = now();
    const previous = state.pending[digits];
    const createdAt = previous?.createdAt || base.createdAt || t;
    const maxAt = createdAt + limits.maxLifetimeMs;
    state.pending[digits] = {
      ...(previous || {}),
      ...base,
      createdAt,
      expiresAt: Number.isFinite(limits.ttlMs) ? Math.min(t + limits.ttlMs, maxAt) : NO_EXPIRY,
      maxAt,
      attempts: 0,
      nextTryAt: null,
    };
  }

  function remainingText(entry) {
    if (entry.expiresAt >= NO_EXPIRY) return "بدون مهلة";
    const left = entry.expiresAt - now();
    return left <= 0 ? "منتهية" : `باقي ${minutesText(left)}`;
  }

  /**
   * Atomically: duplicate check + every install limit + reservation of the number + counter bump.
   * Two concurrent requests for the same number (or for the last free slot) cannot both succeed.
   */
  function reserveInstall({ digits, actor, authStore, limits, chatId, privateJid }) {
    return updateState((state) => {
      const t = now();
      pruneEvents(state, t);
      if (state.pending[digits]) return { ok: false, reason: "in_progress" };
      if (authStore.getUser(digits)) return { ok: false, reason: "exists" };
      const hourly = checkWindow(state.events.installs, t, HOUR_MS, limits.installsPerHour);
      if (!hourly.ok) return { ok: false, reason: "global_hourly", retryMs: hourly.retryMs, max: limits.installsPerHour };
      const pendingAll = Object.values(state.pending);
      if (pendingAll.length >= limits.maxPending) return { ok: false, reason: "max_pending", count: pendingAll.length };
      if (!actor.isDeveloper) {
        const mine = checkWindow(state.events.byActor[actor.actorKey], t, HOUR_MS, limits.installsPerActorPerHour);
        if (!mine.ok) return { ok: false, reason: "actor_hourly", retryMs: mine.retryMs, max: limits.installsPerActorPerHour };
        const myPending = pendingAll.filter((e) => e.requester === actor.actorKey).length;
        if (myPending >= limits.pendingPerActor) return { ok: false, reason: "actor_pending" };
      }
      state.events.installs.push(t);
      state.events.byActor[actor.actorKey] = [...(state.events.byActor[actor.actorKey] || []), t];
      state.pending[digits] = {
        phase: "provisioning",
        startedAt: t,
        createdAt: t,
        username: digits,
        requester: actor.actorKey,
        requesterLabel: actor.actorLabel,
        chatId,
        privateJid,
        expiresAt: t + staleProvisioningMs,
        attempts: 0,
      };
      return { ok: true };
    });
  }

  /** Atomically: per-number cooldown + per-number hourly + global hourly, then record the request. */
  function reserveCode(digits, limits, { bypassCooldown = false } = {}) {
    return updateState((state) => {
      const t = now();
      pruneEvents(state, t);
      const list = state.events.codes[digits] || [];
      if (!bypassCooldown) {
        const last = list.length ? Math.max(...list) : 0;
        if (limits.codeCooldownMs > 0 && last && t - last < limits.codeCooldownMs) return { ok: false, reason: "cooldown", waitMs: limits.codeCooldownMs - (t - last) };
        const mine = checkWindow(list, t, HOUR_MS, limits.codesPerHour);
        if (!mine.ok) return { ok: false, reason: "number_hourly", used: mine.used, retryMs: mine.retryMs };
      }
      const global = checkWindow(state.events.codesAll, t, HOUR_MS, limits.codesGlobalPerHour);
      if (!global.ok) return { ok: false, reason: "global_hourly", retryMs: global.retryMs };
      state.events.codes[digits] = [...list, t];
      state.events.codesAll.push(t);
      return { ok: true };
    });
  }

  function reservePassword(digits, limits) {
    return updateState((state) => {
      const t = now();
      pruneEvents(state, t);
      const mine = checkWindow(state.events.passwords[digits], t, HOUR_MS, limits.passwordsPerHour);
      if (!mine.ok) return { ok: false, reason: "number_hourly", used: mine.used, retryMs: mine.retryMs };
      const global = checkWindow(state.events.passwordsAll, t, HOUR_MS, limits.passwordsGlobalPerHour);
      if (!global.ok) return { ok: false, reason: "global_hourly", retryMs: global.retryMs };
      state.events.passwords[digits] = [...(state.events.passwords[digits] || []), t];
      state.events.passwordsAll.push(t);
      return { ok: true };
    });
  }

  const limitMessage = (r, limits, digits) => {
    switch (r.reason) {
      case "global_hourly": return `🚫 وصلنا للحد الأقصى المسموح في الساعة. جرّب بعد ${minutesText(r.retryMs)}.`;
      case "actor_hourly": return `🚫 وصلت للحد الأقصى من طلبات التنصيب في الساعة. جرّب بعد ${minutesText(r.retryMs)}.`;
      case "actor_pending": return "🚫 عندك تنصيب لسه ماتربطش. اربطه الأول أو استنى المهلة تخلص.";
      case "max_pending": return `🚫 فيه ${r.count} تنصيبات لسه ماتربطتش (الحد ${limitText(limits.maxPending)}). جرّب بعد شوية.`;
      case "cooldown": return `⏱️ استنى ${Math.ceil(r.waitMs / 1000)} ثانية قبل ما تطلب كود تاني لـ +${digits} (حماية من الحظر).`;
      case "number_hourly": return `🚫 وصلت للحد المسموح لـ +${digits} في الساعة. جرّب بعد ${minutesText(r.retryMs)}.`;
      default: return MSG.BUSY;
    }
  };

  async function execute({ sock, msg, args, sender, confirmed = false }) {
    const chatId = msg?.key?.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });

    // 1. Who is asking? Derived from the WhatsApp identity, never from the arguments.
    let policy;
    try {
      policy = await getPolicy();
    } catch (e) {
      log("error", "permissions_unavailable", { error: e?.message });
      return reply(MSG.GENERIC);
    }
    const actor = await policy.revealActor({ sock, msg, sender, chatId });
    const limits = readLimits(env);
    const rest = (args || []).map(String);
    if (rest.length > MAX_TOKENS) return reply(`❌ الأمر طويل زيادة.\n\n${actor.isDeveloper ? DEV_HELP : USER_HELP}`);

    // 2. Parse. Unknown words are rejected instead of silently ignored.
    let action = null;
    let securityCode = null;
    const phoneParts = [];
    for (const token of rest) {
      const word = wordOf(token);
      const raw = String(token).trim();
      if (!word && /[A-Za-z]/.test(raw) && /^[A-Za-z0-9]{4}(-?[A-Za-z0-9]{4}){2}$/.test(raw) && !securityCode) {
        securityCode = raw;
        continue;
      }
      const phone = normalizePhone(token);
      if (phone) phoneParts.push(phone);
      else if (word) action = action || word;
      else return reply(`❌ مش فاهم "${String(token).slice(0, 20)}".\n\n${actor.isDeveloper ? DEV_HELP : USER_HELP}`);
    }
    let digits = phoneParts.length ? phoneParts.join("") : null;
    if (guided && !rest.length) digits = actor.identity.phoneDigits;
    const helpText = actor.isDeveloper ? DEV_HELP : USER_HELP;
    if ((!rest.length && !digits) || action === "help") return reply(helpText);

    // 3. Permission gate - BEFORE any state, supervisor or auth-store access.
    const selfService = guided && (action === "code" || action === "password");
    if (ADMIN_ACTIONS.has(action) && !actor.isDeveloper && !selfService) {
      await audit({ chatId, actor: actor.actorLabel, action: `denied:${action}`, digits, result: "denied", details: { role: actor.role } });
      return reply(MSG.NO_PERMISSION);
    }

    lastSock = sock;
    await deliverNotices(sock);
    await sweep();

    if (action === "devcode") {
      if (!isSafeCredentialTarget(chatId)) {
        await audit({ chatId, actor: actor.actorLabel, action: "devcode", result: "refused:not_private" });
        return reply("🔐 الكود الأمني بيتبعت في الخاص بس. ابعت الأمر في محادثة خاصة مع البوت.");
      }
      if (digits || securityCode) return reply("❌ الأمر ده من غير رقم أو كود: `{prefix}تنصيب كود_امني`");
      const view = getDevAccessCodeService().view();
      await audit({ chatId, actor: actor.actorLabel, action: "devcode", result: "success" });
      return reply(["🔐 *الكود الأمني اليومي للمطورين*", "", `\`${view.code}\``, "", `⏳ ينتهي: ${view.expiresAt}`, "⚠️ ما تبعتوش لحد ولا تكتبه في جروب."].join("\n"));
    }

    if (action === "limits") {
      const state = loadState();
      pruneEvents(state, now());
      return reply(
        [
          "📏 *حدود التنصيب*",
          "",
          `• تنصيبات جديدة في الساعة: ${state.events.installs.length}/${limitText(limits.installsPerHour)} (لكل شخص: ${limitText(limits.installsPerActorPerHour)})`,
          `• تنصيبات معلّقة: ${Object.keys(state.pending).length}/${limitText(limits.maxPending)} (لكل شخص: ${limitText(limits.pendingPerActor)})`,
          `• مهلة الربط: ${Number.isFinite(limits.ttlMs) ? minutesText(limits.ttlMs) : "بدون"} (أقصى عمر ${minutesText(limits.maxLifetimeMs)})`,
          `• طلبات الكود لكل رقم: ${limitText(limits.codesPerHour)} في الساعة وبينهم ${Math.round(limits.codeCooldownMs / 1000)} ثانية، وإجمالي ${state.events.codesAll.length}/${limitText(limits.codesGlobalPerHour)}`,
          `• تغيير الباسورد لكل رقم: ${limitText(limits.passwordsPerHour)} في الساعة، وإجمالي ${state.events.passwordsAll.length}/${limitText(limits.passwordsGlobalPerHour)}`,
          "",
          "بتتغير من .env (0 = بدون حد): INSTALL_MAX_PER_HOUR / INSTALL_MAX_PENDING / INSTALL_PENDING_TTL_MIN / INSTALL_PENDING_MAX_MIN / INSTALL_CODE_COOLDOWN_SEC / INSTALL_CODE_MAX_PER_HOUR / INSTALL_PASSWORD_MAX_PER_HOUR / INSTALL_MAX_PER_ACTOR_PER_HOUR / INSTALL_MAX_PENDING_PER_ACTOR / INSTALL_CODE_GLOBAL_PER_HOUR / INSTALL_PASSWORD_GLOBAL_PER_HOUR.",
        ].join("\n")
      );
    }

    let authStore;
    let supervisor;
    try {
      authStore = await getAuthStore();
      supervisor = await getSupervisor();
    } catch (e) {
      return reply(`❌ ${describeError(e)}`);
    }

    if (action === "list") {
      try {
        const users = authStore.listUsers().filter((u) => u.role === "user");
        const state = loadState();
        if (!users.length && !Object.keys(state.pending).length) return reply("📭 مفيش عملاء متنصبين.");
        let accounts = [];
        try {
          const list = await supervisor.listAccounts();
          accounts = Array.isArray(list) ? list : list?.accounts || [];
        } catch {}
        const byId = new Map(accounts.map((a) => [a.accountId || a.id, a]));
        const lines = [`👥 *العملاء (${users.length})*`, ""];
        for (const u of users.slice(0, 40)) {
          const status = u.accountId ? statusOf(byId.get(u.accountId)) : "بدون حساب";
          const e = state.pending[u.username];
          const wait = e ? (e.phase === "manual" ? " ⚠️ محتاج تدخل يدوي" : e.phase === "rollback" ? " ♻️ جاري التراجع" : ` ⏳ ${remainingText(e)}`) : "";
          lines.push(`• ${u.username} — ${status}${u.disabled ? " (موقوف)" : ""}${wait}`);
        }
        if (users.length > 40) lines.push(`… و${users.length - 40} كمان`);
        return reply(lines.join("\n"));
      } catch (e) {
        log("error", "list_failed", { error: e?.message });
        return reply(`❌ ${describeError(e)}`);
      }
    }

    // 4. A target number is required from here on.
    const check = validatePhone(digits);
    if (!check.ok) return reply(`❌ ${check.error}\n\n${helpText}`);

    const isSelf = await policy.verifyOwnership(sock, actor, digits);
    const devInstall = actor.isDeveloper && (action === null || action === "code");

    // 5. Protected targets: WhatsApp developers / owners, dashboard owner/admin/manager/primary-owner accounts.
    let waProtected;
    try {
      waProtected = await policy.isProtectedNumber(sock, digits);
    } catch {
      waProtected = { protected: true };
    }
    if (waProtected.unknown && !isSelf && !devInstall) return reply(MSG.CHECK_FAILED);

    let existing = null;
    try {
      existing = authStore.getUser(digits);
      if (!authStore.listUsers().some((u) => u.isPrimaryOwner)) {
        return reply("❌ لوحة التحكم لسه متهيّأتش (مفيش أونر أساسي). شغّل البوت بالسوبرفايزر (index.js) مرة واحدة الأول وبعدين جرّب تاني.");
      }
    } catch (e) {
      return reply(`❌ ${describeError(e)}`);
    }
    const panelProtected = Boolean(existing && (existing.role !== "user" || existing.isPrimaryOwner));
    const isProtected = waProtected.protected || panelProtected;

    // An ordinary user may only ever request THEIR OWN number. They get the same answer whether or not the
    // number is protected or already installed, so the command cannot be used to probe other people's numbers.
    if (!actor.isDeveloper && !isSelf) {
      await audit({ chatId, actor: actor.actorLabel, action: isProtected ? "protected_target:install" : "install_not_own_number", digits, result: isProtected ? "blocked" : "denied", details: { role: actor.role } });
      return reply(MSG.OWN_NUMBER_ONLY);
    }

    if (isProtected && !devInstall) {
      const selfLink = isSelf && !panelProtected && ((!existing && action === null) || selfService);
      if (!selfLink) {
        await audit({ chatId, actor: actor.actorLabel, action: `protected_target:${action || "install"}`, digits, result: "blocked", details: { role: actor.role } });
        return reply(action === null && !existing ? MSG.PROTECTED_INSTALL : MSG.PROTECTED_OP);
      }
    }

    if (lookupNumber && (action === null || action === "code")) {
      let hit = null;
      try {
        hit = lookupNumber(digits);
      } catch {
        return reply(MSG.CHECK_FAILED);
      }
      if (hit && hit.accountId !== existing?.accountId) {
        await audit({ chatId, actor: actor.actorLabel, action: "install", digits, result: "number_in_use" });
        return reply(MSG.LINKED_ELSEWHERE);
      }
    }

    if (!actor.isDeveloper && action === "code" && !loadState().pending[digits]) return reply(MSG.NO_PERMISSION);

    if (askConfirm && !confirmed && !existing && action === null) {
      const run = () => execute({ sock, msg, args, sender, confirmed: true });
      if (await askConfirm({ sock, msg, digits, run })) return;
    }

    if (action === "status" || action === "password" || action === "code" || action === "cancel" || action === "extend") {
      if (!existing) return reply(`ℹ️ الرقم +${digits} مش متنصب. اكتب: \`{prefix}تنصيب ${digits}\``);
    }

    try {
      if (action === "status") {
        let acct = null;
        if (existing.accountId) acct = await supervisor.getAccount(existing.accountId).catch(() => null);
        const pairing = acct?.worker?.pairing?.state;
        const entry = loadState().pending[digits];
        return reply(
          [
            `📋 *+${digits}*`,
            `👤 يوزر اللوحة: ${existing.username}${existing.disabled ? " (موقوف)" : ""}`,
            `🤖 البوت: ${existing.accountId ? statusOf(acct) : "مفيش حساب"}${pairing && pairing !== "idle" ? ` (ربط: ${pairing})` : ""}`,
            entry ? `⏳ مهلة الربط: ${remainingText(entry)}${entry.phase && entry.phase !== "awaiting_link" ? ` (${entry.phase})` : ""}` : null,
            `🕒 اتنصب: ${existing.createdAt || "؟"}`,
          ]
            .filter(Boolean)
            .join("\n")
        );
      }

      if (action === "cancel") {
        const entry = loadState().pending[digits];
        if (!entry) return reply(`ℹ️ +${digits} مش تنصيب معلّق. العملاء المربوطين بيتحذفوا من لوحة التحكم مش من هنا.`);
        const result = await cleanupEntry(digits, entry, "cancelled");
        if (result.connected) {
          await audit({ chatId, actor: actor.actorLabel, action: "cancel", digits, accountId: entry.accountId, result: "refused_connected" });
          return reply(`ℹ️ +${digits} اتربط بالفعل فمش هتحذفه. لو عايز تحذفه استخدم لوحة التحكم.`);
        }
        if (!result.ok) {
          await audit({ chatId, actor: actor.actorLabel, action: "cancel", digits, accountId: entry.accountId, result: "failed", details: { error: result.error } });
          return reply(`❌ مقدرتش أحذفه: ${result.error}. السجل اتحفظ وهتتعاد المحاولة تلقائي.`);
        }
        await audit({ chatId, actor: actor.actorLabel, action: "cancel", digits, accountId: entry.accountId, result: "success" });
        return reply(`🗑️ اتلغى تنصيب +${digits} واتحذف الحساب واليوزر.`);
      }

      if (action === "extend") {
        if (!Number.isFinite(limits.ttlMs)) return reply("ℹ️ المهلة متعطلة أصلًا.");
        const outcome = await updateState((state) => {
          const entry = state.pending[digits];
          if (!entry || (entry.phase || "awaiting_link") !== "awaiting_link") return null;
          const t = now();
          entry.expiresAt = Math.min(t + limits.ttlMs, entry.maxAt || t + limits.maxLifetimeMs);
          return { entry: { ...entry }, capped: entry.expiresAt < t + limits.ttlMs };
        });
        if (!outcome) return reply(`ℹ️ +${digits} مش تنصيب معلّق (مفيش مهلة تتمدد).`);
        await audit({ chatId, actor: actor.actorLabel, action: "extend", digits, accountId: outcome.entry.accountId, result: "success" });
        return reply(`⏳ اتمددت مهلة +${digits}: ${remainingText(outcome.entry)}${outcome.capped ? " (وصلت لأقصى عمر مسموح)" : ""}.`);
      }

      if (action === "password") {
        const privateJid = privateJidOf(msg, sender, chatId);
        if (!isSafeCredentialTarget(privateJid)) return reply(MSG.NO_PRIVATE);
        const gate = await reservePassword(digits, limits);
        if (!gate.ok) return reply(limitMessage(gate, limits, digits));
        const password = genPassword();
        authStore.resetPassword(existing.username, password);
        const url = await dashboardUrl();
        const delivered = await sendCredentials(sock, privateJid, credentialsText({ url, username: existing.username, password, reset: true }));
        await audit({ chatId, actor: actor.actorLabel, action: "password", digits, accountId: existing.accountId, result: delivered ? "success" : "delivery_failed" });
        if (!delivered) return reply("⚠️ الباسورد اتغير بس معرفتش أبعته في الخاص. افتح محادثة خاصة مع البوت واطلب باسورد جديد.");
        return reply(chatId === privateJid ? "🔐 تم تغيير الباسورد وده الجديد فوق." : "🔐 تم تغيير الباسورد واتبعت في الخاص.");
      }

      // ---- install (action === null) or a fresh pairing code (action === "code", developer only) ----
      let accountId = existing?.accountId || null;
      let created = false;
      const privateJid = privateJidOf(msg, sender, chatId);

      if (!existing) {
        if (!isSafeCredentialTarget(privateJid)) return reply(MSG.NO_PRIVATE);
        // login data may only ever go to the requester's own PN chat when the PN is known to belong to someone else
        if (!actor.isDeveloper && digitsOfJid(privateJid) !== digits && !privateJid.endsWith("@lid")) return reply(MSG.NO_PRIVATE);

        await refreshPending();
        const slot = await reserveInstall({ digits, actor, authStore, limits, chatId, privateJid });
        if (!slot.ok) {
          if (slot.reason === "exists") return reply(MSG.EXISTS);
          if (slot.reason === "in_progress") return reply(MSG.IN_PROGRESS);
          await audit({ chatId, actor: actor.actorLabel, action: "install", digits, result: `limited:${slot.reason}` });
          return reply(limitMessage(slot, limits, digits));
        }

        await reply(`⏳ جاري تنصيب +${digits} ...`);
        let result = null;
        try {
          await waitForSupervisor(supervisor); // fail early (before creating anything) if the Supervisor is down; waits briefly if it is still booting
          const provisioner = await makeProvisioner(authStore, supervisor, (event, detail) => log("warn", event, detail));
          let password = null;
          for (let attempt = 0; attempt < 3 && !result; attempt++) {
            password = genPassword();
            try {
              result = { ...(await provisioner.registerUser({ username: digits, password })), password };
            } catch (e) {
              if (e?.code !== "weak_password") throw e;
            }
          }
          if (!result) throw new Error("password_generation_failed");
        } catch (e) {
          // Registration failed: keep a rollback record if anything of the customer survived, otherwise free the slot.
          let leftover = null;
          try { leftover = authStore.getUser(digits); } catch {}
          await updateState((state) => {
            if (leftover && leftover.role === "user") {
              Object.assign(state.pending[digits] || {}, { phase: "rollback", userId: leftover.userId, accountId: leftover.accountId || null, expiresAt: now(), attempts: 0 });
            } else delete state.pending[digits];
          });
          await audit({ chatId, actor: actor.actorLabel, action: "install", digits, result: leftover ? "failed_rollback_pending" : "failed" });
          log("error", "provisioning_failed", { phone: maskPhone(digits), code: e?.code || e?.name });
          return reply(`❌ فشل التنصيب: ${describeError(e)}`);
        }
        accountId = result.accountId;
        created = true;
        const entry = await updateState((state) => {
          setPending(state, digits, { credsOnLink: guided, phase: "awaiting_link", userId: result.user.userId, accountId, createdAt: now(), startedAt: undefined }, limits);
          return { ...state.pending[digits] };
        });
        await audit({ chatId, actor: actor.actorLabel, action: "install_create", digits, accountId, result: "success", details: { role: actor.role, selfRequest: isSelf } });

        const url = await dashboardUrl();
        const delivered = guided || (await sendCredentials(sock, privateJid, credentialsText({ url, username: digits, password: result.password, ttlMs: limits.ttlMs })));
        if (!delivered) {
          await updateState((state) => { if (state.pending[digits]) Object.assign(state.pending[digits], { phase: "rollback", expiresAt: now(), attempts: 0 }); });
          const undone = await cleanupEntry(digits, { ...entry, phase: "rollback" }, "credentials_not_delivered");
          await audit({ chatId, actor: actor.actorLabel, action: "credentials_delivery", digits, accountId, result: undone.ok ? "failed_rolled_back" : "failed_rollback_pending" });
          return reply("❌ مقدرتش أبعتلك بيانات الدخول في الخاص فاتلغى التنصيب. افتح محادثة خاصة مع البوت وجرّب تاني.");
        }
      } else if (action !== "code") {
        // Existing customer. An ordinary user only learns that the number already has an account.
        if (!actor.isDeveloper) return reply(MSG.EXISTS);
        let acct = null;
        if (existing.accountId) acct = await supervisor.getAccount(existing.accountId).catch(() => null);
        const entry = loadState().pending[digits];
        return reply(
          [
            `ℹ️ الرقم +${digits} متنصب قبل كده.`,
            `👤 يوزر اللوحة: ${existing.username}`,
            `🤖 البوت: ${existing.accountId ? statusOf(acct) : "مفيش حساب"}`,
            entry ? `⏳ مهلة الربط: ${remainingText(entry)}` : null,
            "",
            `• \`{prefix}تنصيب ${digits} كود\` — كود ربط جديد`,
            `• \`{prefix}تنصيب ${digits} باسورد\` — باسورد جديد للوحة`,
          ]
            .filter((l) => l !== null)
            .join("\n")
        );
      }

      if (!accountId) {
        const provisioner = await makeProvisioner(authStore, supervisor, (event, detail) => log("warn", event, detail));
        accountId = (await provisioner.ensureProvisioned(existing)).accountId;
      }

      // A pairing code goes to the requester's private chat (or here when this already is one) - never to a group.
      const inGroup = String(chatId).endsWith("@g.us");
      const codeTarget = guided && inGroup ? chatId : isSafeCredentialTarget(privateJid) ? privateJid : isSafeCredentialTarget(chatId) ? chatId : null;
      if (!codeTarget) return reply(MSG.NO_PRIVATE);
      const gate = await reserveCode(digits, limits, { bypassCooldown: created });
      if (!gate.ok) {
        await audit({ chatId, actor: actor.actorLabel, action: "code", digits, accountId, result: `limited:${gate.reason}` });
        return reply(limitMessage(gate, limits, digits));
      }

      await reply(created ? "🔑 جاري طلب كود الربط ..." : `🔑 جاري طلب كود ربط جديد لـ +${digits} ...`);
      const authz = {
        actorKind: "chat",
        actorId: actor.devKey || actor.actorKey || null,
        isDeveloper: actor.isDeveloper === true,
        protectedIdentity: actor.isDeveloper === true && isSelf,
        securityCode: securityCode || undefined,
      };
      const discard = async () => {
        const entry = loadState().pending[digits];
        if (guided && created && entry) await cleanupEntry(digits, entry, "link_failed");
      };
      let outcome;
      try {
        outcome = await obtainCode(supervisor, accountId, digits, authz);
      } catch (e) {
        const reason = String(e?.message || "");
        await discard();
        await audit({ chatId, actor: actor.actorLabel, action: "install_blocked", digits, accountId, result: reason.slice(0, 40) || "error" });
        if (reason === "security_code_required") return reply("🔐 الرقم ده محمي. اكتب الأمر ومعاه الكود الأمني اليومي:\n`تنصيب <الرقم> <الكود>`");
        if (reason === "security_code_rejected") return reply("❌ الكود الأمني غير صحيح أو منتهي.");
        if (reason === "too_many_attempts") return reply("⏳ محاولات كتير غلط. استنى كام دقيقة وجرّب تاني.");
        if (reason === "number_in_use") return reply("🚫 الرقم ده مستخدم بالفعل في بوت تاني.");
        if (reason === "protected_number" || reason === "not_authorized" || reason === "authorization_revoked") return reply(MSG.PROTECTED_INSTALL);
        throw e;
      }
      if (outcome.state === "connected") {
        await markLinked(digits, loadState().pending[digits]);
        return reply(`✅ الرقم +${digits} متصل بالفعل.`);
      }
      if (outcome.state === "failed") {
        await discard();
        await audit({ chatId, actor: actor.actorLabel, action: "link_failed", digits, accountId, result: "pairing_failed" });
        return reply("❌ طلب الربط فشل. اطلب من المطور كود جديد.");
      }
      if (outcome.state === "timeout") await discard();
      if (outcome.state === "timeout") return reply("⌛ البوت اتأخر في الرد. جرّب بعد شوية.");

      const entryNow = await updateState((state) => {
        const e = state.pending[digits];
        if (!e || (e.phase || "awaiting_link") !== "awaiting_link") return e ? { ...e } : null;
        setPending(state, digits, {}, limits);
        return { ...state.pending[digits] };
      });
      const ttlLine = entryNow && Number.isFinite(limits.ttlMs) && entryNow.phase === "awaiting_link" ? `\n⏳ لازم يتربط ${remainingText(entryNow)} وإلا التنصيب بيتحذف تلقائي.` : "";
      const shownNumber = guided && inGroup ? `${digits.slice(0, 4)}****${digits.slice(-3)}` : digits;
      const body = codeText(shownNumber, outcome.code) + ttlLine;
      const sentCode =
        (sendCode && (await sendCode({ sock, msg, code: outcome.code, body }).catch(() => false))) ||
        (guided && inGroup ? Boolean(await reply(body)) || true : await sendCredentials(sock, codeTarget, body));
      await audit({ chatId, actor: actor.actorLabel, action: "code", digits, accountId, result: sentCode ? "success" : "delivery_failed" });
      if (!sentCode) await discard();
      if (!sentCode) return reply("⚠️ كود الربط اتعمل بس معرفتش أبعته في الخاص. افتح محادثة خاصة مع البوت واطلب كود جديد من المطور.");
      if (codeTarget !== chatId) await reply("📩 اتبعتلك كود الربط في الخاص.");
      watchConnection({
        supervisor,
        accountId,
        digits,
        entry: entryNow || { chatId, requesterLabel: actor.actorLabel },
        send: (text) => sock.sendMessage(chatId, { text }),
      });
    } catch (e) {
      await audit({ chatId, actor: actor.actorLabel, action: action || "install", digits, result: "failed", details: { code: e?.code || e?.name } });
      log("error", "execute_failed", { action: action || "install", code: e?.code || e?.name });
      return reply(`❌ فشل التنصيب: ${describeError(e)}`);
    }
  }

  /** Sends to a verified private chat and reports whether the send really succeeded. Refuses group ids outright. */
  async function sendCredentials(sock, jid, text) {
    if (!isSafeCredentialTarget(jid)) return false;
    try {
      const res = await sock.sendMessage(jid, { text });
      return res !== false && res !== null; // Baileys throws on failure; a falsy/null result is also treated as not delivered
    } catch {
      return false;
    }
  }

  return { execute, sweep, _watching: watching, _loadState: loadState };
}

function credentialsText({ url, username, password, reset = false, ttlMs = null }) {
  const lines = [
    reset ? "🔐 *باسورد جديد للوحة التحكم*" : "🌐 *حساب لوحة التحكم*",
    "",
    `🔗 الرابط: ${url}`,
    `👤 اسم المستخدم: ${username}`,
    `🔑 كلمة السر: ${password}`,
    "",
    "⚠️ *غيّر كلمة السر بعد أول دخول* (من صفحة الحساب ← تغيير كلمة السر).",
    "ومتشاركش الرسالة دي مع حد غير صاحب الحساب.",
  ];
  if (!reset && Number.isFinite(ttlMs)) lines.push("", `⏳ لازم الرقم يتربط خلال ${minutesText(ttlMs)} وإلا الحساب ده بيتحذف تلقائي.`);
  return lines.join("\n");
}

function codeText(digits, code) {
  return [
    `🔑 *كود الربط* للرقم +${digits}`,
    "",
    `*${formatCode(code)}*`,
    "",
    "على الرقم ده: واتساب ← الأجهزة المرتبطة ← ربط جهاز ← «الربط برقم الهاتف بدلًا من ذلك» وادخل الكود.",
    "⏳ الكود صلاحيته قصيرة. لو خلص اكتب: {prefix}تنصيب <رقمك> كود",
  ].join("\n");
}

async function confirmWithButtons({ sock, msg, digits, run }) {
  const { openView } = await import("../../core/buttons/view.js");
  const once = (fn) => ({ t: "run", fn: async ({ session, engine }) => { await engine.closeSession(sock, session); await fn(); } });
  return openView({
    sock,
    msg,
    build: async () => ({
      title: "🧰 تأكيد التنصيب",
      body: `هيتنصب بوت للرقم *+${digits}*`,
      buttons: [
        { label: "✅ تأكيد", action: once(run) },
        { label: "✖ إلغاء", action: once(() => sock.sendMessage(msg.key.remoteJid, { text: "✅ تم الإلغاء، مفيش حاجة اتعملت." })) },
      ],
    }),
  }).catch(() => false);
}

async function sendCodeCard({ sock, msg, code, body }) {
  const { openView } = await import("../../core/buttons/view.js");
  return openView({ sock, msg, build: async () => ({ body, copy: { label: "📋 نسخ كود الربط", code }, nav: { close: true } }) });
}

const registry = createNumberGuard();
const instance = createInstallCommand({ guided: true, askConfirm: confirmWithButtons, sendCode: sendCodeCard, lookupNumber: (digits) => registry.lookup(digits) });

// The scheduled sweeper runs in the main bot's process only (the command itself works in every bot).
const sweeperAllowed = process.env.ASTA_INSTALL_SWEEPER !== "off" && getAccountId("default") === "default";

if (sweeperAllowed) {
  if (globalThis[SWEEPER_KEY]) clearInterval(globalThis[SWEEPER_KEY]);
  const interval = Math.max(5000, Number(process.env.INSTALL_SWEEP_INTERVAL_SEC) * 1000 || 30_000);
  const timer = setInterval(() => {
    instance.sweep().catch((e) => console.warn("[install] sweep failed", e?.code || e?.name || "error"));
  }, interval);
  if (typeof timer.unref === "function") timer.unref();
  globalThis[SWEEPER_KEY] = timer;
  const first = setTimeout(() => {
    instance.sweep().catch(() => {});
  }, 8000);
  if (typeof first.unref === "function") first.unref();
}

export const { execute, sweep } = instance;

export default { AstaPlugin, execute };
