

let CSRF_TOKEN = null;
let CURRENT_USER = null;
let CURRENT_ROLE = null;
let CURRENT_ROLE_LABEL = null;
let CURRENT_PERMISSIONS = [];
let CURRENT_IS_PRIMARY_OWNER = false;

function can(permission) {
    return CURRENT_PERMISSIONS.includes(permission);
}

const ACCOUNT_STORAGE_KEY = "asta.account";
const ACCOUNT_ID_RE = /^[a-zA-Z0-9_-]{3,64}$/;
const ACCOUNT_SCOPED_API = /^\/api\/(status|stats|stats\/advanced|plugins(\/[a-z]+)?|logs|health|watchdog|alerts|system\/restart|backups|backups\/restore|recovery)(\?|$)/;

function getSelectedAccount() {
    try {
        const fromUrl = new URLSearchParams(window.location.search).get("account");
        if (fromUrl && ACCOUNT_ID_RE.test(fromUrl)) {
            localStorage.setItem(ACCOUNT_STORAGE_KEY, fromUrl);
            return fromUrl;
        }
        const stored = localStorage.getItem(ACCOUNT_STORAGE_KEY);
        return stored && ACCOUNT_ID_RE.test(stored) ? stored : null;
    } catch (e) {
        return null;
    }
}

function selectAccount(id, href) {
    try {
        if (id) localStorage.setItem(ACCOUNT_STORAGE_KEY, id);
        else localStorage.removeItem(ACCOUNT_STORAGE_KEY);
    } catch (e) {  }

    window.location.href = href || window.location.pathname;
}

function withAccount(path) {
    if (!ACCOUNT_SCOPED_API.test(path) || /[?&]account=/.test(path)) return path;
    const id = getSelectedAccount();
    if (!id) return path;
    return path + (path.includes("?") ? "&" : "?") + "account=" + encodeURIComponent(id);
}

const apiInflight = new Map();
const apiRecent = new Map();
const API_REUSE_MS = 1500;

function api(path, options = {}) {
    const isGet = !options.method || options.method === "GET";
    if (!isGet) {
        apiRecent.clear();
        return apiRequest(path, options);
    }
    const key = withAccount(path);
    const recent = apiRecent.get(key);
    if (recent && Date.now() - recent.at < API_REUSE_MS) return Promise.resolve(recent.data);
    if (apiInflight.has(key)) return apiInflight.get(key);
    const pending = apiRequest(path, options).then((data) => {
        apiRecent.set(key, { at: Date.now(), data });
        return data;
    }).finally(() => { apiInflight.delete(key); });
    apiInflight.set(key, pending);
    return pending;
}

async function apiRequest(path, options = {}) {
    const opts = {
        method: options.method || "GET",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
    };
    if (options.method && options.method !== "GET" && CSRF_TOKEN) {
        opts.headers["X-CSRF-Token"] = CSRF_TOKEN;
    }
    if (options.body) opts.body = JSON.stringify(options.body);

    let res;
    try {
        res = await fetch(withAccount(path), opts);
    } catch (networkErr) {

        const err = new Error("Cannot reach the Dashboard server.");
        err.offline = true;
        throw err;
    }
    if (res.status === 401) {
        const here = window.location.pathname;
        window.location.href = here && here !== "/" && here !== "/login" ? "/login?next=" + encodeURIComponent(here) : "/login";
        throw new Error("Unauthorized");
    }
    const data = await res.json().catch(() => ({}));

    if (res.status === 404 && data.error === "Account not found" && getSelectedAccount() && ACCOUNT_SCOPED_API.test(path)) {
        try { localStorage.removeItem(ACCOUNT_STORAGE_KEY); } catch (e) {  }
        window.location.href = window.location.pathname;
    }
    if (!res.ok) {

        if (res.status === 409 && data.error === "Account offline") throw new Error(t("accountOfflineMsg"));
        throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
}

async function requireAuth() {
    let me = null;
    let lastError = null;
    for (let attempt = 0; attempt < 3 && !me; attempt++) {
        try {
            me = await api("/api/auth/me");
        } catch (e) {
            if (e.message === "Unauthorized") throw e;
            lastError = e;
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
        }
    }
    if (!me) {
        showAuthCheckFailed();
        throw lastError || new Error("Auth check failed");
    }
    CSRF_TOKEN = me.csrfToken;
    CURRENT_USER = me.username;
    CURRENT_ROLE = me.role;
    CURRENT_ROLE_LABEL = me.roleLabel;
    CURRENT_PERMISSIONS = me.permissions || [];
    CURRENT_IS_PRIMARY_OWNER = Boolean(me.isPrimaryOwner);
    if (CURRENT_ROLE === "pending" && window.location.pathname !== "/account") {
        window.location.href = "/account";
        throw new Error("Pending approval");
    }
    return me;
}

function showAuthCheckFailed() {
    document.body.innerHTML = `<div class="state-box" style="margin:15vh auto;max-width:420px;text-align:center;">
        <div class="state-msg">${escapeHtml(t("authCheckFailed"))}</div>
        <button class="primary" type="button" id="authRetryBtn">${escapeHtml(t("authRetry"))}</button>
    </div>`;
    document.getElementById("authRetryBtn").addEventListener("click", () => window.location.reload());
}

async function logout() {
    try {
        await api("/api/auth/logout", { method: "POST" });
    } catch (e) {

    }
    window.location.href = "/login";
}

function escapeHtml(str) {
    return String(str ?? "").replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
}

function fmtUptime(seconds) {
    if (seconds == null || Number.isNaN(seconds)) return "-";
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (d > 0) return `${d}d ${h}h ${m}m ${s}s`;
    if (h > 0) return `${h}h ${m}m ${s}s`;
    return `${m}m ${s}s`;
}
function fmtBytes(bytes) {
    if (!bytes) return "0 MB";
    return (bytes / 1024 / 1024).toFixed(1) + " MB";
}
function fmtWhen(iso) {
    if (!iso) return "-";
    try { return new Date(iso).toLocaleString(uiLocale()); } catch (e) { return String(iso); }
}

// Fix G - dates, the hero clock and relative times were rendered in the
// browser's own locale, so Arabic pages showed English month names and AM/PM.
function uiLocale() {
    return (window.AstaI18n && window.AstaI18n.get && window.AstaI18n.get() === "en") ? "en-GB" : "ar-EG";
}
function fmtClock(date) {
    const d = date instanceof Date ? date : new Date(date || Date.now());
    try { return d.toLocaleTimeString(uiLocale(), { hour: "2-digit", minute: "2-digit" }); } catch (e) { return d.toTimeString().slice(0, 5); }
}
function fmtRelative(iso) {
    if (!iso) return "-";
    const stamp = new Date(iso).getTime();
    if (Number.isNaN(stamp)) return String(iso);
    const diff = Date.now() - stamp;
    const plural = (key, n) => window.AstaI18n && window.AstaI18n.t ? String(t(key)).replace("{n}", String(n)) : String(n);
    if (diff < 5000) return plural("relJustNow", 0);
    if (diff < 60000) return plural("relSeconds", Math.floor(diff / 1000));
    if (diff < 3600000) return plural("relMinutes", Math.floor(diff / 60000));
    if (diff < 86400000) return plural("relHours", Math.floor(diff / 3600000));
    return plural("relDays", Math.floor(diff / 86400000));
}

const ACCOUNT_STATUS_LABEL_KEY = {
    offline: "acctsStatusOffline", starting: "acctsStatusStarting", pairing: "acctsStatusPairing",
    connecting: "acctsStatusConnecting", connected: "acctsStatusConnected", reconnecting: "acctsStatusReconnecting",
    stopping: "acctsStatusStopping", failed: "acctsStatusFailed", logged_out: "acctsStatusLoggedOut",
};
function accountStatusLabel(status) {
    const key = ACCOUNT_STATUS_LABEL_KEY[status || "offline"];
    return key ? t(key) : String(status || "-");
}
const HEALTH_LABEL_KEY = { healthy: "healthHealthy", recovering: "healthRecovering", degraded: "healthDegraded", down: "healthDown", stopped: "healthStopped" };
function healthLabel(h) {
    const key = HEALTH_LABEL_KEY[h];
    return key ? t(key) : t("healthUnknown");
}
const PROCESS_LABEL_KEY = { running: "procRunning", stopped: "procStopped", starting: "procStarting", stopping: "procStopping", failed: "procFailed" };
function processLabel(p) {
    const key = PROCESS_LABEL_KEY[p];
    return key ? t(key) : String(p || "-");
}
const CONN_LABEL_KEY = {
    connected: "acctsStatusConnected", connecting: "acctsStatusConnecting", reconnecting: "acctsStatusReconnecting",
    pairing: "acctsStatusPairing", logged_out: "acctsStatusLoggedOut", disconnected: "acctsStatusOffline",
};
function connectionLabel(c) {
    const key = CONN_LABEL_KEY[c];
    return key ? t(key) : String(c || "-");
}

// Fix H - accounts with no identity name used to render as acc_1df48ea01673.
// Derive a human label from what the account does have (owner, masked phone)
// and fall back to a stable ordinal, with the raw id kept as a subtitle.
function accountDisplayName(acc, index) {
    if (!acc) return "";
    const named = acc.identity && acc.identity.name ? String(acc.identity.name).trim() : "";
    if (named) return named;
    const owner = acc.owner && acc.owner.username ? acc.owner.username : "";
    if (owner) return String(t("acctsNameFromOwner")).replace("{u}", owner);
    const phone = acc.worker && acc.worker.pairing && acc.worker.pairing.phoneNumberMasked ? acc.worker.pairing.phoneNumberMasked : "";
    if (phone) return String(t("acctsNameFromPhone")).replace("{p}", phone);
    if (acc.accountId === "default") return t("acctsNameSystem");
    const n = Number.isFinite(index) ? index + 1 : 0;
    return String(t("acctsNameUnnamed")).replace("{n}", n ? String(n) : "?");
}
function fmtNum(n) {
    if (n == null || Number.isNaN(n)) return "0";
    return Number(n).toLocaleString();
}
function initials(name) {
    return String(name || "?").trim().slice(0, 2).toUpperCase();
}

function withPreservedScroll(apply) {
    const y = window.scrollY;
    apply();
    requestAnimationFrame(() => window.scrollTo(0, y));
}

function loadingState(message) {
    return `<div class="state-box">
        <div class="spinner"></div>
        <div class="state-msg">${escapeHtml(message || t("loading"))}</div>
    </div>`;
}
function skeletonGrid(count = 8) {
    return `<div class="grid">${Array.from({ length: count }).map(() => `<div class="skeleton skeleton-card"></div>`).join("")}</div>`;
}
function emptyState(title, message, icon) {
    return `<div class="state-box">
        <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">${icon || '<path d="M3 3v18h18M7 15l3.5-4.5 3 3L19 8" stroke-linecap="round" stroke-linejoin="round"/>'}</svg>
        <div class="state-title">${escapeHtml(title || t("nothingHereYet"))}</div>
        ${message ? `<div class="state-msg">${escapeHtml(message)}</div>` : ""}
    </div>`;
}
function errorState(message) {
    return `<div class="state-box error">
        <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01" stroke-linecap="round"/></svg>
        <div class="state-title">${escapeHtml(t("somethingWentWrong"))}</div>
        <div class="state-msg">${escapeHtml(message || t("pleaseTryAgain"))}</div>
    </div>`;
}
function offlineState(message) {
    return `<div class="state-box offline">
        <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M1 9l2 2c4.97-4.97 13.03-4.97 18 0l2-2C16.93 2.93 7.08 2.93 1 9z"/><path d="M5 13l2 2a8.5 8.5 0 0110 0l2-2a11.5 11.5 0 00-14 0z"/><path d="M9 17l2 2a3.5 3.5 0 012 0l2-2a6.5 6.5 0 00-6 0z"/><path d="M2 2l20 20" stroke-linecap="round"/></svg>
        <div class="state-title">${escapeHtml(t("botOffline"))}</div>
        <div class="state-msg">${escapeHtml(message || t("sectionNeedsBotConnected"))}</div>
    </div>`;
}

// Fix G - raw audit ids ("account_start"), raw results ("success") and the
// server's English role labels were leaking into Arabic pages.
function auditActionLabel(action) {
    const raw = String(action || "");
    if (!raw) return "-";
    const key = "auditAction_" + raw;
    const translated = t(key);
    if (translated !== key) return translated;
    return raw.replace(/_/g, " ");
}
function auditResultLabel(result) {
    const raw = String(result || "");
    if (!raw) return "-";
    const key = "auditResult_" + raw;
    const translated = t(key);
    return translated === key ? raw : translated;
}
function roleNameLabel(role) {
    const key = "role_" + String(role || "");
    const translated = t(key);
    if (translated !== key) return translated;
    const raw = String(role || "");
    return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : "-";
}

function icon(name, cls = "ic") {
    return window.AstaIcons ? window.AstaIcons.svg(name, cls) : "";
}

function t(key) {
    return (window.AstaI18n && window.AstaI18n.t(key)) || key;
}

function debounce(fn, ms = 250) {
    let timer = null;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), ms);
    };
}

function breadcrumbsHtml(activePath, title) {
    const group = NAV_GROUPS.find((g) => g.links.some(([href]) => href === activePath));
    const parts = [`<a href="/">${escapeHtml(t("brandName"))}</a>`];
    if (activePath !== "/") {
        if (group) parts.push(`<span>${escapeHtml(t(group.labelKey))}</span>`);
        parts.push(`<span class="current">${escapeHtml(title)}</span>`);
    } else {
        parts.push(`<span class="current">${escapeHtml(title)}</span>`);
    }
    return `<nav class="breadcrumbs" aria-label="${escapeHtml(t("breadcrumbLabel"))}">${parts.join('<span class="sep" aria-hidden="true">›</span>')}</nav>`;
}

function toast(message, type = "info", ms = 4200) {
    let stack = document.getElementById("toastStack");
    if (!stack) {
        stack = document.createElement("div");
        stack.id = "toastStack";
        stack.className = "toast-stack";
        stack.setAttribute("role", "status");
        stack.setAttribute("aria-live", "polite");
        document.body.appendChild(stack);
    }
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    const msg = document.createElement("div");
    msg.className = "toast-msg";
    msg.textContent = String(message ?? "");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "toast-close";
    close.setAttribute("aria-label", t("close"));
    close.textContent = "×";
    const remove = () => { if (el.parentNode) el.parentNode.removeChild(el); };
    close.addEventListener("click", remove);
    el.append(msg, close);
    stack.appendChild(el);
    while (stack.children.length > 4) stack.removeChild(stack.firstChild);
    if (ms > 0) setTimeout(remove, ms);
    return remove;
}

function openDialog({ title, bodyHtml = "", actions = [], onClose } = {}) {
    const previouslyFocused = document.activeElement;
    const overlay = document.createElement("div");
    overlay.className = "dlg-overlay";
    overlay.innerHTML = `<div class="dlg" role="dialog" aria-modal="true" aria-labelledby="modalTitle">
        <div class="dlg-head"><h3 id="modalTitle"></h3><button type="button" class="dlg-x" aria-label="${escapeHtml(t("close"))}">×</button></div>
        <div class="dlg-body">${bodyHtml}</div>
        <div class="dlg-foot"></div>
    </div>`;
    overlay.querySelector("#modalTitle").textContent = title || "";
    const foot = overlay.querySelector(".dlg-foot");
    const close = (result) => {
        document.removeEventListener("keydown", onKey, true);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus();
        if (onClose) onClose(result);
    };
    actions.forEach((a) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = a.kind || "secondary";
        b.textContent = a.label;
        b.addEventListener("click", () => { if (a.onClick) a.onClick(close, overlay); else close(a.value); });
        foot.appendChild(b);
    });
    function onKey(e) {
        if (e.key === "Escape") { e.stopPropagation(); close(undefined); return; }
        if (e.key !== "Tab") return;
        const f = overlay.querySelectorAll("button, input, select, textarea, a[href]");
        if (!f.length) return;
        const first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    document.addEventListener("keydown", onKey, true);
    overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(undefined); });
    overlay.querySelector(".dlg-x").addEventListener("click", () => close(undefined));
    document.body.appendChild(overlay);
    const focusTarget = overlay.querySelector("input, select, textarea") || foot.querySelector("button");
    if (focusTarget) focusTarget.focus();
    return { close, element: overlay };
}

function confirmDialog({ title, message, confirmText, cancelText, danger = false } = {}) {
    return new Promise((resolve) => {
        const body = document.createElement("div");
        body.textContent = message || "";
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        openDialog({
            title: title || t("confirmTitle"),
            bodyHtml: `<p style="margin:0;">${escapeHtml(message || "")}</p>`,
            actions: [
                { label: cancelText || t("cancel"), kind: "secondary", onClick: (close) => { done(false); close(false); } },
                { label: confirmText || t("confirm"), kind: danger ? "danger" : "primary", onClick: (close) => { done(true); close(true); } },
            ],
            onClose: () => done(false),
        });
    });
}

function promptDialog({ title, label, value = "", type = "text", confirmText, cancelText } = {}) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        const modal = openDialog({
            title: title || "",
            bodyHtml: `${label ? `<label for="promptField">${escapeHtml(label)}</label>` : ""}<input id="promptField" type="${type === "password" ? "password" : "text"}" autocomplete="off">`,
            actions: [
                { label: cancelText || t("cancel"), kind: "secondary", onClick: (close) => { done(null); close(null); } },
                { label: confirmText || t("confirm"), kind: "primary", onClick: (close, overlay) => { done(overlay.querySelector("#promptField").value); close(true); } },
            ],
            onClose: () => done(null),
        });
        const field = modal.element.querySelector("#promptField");
        field.value = value;
        field.addEventListener("keydown", (e) => {
            if (e.key === "Enter") { e.preventDefault(); done(field.value); modal.close(true); }
        });
    });
}

function chooseDialog({ title, message, yesLabel, noLabel } = {}) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        openDialog({
            title: title || t("confirmTitle"),
            bodyHtml: `<p style="margin:0;">${escapeHtml(message || "")}</p>`,
            actions: [
                { label: t("cancel"), kind: "secondary", onClick: (close) => { done(null); close(null); } },
                { label: noLabel, kind: "secondary", onClick: (close) => { done(false); close(false); } },
                { label: yesLabel, kind: "primary", onClick: (close) => { done(true); close(true); } },
            ],
            onClose: () => done(null),
        });
    });
}

function skeletonRows(count = 5) {
    return `<div class="card">${Array.from({ length: count }).map((_, i) => `<div class="skeleton-line ${i % 3 === 1 ? "w-60" : i % 3 === 2 ? "w-40" : ""}"></div>`).join("")}</div>`;
}

function actionState(title, message, actionLabel, actionId) {
    return `<div class="state-box">
        <div class="state-title">${escapeHtml(title)}</div>
        ${message ? `<div class="state-msg">${escapeHtml(message)}</div>` : ""}
        ${actionLabel ? `<div class="state-action"><button class="primary" type="button" id="${escapeHtml(actionId || "stateActionBtn")}">${escapeHtml(actionLabel)}</button></div>` : ""}
    </div>`;
}

function meterHtml(percent, tone) {
    const p = Math.max(0, Math.min(100, Number(percent) || 0));
    return `<div class="meter ${tone || ""}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p.toFixed(0)}"><span style="width:${p}%"></span></div>`;
}

function notAvailable() {
    return escapeHtml(t("notAvailable"));
}

if (window.AstaI18n && window.AstaI18n.extend) {
    window.AstaI18n.extend("ar", { navMyBot: "بوتي الشخصي", navReports: "البلاغات", navDevelopers: "المطورين", authCheckFailed: "تعذر الاتصال بلوحة التحكم. تأكد من الاتصال وجرّب تاني.", authRetry: "إعادة المحاولة" });
    window.AstaI18n.extend("en", { navMyBot: "My Bot", navReports: "Reports", navDevelopers: "Developers", authCheckFailed: "Could not reach the dashboard. Check the connection and try again.", authRetry: "Retry" });
}
const NAV_GROUPS = [
    { labelKey: "navMain", links: [
        ["/", "navOverview", "overview", null],
        ["/accounts", "navAccounts", "accounts", "accounts.view"],
        ["/health", "navHealth", "health", "stats.view"],
        ["/statistics", "navStatistics", "stats", "stats.view"],
        ["/plugins", "navPlugins", "plugins", "plugins.view"],
        ["/commands", "navCommands", "commands", "commands.manage"],
        ["/logs", "navLogs", "logs", "logs.view"],
        ["/controls", "navControls", "controls", "plugins.manage"],
        ["/settings", "navSettings", "settings", "settings.view"],
        ["/developers", "navDevelopers", "users", null],
        ["/my", "navMyBot", "bot", null],
    ]},
    { labelKey: "navAdminTools", links: [
        ["/alerts", "navAlerts", "alerts", "alerts.view"],
        ["/scheduler", "navScheduler", "scheduler", "scheduler.manage"],
        ["/backups", "navBackups", "backups", "backups.manage"],
        ["/audit", "navAudit", "audit", "audit.view"],
        ["/dev-center", "navDevCenter", "settings", "developers.manage"],
        ["/users", "navUsers", "users", "users.manage"],
        ["/reports", "navReports", "alerts", "users.manage"],
    ]},
    { labelKey: "navHelpGroup", links: [
        ["/kb", "navKb", "flag", null],
    ]},
    { labelKey: "navAccount", links: [
        ["/account", "navAccountSecurity", "account", null],
    ]},
];

let shellPollTimer = null;
let uptimeTickTimer = null;
let uptimeBase = null;
let lastNotificationId = 0;
let notifCache = [];
let notifUnread = 0;

const SIDEBAR_KEY = "asta-sidebar-collapsed";
let accountsCache = [];

function sidebarCollapsed() {
    try { return localStorage.getItem(SIDEBAR_KEY) === "1"; } catch (e) { return false; }
}

function botAvatarHtml(identity, size, label) {
    if (window.AstaBotAvatar) return window.AstaBotAvatar.html(identity, { size, label });
    return "";
}

function renderShell(activePath, title) {
    const navHtml = NAV_GROUPS.map((group) => {
        let links = group.links.filter(([, , , perm]) => !perm || can(perm));
        if (CURRENT_ROLE === "pending" && group.labelKey !== "navAccount") links = [];
        if (!links.length) return "";
        return `
        <div class="nav-group">
            <div class="nav-group-label">${escapeHtml(t(group.labelKey))}</div>
            ${links.map(([href, labelKey, iconName]) => `
                <a href="${href}" class="nav-link ${href === activePath ? "active" : ""}" data-tip="${escapeHtml(t(labelKey))}" ${href === activePath ? 'aria-current="page"' : ""}>
                    ${icon(iconName)}<span class="nav-label">${escapeHtml(t(labelKey))}</span>
                </a>`).join("")}
        </div>`;
    }).join("");

    document.body.innerHTML = `
    <div class="drawer-overlay" id="drawerOverlay"></div>
    <div class="layout ${sidebarCollapsed() ? "collapsed" : ""}" id="layout">
      <aside class="sidebar" id="sidebar">
        <div class="sidebar-head">
          <a class="brand" href="/">
            <div class="brand-mark">${icon("logo")}</div>
            <div class="brand-text">
              <div class="brand-name">${escapeHtml(t("brandName"))}</div>
              <div class="brand-sub">${escapeHtml(t("brandSub"))}</div>
            </div>
          </a>
          <button class="collapse-btn" id="collapseBtn" type="button" aria-label="${escapeHtml(t("collapseMenu"))}" title="${escapeHtml(t("collapseMenu"))}">${icon("chevronRight")}</button>
        </div>
        <a class="sidebar-bot" id="sidebarBot" href="/accounts" style="display:none">
          <span id="sidebarBotAvatar"></span>
          <span class="sb-text"><span class="sb-name" id="sidebarBotName" style="display:block"></span><span class="sb-sub"><span class="sb-dot" id="sidebarBotDot"></span><span id="sidebarBotStatus"></span></span></span>
        </a>
        <div class="sidebar-scroll">${navHtml}</div>
        <div class="sidebar-user">
          <div class="user-mini">
            <span class="avatar" id="sidebarUserAvatar">?</span>
            <span class="um-text"><div class="um-name" id="sidebarUserName">…</div><div class="um-role" id="sidebarUserRole"></div></span>
          </div>
        </div>
      </aside>
      <div class="main">
        <div class="offline-banner" id="offlineBanner">
          ${icon("alerts", "ic")}<span>${escapeHtml(t("offlineBanner"))}</span>
        </div>
        <div class="topbar">
          <div class="topbar-left">
            <button class="hamburger" id="hamburgerBtn" type="button" aria-label="${escapeHtml(t('toggleMenu'))}">${icon("menu")}</button>
            <div class="page-meta">
              ${breadcrumbsHtml(activePath, title)}
              <div class="page-title">${escapeHtml(title)}</div>
            </div>
          </div>
          <div class="topbar-right">
            <select class="account-select" id="accountSwitcher" title="${escapeHtml(t("accountSwitcherLabel"))}" style="display:none"></select>
            <div class="status-pill" id="statusPill" title="${escapeHtml(t('botConnectionStatus'))}">
              <span class="status-dot" id="statusDot"></span>
              <span id="statusText">${escapeHtml(t("checking"))}</span>
            </div>
            <div class="chip" id="uptimeChip">${icon("uptime", "ic")}<span id="uptimeText">–</span></div>
            <div class="chip" id="connChip">${icon("link", "ic")}<span id="connText">–</span></div>
            <button class="icon-btn" id="themeToggleBtn" type="button" title="${escapeHtml(t("themeToggle"))}" aria-label="${escapeHtml(t("themeToggle"))}">${window.AstaTheme && window.AstaTheme.get() === "light" ? icon("moon") : icon("sun")}</button>
            <button class="icon-btn" id="langToggleBtn" type="button" title="${escapeHtml(t("langToggle"))}">${window.AstaI18n && window.AstaI18n.get() === "ar" ? "EN" : "AR"}</button>
            <div class="dropdown-wrap">
              <button class="icon-btn" id="notifBtn" type="button" title="${escapeHtml(t("notifications"))}" aria-label="${escapeHtml(t("notifications"))}">
                ${icon("bell")}
                <span class="dot-badge" id="notifBadge" style="display:none">0</span>
              </button>
              <div class="dropdown" id="notifDropdown">
                <div class="dropdown-head"><span>${escapeHtml(t("notifications"))}</span></div>
                <div id="notifList"><div class="dropdown-empty">${escapeHtml(t("loading"))}</div></div>
              </div>
            </div>
            <div class="dropdown-wrap">
              <button class="user-btn" id="userBtn" type="button">
                <span class="avatar" id="userAvatar">?</span>
                <span id="userName">…</span>
              </button>
              <div class="dropdown" id="userDropdown" style="width:260px;">
                <div class="user-menu-head">
                  <span class="avatar" id="userMenuAvatar" style="width:40px;height:40px;font-size:14px;">?</span>
                  <div style="min-width:0;">
                    <div style="font-weight:800;" id="userDropdownName">…</div>
                    <div style="margin-top:4px;"><span class="badge info" id="userRoleBadge">…</span></div>
                  </div>
                </div>
                <a class="dropdown-link" href="/account">${icon("account")}<span>${escapeHtml(t("navAccountSecurity"))}</span></a>
                <div class="dropdown-foot">
                  <button class="secondary" id="logoutBtn" type="button">${icon("logout", "ic")}${escapeHtml(t("logout"))}</button>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="content" id="content"></div>
      </div>
    </div>`;

    document.getElementById("logoutBtn").addEventListener("click", logout);
    document.getElementById("themeToggleBtn").addEventListener("click", () => {
        const next = window.AstaTheme.toggle();
        document.getElementById("themeToggleBtn").innerHTML = next === "light" ? icon("moon") : icon("sun");
    });
    document.getElementById("langToggleBtn").addEventListener("click", () => {
        window.AstaI18n.toggle();
        window.location.reload();
    });

    const layout = document.getElementById("layout");
    const sidebar = document.getElementById("sidebar");
    const overlay = document.getElementById("drawerOverlay");
    const collapseBtn = document.getElementById("collapseBtn");
    const syncCollapse = () => {
        const on = layout.classList.contains("collapsed");
        collapseBtn.setAttribute("aria-pressed", on ? "true" : "false");
        const text = t(on ? "expandMenu" : "collapseMenu");
        collapseBtn.setAttribute("aria-label", text);
        collapseBtn.title = text;
    };
    collapseBtn.addEventListener("click", () => {
        const on = layout.classList.toggle("collapsed");
        try { localStorage.setItem(SIDEBAR_KEY, on ? "1" : "0"); } catch (e) {  }
        syncCollapse();
    });
    syncCollapse();
    const openDrawer = () => { sidebar.classList.add("open"); overlay.classList.add("show"); };
    const closeDrawer = () => { sidebar.classList.remove("open"); overlay.classList.remove("show"); };
    document.getElementById("hamburgerBtn").addEventListener("click", openDrawer);
    overlay.addEventListener("click", closeDrawer);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });
    const desktopQuery = window.matchMedia ? window.matchMedia("(min-width: 981px)") : null;
    if (desktopQuery) {
        const onChange = (ev) => { if (ev.matches) closeDrawer(); };
        if (desktopQuery.addEventListener) desktopQuery.addEventListener("change", onChange);
        else if (desktopQuery.addListener) desktopQuery.addListener(onChange);
        if (desktopQuery.matches) closeDrawer();
    }
    window.addEventListener("pageshow", closeDrawer);
    sidebar.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("a.nav-link")) closeDrawer(); });

    wireDropdown("notifBtn", "notifDropdown");
    wireDropdown("userBtn", "userDropdown");
    // Fix #8 - the badge counted only the items that arrived in the last poll,
    // so it never went away and never added up. Opening the list marks the
    // notifications read (and remembers it for this user).
    const notifBtnEl = document.getElementById("notifBtn");
    if (notifBtnEl) notifBtnEl.addEventListener("click", () => markNotificationsRead());

    if (CURRENT_USER) {
        const label = roleNameLabel(CURRENT_ROLE) || CURRENT_ROLE_LABEL || "";
        document.getElementById("userName").textContent = CURRENT_USER;
        document.getElementById("userDropdownName").textContent = CURRENT_USER;
        document.getElementById("userAvatar").textContent = initials(CURRENT_USER);
        document.getElementById("userMenuAvatar").textContent = initials(CURRENT_USER);
        document.getElementById("sidebarUserAvatar").textContent = initials(CURRENT_USER);
        document.getElementById("sidebarUserName").textContent = CURRENT_USER;
        document.getElementById("sidebarUserRole").textContent = label;
        const roleBadge = document.getElementById("userRoleBadge");
        if (roleBadge) roleBadge.textContent = label;
    }

    startShellPoll();
    loadAccountSwitcher();
    return document.getElementById("content");
}

function renderSidebarBot(online) {
    const card = document.getElementById("sidebarBot");
    if (!card) return;
    const id = window.CURRENT_ACCOUNT_ID || getSelectedAccount();
    if (!id) return;
    const acct = accountsCache.find((a) => a.accountId === id);
    const identity = acct ? acct.identity : null;
    const name = (window.AstaBotAvatar ? window.AstaBotAvatar.displayName(identity, "") : "") || id;
    card.style.display = "";
    const avatarHost = document.getElementById("sidebarBotAvatar");
    if (avatarHost) avatarHost.innerHTML = botAvatarHtml(identity, 40, name);
    const nameEl = document.getElementById("sidebarBotName");
    if (nameEl) nameEl.textContent = name;
    const dot = document.getElementById("sidebarBotDot");
    const status = document.getElementById("sidebarBotStatus");
    if (online === undefined) return;
    if (dot) dot.className = "sb-dot " + (online ? "on" : "off");
    if (status) status.textContent = online ? t("online") : t("offline");
}

async function loadAccountSwitcher() {
    const sel = document.getElementById("accountSwitcher");
    if (!sel || !can("accounts.view")) return;
    try {
        const { accounts } = await api("/api/accounts");
        accountsCache = accounts || [];
        const ids = (accounts || []).map((a) => a.accountId).sort();
        if (ids.length === 0) return;
        const isUp = (id) => (accounts.find((a) => a.accountId === id)?.worker?.status) === "connected";
        let current = getSelectedAccount();
        if (!current || !ids.includes(current)) {
            current = (ids.includes("default") && isUp("default")) ? "default" : (ids.find(isUp) || (ids.includes("default") ? "default" : ids[0]));
            try { localStorage.setItem(ACCOUNT_STORAGE_KEY, current); } catch (e) {  }
        }
        window.CURRENT_ACCOUNT_ID = current;
        renderSidebarBot();
        if (ids.length < 2) return;
        sel.innerHTML = ids.map((id) => {
            const identity = accounts.find((a) => a.accountId === id)?.identity;
            const label = identity && identity.name ? `${identity.name} (${id})` : id;
            return `<option value="${escapeHtml(id)}" ${id === current ? "selected" : ""}>${escapeHtml(label)}</option>`;
        }).join("");
        sel.style.display = "";
        sel.addEventListener("change", () => selectAccount(sel.value));
    } catch (e) {  }
}

function wireDropdown(btnId, dropId) {
    const btn = document.getElementById(btnId);
    const drop = document.getElementById(dropId);
    btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const willOpen = !drop.classList.contains("open");
        document.querySelectorAll(".dropdown.open").forEach((d) => d.classList.remove("open"));
        if (willOpen) drop.classList.add("open");
    });
    document.addEventListener("click", () => drop.classList.remove("open"));
    drop.addEventListener("click", (e) => e.stopPropagation());
}

function notifReadStorageKey() {
    return "asta.notif.read." + (CURRENT_USER || "anon");
}
function storedNotifReadId() {
    try { return Number(localStorage.getItem(notifReadStorageKey())) || 0; } catch (e) { return 0; }
}
function paintNotifBadge() {
    const badge = document.getElementById("notifBadge");
    if (!badge) return;
    if (notifUnread > 0) {
        badge.style.display = "flex";
        badge.textContent = notifUnread > 9 ? "9+" : String(notifUnread);
        badge.setAttribute("aria-label", String(notifUnread));
    } else {
        badge.style.display = "none";
        badge.textContent = "0";
        badge.removeAttribute("aria-label");
    }
}
function setNotifUnread(n) {
    notifUnread = Math.max(0, Number(n) || 0);
    paintNotifBadge();
}
function markNotificationsRead() {
    setNotifUnread(0);
    try { localStorage.setItem(notifReadStorageKey(), String(lastNotificationId || Date.now())); } catch (e) { }
}

function renderNotifDropdown(items) {
    const list = document.getElementById("notifList");
    if (!list) return;
    if (!items || !items.length) {
        list.innerHTML = `<div class="dropdown-empty">${escapeHtml(t("noNotificationsYet"))}</div>`;
        return;
    }
    list.innerHTML = items.slice().reverse().slice(0, 12).map((n) => `
        <div class="dropdown-item">
            <div>${escapeHtml(n.text)}</div>
            <div class="when">${fmtRelative(n.createdAt)}</div>
        </div>`).join("");
}

function shellAccountLabel(accountId) {
    const id = accountId || window.CURRENT_ACCOUNT_ID || getSelectedAccount();
    if (!id) return t("notAvailable");
    const idx = accountsCache.findIndex((a) => a.accountId === id);
    const acc = idx >= 0 ? accountsCache[idx] : null;
    const name = acc ? accountDisplayName(acc, idx) : id;
    return String(t("ovAccountChip")).replace("{a}", name);
}

function applyStatusToShell(status, health) {

    if (status?.accountId) window.CURRENT_ACCOUNT_ID = status.accountId;

    const dot = document.getElementById("statusDot");
    const text = document.getElementById("statusText");
    const uptimeText = document.getElementById("uptimeText");
    const connText = document.getElementById("connText");
    const banner = document.getElementById("offlineBanner");
    if (!dot) return;

    const online = !!status?.online;
    dot.className = "status-dot " + (online ? "on" : "off");
    renderSidebarBot(online);
    text.textContent = online ? t("online") : t("offline");
    if (status && Number.isFinite(status.uptimeSeconds)) {
        uptimeBase = { seconds: status.uptimeSeconds, at: Date.now(), online };
        tickUptime();
    } else if (uptimeText && status) {
        uptimeBase = null;
        uptimeText.textContent = fmtUptime(status.uptimeSeconds);
    }
    if (connText) connText.textContent = shellAccountLabel(status && status.accountId);
    if (banner) {
        banner.classList.toggle("show", !online);

        const span = banner.querySelector("span");
        delete banner.dataset.unreachable;
        if (!online && span) {
            const id = status?.accountId || getSelectedAccount();
            span.textContent = t("accountOfflineBanner") + (id ? ` — ${id}` : "");
        }
    }
}

function showShellUnreachable(isUnreachable) {
    const banner = document.getElementById("offlineBanner");
    if (!banner) return;
    if (isUnreachable) {
        banner.classList.add("show");
        banner.querySelector("span").textContent = t("offlineBanner");
        banner.dataset.unreachable = "1";
    }
}

async function pollShell() {
    try {
        const [{ status }, healthRes, notifRes] = await Promise.all([
            api("/api/status"),
            api("/api/health").catch(() => ({ health: null })),
            api("/api/notifications" + (lastNotificationId ? `?since=${lastNotificationId}` : "")).catch(() => null),
        ]);
        applyStatusToShell(status, healthRes.health);

        if (notifRes) {
            if (lastNotificationId && notifRes.items && notifRes.items.length) {
                notifCache = [...notifCache, ...notifRes.items].slice(-50);
            } else if (!lastNotificationId) {
                notifCache = notifRes.items || [];
            }
            if (notifRes.latestId) lastNotificationId = notifRes.latestId;
            // The first poll returns the recent backlog: only items newer than
            // what this user already read count as unread.
            const seenId = storedNotifReadId();
            const fresh = (notifRes.items || []).filter((n) => !seenId || Number(n.id) > seenId).length;
            if (fresh > 0) setNotifUnread(notifUnread + fresh);
            renderNotifDropdown(notifCache);
        }
    } catch (e) {
        if (e.offline) showShellUnreachable(true);
    }
}

function tickUptime() {
    if (!uptimeBase) return;
    const seconds = uptimeBase.online ? uptimeBase.seconds + (Date.now() - uptimeBase.at) / 1000 : uptimeBase.seconds;
    const text = fmtUptime(seconds);
    const top = document.getElementById("uptimeText");
    if (top && top.textContent !== text) top.textContent = text;
    document.querySelectorAll("[data-uptime-live]").forEach((el) => {
        if (el.textContent !== text) el.textContent = text;
    });
}

function pollWhileVisible(fn, ms) {
    const timer = setInterval(() => { if (!document.hidden) fn(); }, ms);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) fn(); });
    return timer;
}

function startShellPoll() {
    if (shellPollTimer) clearInterval(shellPollTimer);
    if (uptimeTickTimer) clearInterval(uptimeTickTimer);
    pollShell();
    shellPollTimer = pollWhileVisible(pollShell, 5000);
    uptimeTickTimer = setInterval(() => { if (!document.hidden) tickUptime(); }, 1000);
}

