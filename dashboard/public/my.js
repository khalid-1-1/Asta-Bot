
(function () {
    "use strict";
    window.AstaI18n.extend("ar", {
        s_acctName: "اسم الحساب", s_navReport: "بلاغ", s_navHelp: "المشكلات وحلها", s_helpEmpty: "مفيش نتائج.", s_helpSearch: "ابحث عن مشكلة",
        s_navDevelopers: "المطورين", s_devIntro: "دول المطورين اللي شغالين على البوت. لو محتاج مساعدة أو عندك اقتراح تواصل معاهم.",
        s_devNone: "لسه مفيش مطورين مضافين.", s_devWhatsapp: "واتساب", s_devAlias: "الاسم المستعار", s_devCountry: "البلد",
        s_rptIntro: "لو واجهتك مشكلة في البوت اكتبها هنا وهتوصل للمطور مباشرة. لو في أمر معيّن مش شغال اكتب اسمه وإيه اللي حصل.",
        s_rptType: "النوع", s_rptTypeBug: "مشكلة في البوت", s_rptTypeOther: "رسالة أو اقتراح",
        s_rptMessage: "التفاصيل", s_rptContact: "وسيلة تواصل (مطلوبة)", s_rptSend: "إرسال",
        s_rptSent: "وصل بلاغك للمطور. رقم البلاغ:", s_rptShort: "اشرح المشكلة (5 حروف على الأقل)."
    });
    window.AstaI18n.extend("en", {
        s_acctName: "Account name", s_navReport: "Report", s_navHelp: "Problems & Solutions", s_helpEmpty: "No results.", s_helpSearch: "Search problems",
        s_navDevelopers: "Developers", s_devIntro: "These are the developers behind the bot. Contact them if you need help or have a suggestion.",
        s_devNone: "No developers listed yet.", s_devWhatsapp: "WhatsApp", s_devAlias: "Alias", s_devCountry: "Country",
        s_rptIntro: "If something is wrong with your bot, describe it here and it goes straight to the developer. If a specific command fails, include its name and what happened.",
        s_rptType: "Type", s_rptTypeBug: "Problem with the bot", s_rptTypeOther: "Message or suggestion",
        s_rptMessage: "Details", s_rptContact: "How to reach you (required)", s_rptSend: "Send",
        s_rptSent: "Your report reached the developer. Reference:", s_rptShort: "Describe the problem (at least 5 characters)."
    });
    var t = function (k) { return window.AstaI18n.t(k); };
    var app = document.getElementById("app");
    var CSRF = null, ME = null, timers = [];
    var PATH = (location.pathname.replace(/\/+$/, "") || "/my");

    function h(tag, props) {
        var el = document.createElement(tag);
        props = props || {};
        Object.keys(props).forEach(function (k) {
            if (k === "class") el.className = props[k];
            else if (k === "text") el.textContent = props[k];
            else if (k.indexOf("on") === 0) el.addEventListener(k.slice(2), props[k]);
            else if (props[k] !== false && props[k] != null) el.setAttribute(k, props[k]);
        });
        for (var i = 2; i < arguments.length; i++) {
            var kid = arguments[i];
            if (kid == null || kid === false) continue;
            el.appendChild(typeof kid === "string" ? document.createTextNode(kid) : kid);
        }
        return el;
    }

    var inflight = Object.create(null), recent = Object.create(null), RECENT_MS = 1500;
    async function api(path, opts) {
        opts = opts || {};
        var method = opts.method || "GET";
        if (method !== "GET") { recent = Object.create(null); return rawApi(path, opts); }
        var hit = recent[path];
        if (hit && Date.now() - hit.at < RECENT_MS) return hit.data;
        if (inflight[path]) return inflight[path];
        var pr = rawApi(path, opts).then(function (data) { recent[path] = { at: Date.now(), data: data }; return data; });
        inflight[path] = pr;
        var done = function () { if (inflight[path] === pr) delete inflight[path]; };
        pr.then(done, done);
        return pr;
    }
    async function rawApi(path, opts) {
        opts = opts || {};
        var init = { method: opts.method || "GET", headers: { "Content-Type": "application/json" }, credentials: "same-origin" };
        if (init.method !== "GET" && CSRF) init.headers["X-CSRF-Token"] = CSRF;
        if (opts.body) init.body = JSON.stringify(opts.body);
        var res;
        try { res = await fetch(path, init); } catch (e) { throw new Error(t("s_error")); }
        if (res.status === 401) { location.href = location.pathname && location.pathname !== "/login" ? "/login?next=" + encodeURIComponent(location.pathname) : "/login"; throw new Error("Unauthorized"); }
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok) { var err = new Error(data.error || t("s_error")); err.fields = data.fields; err.status = res.status; throw err; }
        return data;
    }

    function clearTimers() { timers.forEach(clearInterval); timers = []; }

    function poll(fn, ms, owner) {
        if (owner && !owner.isConnected) return;
        var id = setInterval(function () {
            if (owner && !owner.isConnected) { clearInterval(id); return; }
            if (!document.hidden) fn().catch(function () {});
        }, ms);
        timers.push(id);
    }
    function fmtWhen(iso) { if (!iso) return t("s_never"); try { return new Date(iso).toLocaleString(window.AstaI18n.get() === "ar" ? "ar-EG" : undefined); } catch (e) { return iso; } }
    function msg(el, text, cls) { el.textContent = text || ""; el.className = "my-msg" + (cls ? " " + cls : ""); }

    var CONN_CLASS = { connected: "ok", connecting: "warn", reconnecting: "warn", pairing: "warn", logged_out: "bad", disconnected: "" };
    function connBadge(bot) {
        var cs = bot.connectionStatus || "disconnected";
        return h("span", { class: "my-conn " + (CONN_CLASS[cs] || "") }, h("span", { class: "dot" }), t("s_" + cs));
    }
    function statusKey(v) { return "s_" + v; }

    var NAV_GROUPS = [
        ["s_navGroupBot", [["/my", "s_navHome", "home"], ["/my/bot", "s_navBot", "bot"], ["/my/identity", "s_navIdentity", "sparkles"], ["/my/whatsapp", "s_navWhatsapp", "phone"]]],
        ["s_navGroupTools", [["/my/plugins", "s_navPlugins", "plugins"], ["/my/stats", "s_navStats", "stats"], ["/my/logs", "s_navLogs", "logs"]]],
        ["s_navGroupAccount", [["/my/settings", "s_navSettings", "settings"], ["/my/account", "s_navAccount", "account"], ["/my/report", "s_navReport", "flag"], ["/my/help", "s_navHelp", "alerts"], ["/my/developers", "s_navDevelopers", "code"]]]
    ];
    var NAV = [];
    NAV_GROUPS.forEach(function (g) { g[1].forEach(function (n) { NAV.push(n); }); });
    var SIDEBAR_KEY = "asta-sidebar-collapsed";

    function esc(v) { return window.AstaBotAvatar.escape(v); }
    function icon(name) { return window.AstaIcons.svg(name, "ic"); }
    function initials(name) { return String(name || "?").trim().slice(0, 2).toUpperCase(); }

    var IDENT = null, BOT = null;
    function botName() { return window.AstaBotAvatar.displayName(IDENT, "") || t("brandName"); }
    function avatarHtml(size) { return window.AstaBotAvatar.html(IDENT, { size: size, label: botName() }); }

    function pageHead(title) {
        var chip = h("a", { href: "/my/identity", class: "bot-chip", title: t("s_navIdentity") });
        chip.innerHTML = avatarHtml(28) + "<span>" + esc(botName()) + "</span>";
        return h("div", { class: "page-head" }, h("h1", { text: title }), chip);
    }

    var shellEl = null, navEl = null, mainEl = null, layoutEl = null;
    function sidebarCollapsed() { try { return localStorage.getItem(SIDEBAR_KEY) === "1"; } catch (e) { return false; } }

    function paintShellBot() {
        if (!layoutEl) return;
        var av = layoutEl.querySelector("#sbAvatar"), nm = layoutEl.querySelector("#sbName"), dot = layoutEl.querySelector("#sbDot"), st = layoutEl.querySelector("#sbStatus");
        if (av) av.innerHTML = avatarHtml(40);
        if (nm) nm.textContent = botName();
        var cs = BOT ? (BOT.connectionStatus || "disconnected") : "";
        if (dot) dot.className = "sb-dot " + (cs === "connected" ? "on" : (cs === "logged_out" ? "off" : ""));
        if (st) st.textContent = BOT ? t("s_" + cs) : "";
        var pillDot = layoutEl.querySelector("#statusDot"), pillText = layoutEl.querySelector("#statusText");
        if (pillDot) pillDot.className = "status-dot " + (cs === "connected" ? "on" : (cs === "logged_out" ? "off" : ""));
        if (pillText) pillText.textContent = BOT ? t("s_" + cs) : "";
    }
    async function refreshShellBot() {
        try {
            var o = await api("/api/my/overview");
            IDENT = o.identity || IDENT; BOT = o.bot || BOT;
            paintShellBot();
        } catch (e) {  }
    }
    function setIdentity(next) {
        IDENT = next;
        paintShellBot();
        recent = Object.create(null);
    }

    function buildShell() {
        var navHtml = NAV_GROUPS.map(function (g) {
            return '<div class="nav-group"><div class="nav-group-label">' + esc(t(g[0])) + "</div>" + g[1].map(function (n) {
                return '<a href="' + n[0] + '" class="nav-link" data-path="' + n[0] + '" data-tip="' + esc(t(n[1])) + '">' + icon(n[2]) + '<span class="nav-label">' + esc(t(n[1])) + "</span></a>";
            }).join("") + "</div>";
        }).join("");
        var adminLink = ME && ME.role !== "user" ? '<div class="nav-group"><a href="/" class="nav-link" data-path="/" data-tip="' + esc(t("s_adminPanel")) + '">' + icon("overview") + '<span class="nav-label">' + esc(t("s_adminPanel")) + "</span></a></div>" : "";
        var light = window.AstaTheme && window.AstaTheme.get() === "light";
        var wrap = document.createElement("div");
        wrap.innerHTML =
            '<div class="drawer-overlay" id="drawerOverlay"></div>' +
            '<div class="layout' + (sidebarCollapsed() ? " collapsed" : "") + '" id="layout">' +
            '<aside class="sidebar" id="sidebar">' +
            '<div class="sidebar-head"><a class="brand" href="/my"><div class="brand-mark">' + icon("logo") + '</div><div class="brand-text"><div class="brand-name">' + esc(t("brandName")) + '</div><div class="brand-sub">' + esc(t("brandSub")) + "</div></div></a>" +
            '<button class="collapse-btn" id="collapseBtn" type="button">' + icon("chevronRight") + "</button></div>" +
            '<a class="sidebar-bot" href="/my/identity"><span id="sbAvatar"></span><span class="sb-text"><span class="sb-name" id="sbName" style="display:block"></span><span class="sb-sub"><span class="sb-dot" id="sbDot"></span><span id="sbStatus"></span></span></span></a>' +
            '<nav class="sidebar-scroll" id="myNav" aria-label="Main">' + navHtml + adminLink + "</nav>" +
            '<div class="sidebar-user"><div class="user-mini"><span class="avatar">' + esc(initials(ME && ME.username)) + '</span><span class="um-text"><div class="um-name">' + esc(ME ? ME.username : "") + "</div></span></div></div>" +
            "</aside>" +
            '<div class="main"><div class="topbar"><div class="topbar-left"><button class="hamburger" id="hamburgerBtn" type="button" aria-label="' + esc(t("toggleMenu")) + '">' + icon("menu") + '</button>' +
            '<div class="page-meta"><div class="breadcrumbs" id="crumbs"></div><div class="page-title" id="pageTitle"></div></div></div>' +
            '<div class="topbar-right"><div class="status-pill"><span class="status-dot" id="statusDot"></span><span id="statusText"></span></div>' +
            '<button class="icon-btn" id="themeBtn" type="button" title="' + esc(t("themeToggle")) + '" aria-label="' + esc(t("themeToggle")) + '">' + icon(light ? "moon" : "sun") + "</button>" +
            '<button class="icon-btn" id="langBtn" type="button" title="' + esc(t("langToggle")) + '">' + (window.AstaI18n.get() === "ar" ? "EN" : "AR") + "</button>" +
            '<button class="icon-btn" id="logoutBtn" type="button" title="' + esc(t("s_logout")) + '" aria-label="' + esc(t("s_logout")) + '">' + icon("logout") + "</button></div></div>" +
            '<div class="content" id="content"></div></div></div>';
        layoutEl = wrap.querySelector("#layout");
        navEl = wrap.querySelector("#myNav");
        var sidebar = wrap.querySelector("#sidebar"), overlay = wrap.querySelector("#drawerOverlay"), collapseBtn = wrap.querySelector("#collapseBtn");
        function syncCollapse() {
            var on = layoutEl.classList.contains("collapsed");
            collapseBtn.setAttribute("aria-pressed", on ? "true" : "false");
            var label = t(on ? "expandMenu" : "collapseMenu");
            collapseBtn.setAttribute("aria-label", label);
            collapseBtn.title = label;
        }
        collapseBtn.addEventListener("click", function () {
            var on = layoutEl.classList.toggle("collapsed");
            try { localStorage.setItem(SIDEBAR_KEY, on ? "1" : "0"); } catch (e) {  }
            syncCollapse();
        });
        syncCollapse();
        function closeDrawer() { sidebar.classList.remove("open"); overlay.classList.remove("show"); }
        wrap.querySelector("#hamburgerBtn").addEventListener("click", function () { sidebar.classList.add("open"); overlay.classList.add("show"); });
        overlay.addEventListener("click", closeDrawer);
        sidebar.addEventListener("click", function (e) { if (e.target.closest && e.target.closest("a.nav-link")) closeDrawer(); });
        document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeDrawer(); });
        wrap.querySelector("#themeBtn").addEventListener("click", function () {
            var next = window.AstaTheme.toggle();
            this.innerHTML = icon(next === "light" ? "moon" : "sun");
        });
        wrap.querySelector("#langBtn").addEventListener("click", function () { window.AstaI18n.toggle(); shellEl = null; render(); });
        wrap.querySelector("#logoutBtn").addEventListener("click", logout);
        mainEl = h("main", { class: "my-main" });
        wrap.querySelector("#content").appendChild(mainEl);
        shellEl = true;
        app.replaceChildren(overlay, layoutEl);
        paintShellBot();
    }
    function markActive() {
        var title = "";
        Array.prototype.forEach.call(navEl.querySelectorAll("a"), function (a) {
            if (a.getAttribute("data-path") === PATH) { a.classList.add("active"); a.setAttribute("aria-current", "page"); title = a.textContent; try { a.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (e) {  } }
            else { a.classList.remove("active"); a.removeAttribute("aria-current"); }
        });
        var pt = layoutEl.querySelector("#pageTitle"), cr = layoutEl.querySelector("#crumbs");
        if (pt) pt.textContent = title || t("brandName");
        if (cr) cr.innerHTML = '<a href="/my">' + esc(t("brandName")) + '</a><span class="sep">' + icon("chevronLeft") + '</span><span class="current">' + esc(title || "") + "</span>";
    }
    function shell(main) {
        if (!shellEl || !app.contains(mainEl)) buildShell();
        markActive();
        mainEl.replaceChildren(main);
        if (!main.firstChild) main.appendChild(loading());
        refreshShellBot();
    }
    async function logout() {
        try { await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin", headers: { "X-CSRF-Token": CSRF || "" } }); } catch (e) {  }
        location.href = "/login";
    }
    function loading() { return h("div", { class: "state-box" }, h("span", { class: "spinner" }), " " + t("s_loading")); }
    // Fix #10 - a 503 used to print the server's raw English sentence with no
    // way out. Anything the backend could not answer gets the page's own
    // language plus a retry that re-runs the current view.
    function errorBox(e) {
        var status = e && e.status ? Number(e.status) : 0;
        var backend = status >= 500 || (e && (e.code === "SUPERVISOR_UNAVAILABLE" || e.code === "WORKER_ERROR"));
        var text = backend ? t("s_unavailable") : (e && e.message ? e.message : t("s_error"));
        var box = h("div", { class: "my-panel my-danger" }, h("p", { text: text }));
        if (backend || status === 0) {
            var retry = h("button", { class: "primary", type: "button" }, t("s_retry"));
            retry.addEventListener("click", function () {
                var main = document.getElementById("app");
                if (main) main.replaceChildren(loading());
                render();
            });
            box.appendChild(h("div", { style: "margin-top:12px;" }, retry));
        }
        return box;
    }

    function statCard(iconName, tone, label, valueNode, sub) {
        var iw = h("span", { class: "icon-wrap" + (tone ? " " + tone : "") });
        iw.innerHTML = icon(iconName);
        return h("div", { class: "card stat-card" },
            h("div", { class: "top-row" }, h("div", { class: "label", text: label }), iw),
            h("div", { class: "value" }, valueNode),
            sub ? h("div", { class: "sub", text: sub }) : null);
    }
    function actionLink(href, iconName, label, primary) {
        var a = h("a", { href: href });
        var btn = h("button", { class: primary ? "primary" : "secondary", type: "button" });
        btn.innerHTML = icon(iconName) + "<span>" + esc(label) + "</span>";
        a.appendChild(btn);
        return a;
    }

    async function viewHome() {
        var main = h("div"); shell(main); main.appendChild(loading());
        var o = await api("/api/my/overview");
        IDENT = o.identity || IDENT; BOT = o.bot; paintShellBot();
        var bot = o.bot, s = o.settings || {};
        var pl = null;
        if (bot.running) { try { pl = (await api("/api/my/plugins")).summary; } catch (e) { pl = null; } }
        var cs = bot.connectionStatus || "disconnected";
        var heroAvatar = h("div", { class: "hero-avatar" });
        heroAvatar.innerHTML = avatarHtml(84);
        var actions = h("div", { class: "hero-actions" },
            !bot.linked && cs !== "connected" ? actionLink("/my/whatsapp", "phone", t("s_connectNow"), true) : actionLink("/my/bot", "bot", t("s_navBot"), true),
            actionLink("/my/identity", "sparkles", t("s_homeCustomize"), false));
        var heroText = h("div", { class: "hero-text" },
            h("h1", { text: t("s_homeWelcome") + " " + (o.profile.username || "") }),
            h("p", {}, botName() + " · ", connBadge(bot)),
            o.profile.accountName ? h("p", { class: "muted", style: "margin-top:6px;" }, t("s_acctName") + ": ", h("code", { dir: "ltr", style: "user-select:all;", text: o.profile.accountName })) : null);
        main.replaceChildren.apply(main, [
            h("section", { class: "hero" }, heroAvatar, heroText, actions),
            !bot.linked && cs !== "connected"
                ? h("div", { class: "my-panel" }, h("h2", { text: t("s_notLinkedTitle") }), h("p", { text: t("s_notLinkedText") }), actionLink("/my/whatsapp", "phone", t("s_connectNow"), true))
                : null,
            h("div", { class: "my-grid" },
                statCard("power", bot.running ? "success" : "danger", t("s_botStatus"), document.createTextNode(t(statusKey(bot.processStatus)))),
                statCard("wifi", cs === "connected" ? "success" : (cs === "logged_out" ? "danger" : "warning"), t("s_whatsappStatus"), connBadge(bot)),
                statCard("commands", "info", t("s_prefixLabel"), h("span", { style: "direction:ltr;display:inline-block;", text: s.prefix === "" ? "—" : (s.prefix || "") })),
                h("a", { href: "/my/plugins", style: "text-decoration:none;color:inherit;" }, statCard("plugins", "", t("s_plTotal"), document.createTextNode(pl ? String(pl.total) : "—"), pl ? t("s_plActive") + " " + pl.active + " · " + t("s_plDisabled") + " " + pl.disabled : null))),
            h("div", { class: "section-title" }, h("h3", { text: t("s_homeActions") })),
            h("div", { class: "my-row" },
                actionLink("/my/identity", "sparkles", t("s_navIdentity"), false),
                actionLink("/my/settings", "settings", t("s_navSettings"), false),
                actionLink("/my/logs", "logs", t("s_navLogs"), false),
                actionLink("/my/stats", "stats", t("s_navStats"), false))].filter(Boolean));
    }

    async function viewBot() {
        var main = h("div"); shell(main); main.appendChild(loading());
        var out = h("div", { class: "my-msg", "aria-live": "polite" });
        var lastSig = null;
        async function draw() {
            var bot = (await api("/api/my/overview")).bot;
            var sig = [bot.processStatus, bot.connectionStatus, bot.health, bot.running ? 1 : 0, bot.lastConnectedAt || "", bot.createdAt || ""].join("|");
            if (sig === lastSig && main.isConnected && main.querySelector(".my-panel")) return;
            lastSig = sig;
            var act = function (a, confirmKey) {
                return async function () {
                    if (confirmKey && !confirm(t(confirmKey))) return;
                    msg(out, "…");
                    try { await api("/api/my/bot/" + a, { method: "POST" }); msg(out, t("s_saved"), "ok"); await draw(); } catch (e) { msg(out, e.message, "err"); }
                };
            };
            main.replaceChildren(
                pageHead(t("s_botTitle")),
                h("div", { class: "my-grid" },
                    h("div", { class: "card flat" }, h("div", { class: "label", text: t("s_process") }), h("div", { class: "value", text: t(statusKey(bot.processStatus)) })),
                    h("div", { class: "card flat" }, h("div", { class: "label", text: t("s_whatsappStatus") }), h("div", { class: "value" }, connBadge(bot))),
                    h("div", { class: "card flat" }, h("div", { class: "label", text: t("s_health") }), h("div", { class: "value", text: t(statusKey(bot.health === "stopped" ? "stopped_h" : bot.health)) }))),
                h("div", { class: "my-panel" },
                    h("p", { text: t("s_lastConnected") + ": " + fmtWhen(bot.lastConnectedAt) }),
                    h("p", { text: t("s_createdAt") + ": " + fmtWhen(bot.createdAt) }),
                    h("div", { class: "my-row" },
                        h("button", { class: "primary", type: "button", disabled: bot.running ? "disabled" : false, onclick: act("start") }, t("s_start")),
                        h("button", { class: "secondary", type: "button", disabled: bot.running ? false : "disabled", onclick: act("restart", "s_confirmRestart") }, t("s_restart")),
                        h("button", { class: "secondary", type: "button", disabled: bot.running ? false : "disabled", onclick: act("stop", "s_confirmStop") }, t("s_stop"))),
                    out));
        }
        await draw();
        poll(draw, 8000, main);
    }

    async function viewWhatsapp() {
        var main = h("div"); shell(main); main.appendChild(loading());
        var msgEl = h("div", { class: "my-msg", role: "alert" });
        var busy = false, phoneDraft = "", secDraft = "", secOpen = false, lastSig = null, CAN_USE_SECURITY_CODE = true;
        async function post(path, body) {
            busy = true; msg(msgEl, "…");
            try { await api(path, { method: "POST", body: body }); msg(msgEl, ""); } catch (e) { msg(msgEl, e.message, "err"); } finally { busy = false; }
            await draw();
        }
        async function clearSession() { if (!confirm(t("s_waConfirmClear"))) return; await post("/api/my/whatsapp/clear-session"); }
        function clearBtn() { return h("button", { class: "secondary", type: "button", onclick: clearSession }, t("s_waClearSession")); }
        async function reset() { if (!confirm(t("s_waConfirmDisconnect"))) return; await post("/api/my/whatsapp/disconnect"); }
        async function draw() {
            var bot = (await api("/api/my/whatsapp")).bot, p = bot.pairing || {}, panel;
            var sig = [bot.connectionStatus || "", bot.running ? 1 : 0, p.state || "", p.code || "", p.phoneNumberMasked || ""].join("|");
            if (sig === lastSig && main.isConnected && main.querySelector(".my-panel")) return;
            lastSig = sig;
            if (bot.connectionStatus === "connected") {
                panel = h("div", { class: "my-panel" }, h("h2", { text: t("s_waConnectedTitle") }), h("p", { text: t("s_waConnectedText") }),
                    h("div", { class: "my-row" }, h("button", { class: "secondary", type: "button", onclick: reset }, t("s_waDisconnect")), clearBtn()), h("p", { class: "help muted", text: t("s_waDisconnectNote") }));
            } else if (bot.connectionStatus === "logged_out") {
                panel = h("div", { class: "my-panel my-danger" }, h("h2", { text: t("s_waLoggedOutTitle") }), h("p", { text: t("s_waLoggedOutText") }),
                    h("div", { class: "my-row" }, h("button", { class: "primary", type: "button", onclick: function () { post("/api/my/whatsapp/disconnect"); } }, t("s_waReset")), clearBtn()));
            } else if (!bot.running) {
                panel = h("div", { class: "my-panel" }, h("h2", { text: t("s_waStartTitle") }), h("p", { text: t("s_waStartText") }),
                    h("button", { class: "primary", type: "button", onclick: function () { post("/api/my/whatsapp/connect"); } }, t("s_waStartBtn")));
            } else if (p.state === "pairing" && p.code) {
                panel = h("div", { class: "my-panel" }, h("h2", { text: t("s_waCodeTitle") }), h("div", { class: "my-code", text: p.code }),
                    h("p", { text: t("s_waCodeHelp") }), h("p", { class: "muted", text: (p.phoneNumberMasked ? p.phoneNumberMasked + " · " : "") + t("s_waWaitingConfirm") }));
            } else if (p.state === "waiting" || p.state === "failed") {
                var input = h("input", { type: "text", inputmode: "numeric", autocomplete: "tel", dir: "ltr", placeholder: t("s_waPhonePlaceholder"), maxlength: "20", value: phoneDraft, "aria-label": t("s_waPhoneTitle") });
                input.addEventListener("input", function () { phoneDraft = input.value; });
                var secInput = h("input", { type: "text", autocomplete: "off", dir: "ltr", spellcheck: "false", maxlength: "20", value: secDraft, placeholder: t("s_waSecCodePlaceholder"), "aria-label": t("s_waSecCodeLabel") });
                secInput.addEventListener("input", function () { secDraft = secInput.value; });
                var secBox = CAN_USE_SECURITY_CODE ? h("details", { style: "margin-top:10px;" }, h("summary", { text: t("s_waSecCodeLabel") }), secInput) : null;
                if (secBox) { if (secOpen || secDraft) secBox.open = true; secBox.addEventListener("toggle", function () { secOpen = secBox.open; }); }
                var send = function () {
                    var digits = input.value.replace(/[\s\-()+]/g, "");
                    if (!/^[0-9]{8,15}$/.test(digits)) { msg(msgEl, t("s_waPhoneInvalid"), "err"); return; }
                    var codeValue = secInput ? secInput.value.trim() : "";
                    post("/api/my/whatsapp/pair", codeValue ? { phoneNumber: digits, securityCode: codeValue } : { phoneNumber: digits });
                };
                input.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); send(); } });
                panel = h("div", { class: "my-panel" }, h("h2", { text: p.state === "failed" ? t("s_waFailedTitle") : t("s_waPhoneTitle") }), h("p", { text: t("s_waPhoneHelp") }), input, secBox,
                    h("div", { class: "my-row", style: "margin-top:12px;" }, h("button", { class: "primary", type: "button", onclick: send }, p.state === "failed" ? t("s_waRetry") : t("s_waGetCode")),
                        h("div", { class: "my-row" }, h("button", { class: "secondary", type: "button", onclick: reset }, t("s_waReset")), clearBtn())));
            } else {
                panel = h("div", { class: "my-panel" }, h("p", {}, h("span", { class: "spinner" }), " " + t("s_waPreparing")));
            }

            if (document.activeElement && document.activeElement.tagName === "INPUT" && app.contains(document.activeElement) && p.state === "waiting" && !busy) return;
            main.replaceChildren(pageHead(t("s_waTitle")), panel, msgEl);
        }
        await draw();
        poll(draw, 3000, main);
    }

    async function viewSettings() {
        var main = h("div"); shell(main); main.appendChild(loading());
        var r = await api("/api/my/settings"), s = r.settings, opts = r.options;
        var prefix = h("input", { type: "text", id: "fPrefix", maxlength: String(opts.maxPrefixLength), value: s.prefix, dir: "ltr", autocomplete: "off", spellcheck: "false", placeholder: t("s_setPrefixPlaceholder") });
        var bot = h("select", { id: "fBot" }, h("option", { value: "on", text: t("s_setBotOn") }), h("option", { value: "off", text: t("s_setBotOff") }));
        bot.value = s.bot;
        var mode = h("select", { id: "fMode" });
        var MODE_LABEL_KEYS = { public: "s_setModePublic", elite: "s_setModeElite", owner: "s_setModeOwner", dev: "s_setModeDev" };
        opts.modes.forEach(function (m) { mode.appendChild(h("option", { value: m, text: t(MODE_LABEL_KEYS[m] || m) })); });
        mode.value = opts.modes.indexOf(s.mode) >= 0 ? s.mode : "public";
        var out = h("div", { class: "my-msg", role: "status", "aria-live": "polite" });
        var save = h("button", { class: "primary", type: "submit" }, t("s_setSave"));
        var form = h("form", { onsubmit: async function (e) {
            e.preventDefault(); save.disabled = true; msg(out, "…");
            try {
                var res = await api("/api/my/settings", { method: "PUT", body: { prefix: prefix.value, bot: bot.value, mode: mode.value } });
                msg(out, res.appliedLive ? t("s_setAppliedLive") : t("s_setAppliedLater"), "ok");
            } catch (err) {
                msg(out, err.fields ? Object.keys(err.fields).map(function (k) { return err.fields[k]; }).join(" · ") : err.message, "err");
            } finally { save.disabled = false; }
        } },
            h("div", { class: "my-field" }, h("label", { for: "fPrefix", text: t("s_setPrefix") }), prefix, h("div", { class: "help", text: t("s_setPrefixHelp") })),
            h("div", { class: "my-field" }, h("label", { for: "fBot", text: t("s_setBot") }), bot, h("div", { class: "help", text: t("s_setBotHelp") })),
            h("div", { class: "my-field" }, h("label", { for: "fMode", text: t("s_setMode") }), mode, h("div", { class: "help", text: t("s_setModeHelp") })),
            save, out);
        main.replaceChildren(pageHead(t("s_setTitle")), h("div", { class: "my-panel" }, form));
    }

    async function viewLogs() {
        var main = h("div"); shell(main);
        var list = h("div", { class: "table-wrap" }), moreBtn = h("button", { class: "secondary", type: "button", style: "margin-top:12px;" }, t("s_logsMore"));
        var cat = h("select", { "aria-label": t("s_logsAll") }, h("option", { value: "", text: t("s_logsAll") }));
        var q = h("input", { type: "text", placeholder: t("s_logsSearch"), "aria-label": t("s_logsSearch") });
        var next = null;
        async function load(reset) {
            var p = new URLSearchParams(); if (cat.value) p.set("category", cat.value); if (q.value.trim()) p.set("search", q.value.trim()); if (!reset && next) p.set("before", next);
            var d = await api("/api/my/logs?" + p.toString());
            if (cat.options.length === 1) d.categories.forEach(function (c) { cat.appendChild(h("option", { value: c, text: c })); });
            if (reset) list.replaceChildren();
            d.entries.forEach(function (e) { list.appendChild(h("div", { class: "log-entry" }, h("div", { class: "meta" }, h("span", { class: "badge " + e.category, text: e.category }), h("span", { text: e.timestamp || "" })), document.createTextNode(e.text))); });
            next = d.nextOffset; moreBtn.style.display = next ? "" : "none";
            if (reset && !d.entries.length) list.appendChild(h("div", { class: "state-box", text: t("s_logsEmpty") }));
        }
        moreBtn.addEventListener("click", function () { load(false).catch(function () {}); });
        cat.addEventListener("change", function () { load(true); });
        var timer; q.addEventListener("input", function () { clearTimeout(timer); timer = setTimeout(function () { load(true); }, 350); });
        main.replaceChildren(pageHead(t("s_logsTitle")), h("div", { class: "toolbar my-row", style: "margin-bottom:12px;" }, cat, q), list, moreBtn);
        await load(true);
    }

    async function viewAccount() {
        var main = h("div"); shell(main);
        var pwOut = h("div", { class: "my-msg", role: "status" });
        var cur = h("input", { type: "password", autocomplete: "current-password", maxlength: "128" });
        var nw = h("input", { type: "password", autocomplete: "new-password", maxlength: "128" });
        var pwForm = h("form", { onsubmit: async function (e) {
            e.preventDefault(); msg(pwOut, "…");
            try { await api("/api/account/change-password", { method: "POST", body: { currentPassword: cur.value, newPassword: nw.value } }); cur.value = ""; nw.value = ""; msg(pwOut, t("s_accPwChanged"), "ok"); await drawSessions(); }
            catch (err) { msg(pwOut, err.message, "err"); }
        } }, h("div", { class: "my-field" }, h("label", { text: t("s_accCurPw") }), cur), h("div", { class: "my-field" }, h("label", { text: t("s_accNewPw") }), nw), h("button", { class: "primary", type: "submit" }, t("s_accPwTitle")), pwOut);

        var unOut = h("div", { class: "my-msg", role: "status" });
        var unNew = h("input", { type: "text", autocomplete: "username", maxlength: "32", dir: "ltr" });
        var unPw = h("input", { type: "password", autocomplete: "current-password", maxlength: "128" });
        var unForm = h("form", { onsubmit: async function (e) {
            e.preventDefault(); msg(unOut, "…");
            try { var r = await api("/api/account/change-username", { method: "POST", body: { newUsername: unNew.value, password: unPw.value } }); ME.username = r.username; unPw.value = ""; msg(unOut, t("s_accUnChanged"), "ok"); }
            catch (err) { msg(unOut, err.message, "err"); }
        } }, h("div", { class: "my-field" }, h("label", { text: t("s_accUnNew") }), unNew), h("div", { class: "my-field" }, h("label", { text: t("s_accCurPw") }), unPw), h("button", { class: "primary", type: "submit" }, t("s_accUnTitle")), unOut);

        var sessBox = h("div");
        async function drawSessions() {
            var d = await api("/api/account/sessions");
            sessBox.replaceChildren();
            d.sessions.forEach(function (s) {
                sessBox.appendChild(h("div", { class: "my-row", style: "justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border-soft);" },
                    h("span", { class: "muted", style: "font-size:12.5px;", text: (s.userAgent || "").slice(0, 60) + " · " + fmtWhen(s.lastSeenAt || s.createdAt) }),
                    s.current ? h("span", { class: "badge ok", text: t("s_accCurrent") }) : h("button", { class: "secondary", type: "button", onclick: async function () { await api("/api/account/sessions/revoke", { method: "POST", body: { id: s.id } }); drawSessions(); } }, t("s_accRevoke"))));
            });
        }

        var delPw = h("input", { type: "password", autocomplete: "current-password", maxlength: "128", "aria-label": t("s_accDeletePw"), placeholder: t("s_accDeletePw") });
        var delOut = h("div", { class: "my-msg", role: "alert" });
        var delBtn = h("button", { class: "danger", type: "button", onclick: async function () {
            if (!delPw.value) { msg(delOut, t("s_accDeletePw"), "err"); return; }
            if (!confirm(t("s_accDangerText"))) return;
            delBtn.disabled = true;
            try { await api("/api/my/account/delete", { method: "POST", body: { password: delPw.value } }); alert(t("s_accDeleteDone")); location.href = "/login"; }
            catch (err) { msg(delOut, err.message, "err"); delBtn.disabled = false; }
        } }, t("s_accDeleteBtn"));

        var accName = "";
        try { accName = ((await api("/api/my/overview")).profile || {}).accountName || ""; } catch (e) { accName = ""; }
        main.replaceChildren(
            pageHead(t("s_accTitle")),
            h("div", { class: "my-panel" }, h("h2", { text: t("s_accUsername") }), h("p", { text: ME.username })),
            accName ? h("div", { class: "my-panel" }, h("h2", { text: t("s_acctName") }), h("p", {}, h("code", { dir: "ltr", style: "user-select:all;", text: accName }))) : null,
            h("div", { class: "my-panel" }, h("h2", { text: t("s_accUnTitle") }), unForm),
            h("div", { class: "my-panel" }, h("h2", { text: t("s_accPwTitle") }), pwForm),
            h("div", { class: "my-panel" }, h("h2", { text: t("s_accSessions") }), sessBox),
            h("div", { class: "my-panel my-danger" }, h("h2", { text: t("s_accDangerTitle") }), h("p", { text: t("s_accDangerText") }), delPw, h("div", { class: "my-row", style: "margin-top:10px;" }, delBtn), delOut));
        await drawSessions();
    }

    async function viewReport() {
        var main = h("div"); shell(main);
        var type = h("select", {}, h("option", { value: "bug", text: t("s_rptTypeBug") }), h("option", { value: "other", text: t("s_rptTypeOther") }));
        var message = h("textarea", { rows: "6", maxlength: "1500", style: "width:100%;", dir: "auto" });
        var contact = h("input", { type: "text", maxlength: "120", autocomplete: "off", dir: "auto" });
        var out = h("div", { class: "my-msg", role: "status", "aria-live": "polite" });
        var sendBtn = h("button", { class: "primary", type: "submit" }, t("s_rptSend"));
        var form = h("form", { onsubmit: async function (e) {
            e.preventDefault();
            if (message.value.trim().length < 5) { msg(out, t("s_rptShort"), "err"); return; }
            sendBtn.disabled = true; msg(out, "…");
            try {
                var r = await api("/api/my/report", { method: "POST", body: { type: type.value, message: message.value, contact: contact.value } });
                message.value = ""; contact.value = "";
                msg(out, t("s_rptSent") + " " + (r.id || ""), "ok");
            } catch (err) { msg(out, err.message, "err"); }
            sendBtn.disabled = false;
        } },
            h("div", { class: "my-field" }, h("label", { text: t("s_rptType") }), type),
            h("div", { class: "my-field" }, h("label", { text: t("s_rptMessage") }), message),
            h("div", { class: "my-field" }, h("label", { text: t("s_rptContact") }), contact),
            sendBtn, out);
        main.replaceChildren(pageHead(t("s_navReport")), h("div", { class: "my-panel" }, h("p", { text: t("s_rptIntro") }), form));
    }

    async function viewHelp() {
        var main = h("div"); shell(main); main.appendChild(loading());
        var data;
        try { data = await api("/api/kb"); } catch (e) { main.replaceChildren(errorBox(e)); return; }
        var q = h("input", { type: "search", placeholder: t("s_helpSearch"), "aria-label": t("s_helpSearch") });
        var list = h("div", { class: "kb-list" });
        function draw() {
            var needle = q.value.trim().toLowerCase();
            var shown = data.items.filter(function (i) { return !needle || (i.title + " " + i.problem + " " + i.solution).toLowerCase().indexOf(needle) !== -1; });
            list.replaceChildren.apply(list, shown.length ? shown.map(function (i) {
                return h("details", { class: "card kb-item" }, h("summary", {}, h("span", { class: "kb-title", text: i.title }), h("span", { class: "badge info", text: i.category })),
                    h("div", { class: "kb-solution" }, h("p", { text: i.solution })));
            }) : [h("p", { class: "muted", text: t("s_helpEmpty") })]);
        }
        q.addEventListener("input", draw);
        draw();
        main.replaceChildren(pageHead(t("s_navHelp")), h("div", { class: "my-panel" }, q), list);
    }

    async function viewPlugins() {
        var main = h("div"); shell(main); main.appendChild(loading());
        var out = h("div", { class: "my-msg", role: "status", "aria-live": "polite" });
        var q = h("input", { type: "text", placeholder: t("s_plSearch"), "aria-label": t("s_plSearch") });
        var data = null, busy = false;
        var listBox = h("div", { class: "table-wrap" }), cards = h("div", { class: "my-grid" });
        function stat(label, value) { return h("div", { class: "card flat" }, h("div", { class: "label", text: label }), h("div", { class: "value", text: String(value) })); }
        function render() {
            var f = q.value.trim().toLowerCase();
            var rows = data.plugins.filter(function (p) { return !f || p.command.toLowerCase().indexOf(f) >= 0 || (p.category || "").toLowerCase().indexOf(f) >= 0 || p.aliases.join(" ").toLowerCase().indexOf(f) >= 0; });
            cards.replaceChildren(stat(t("s_plTotal"), data.summary.total), stat(t("s_plActive"), data.summary.active), stat(t("s_plDisabled"), data.summary.disabled), stat(t("s_plProtected"), data.summary.protected));
            var tbody = h("tbody");
            rows.forEach(function (p) {
                var btn = h("button", { class: p.disabled ? "secondary" : "danger", type: "button",
                    disabled: p.protected ? "disabled" : false, title: p.protected ? t("s_plLockedTitle") : false,
                    onclick: function () { toggle(p); } }, p.protected ? "🔒" : (p.disabled ? t("s_plEnable") : t("s_plDisable")));
                tbody.appendChild(h("tr", {},
                    h("td", {}, p.command + (p.protected ? " 🔒" : ""), p.aliases.length ? h("div", { class: "muted", style: "font-size:11.5px;", text: p.aliases.join(", ") }) : null),
                    h("td", { text: p.category || "-" }), h("td", { text: p.requiredLevel || "-" }),
                    h("td", {}, h("span", { class: "badge " + (p.disabled ? "disabled" : "success"), text: p.disabled ? t("s_plOff") : t("s_plOn") })),
                    h("td", {}, btn)));
            });
            if (!rows.length) tbody.appendChild(h("tr", {}, h("td", { colspan: "5", class: "muted", text: t("s_plNone") })));
            listBox.replaceChildren(h("table", {}, h("thead", {}, h("tr", {}, h("th", { text: t("s_plColCommand") }), h("th", { text: t("s_plColCategory") }), h("th", { text: t("s_plColLevel") }), h("th", { text: t("s_plColStatus") }), h("th", { text: "" }))), tbody));
        }
        async function load() {
            data = await api("/api/my/plugins");
            if (!data.running) { main.replaceChildren(pageHead(t("s_plTitle")), h("div", { class: "my-panel" }, h("p", { text: t("s_plStopped" ) }), h("a", { href: "/my/bot" }, h("button", { class: "primary", type: "button" }, t("s_start"))))); return; }
            main.replaceChildren(pageHead(t("s_plTitle")), cards,
                h("div", { class: "my-row", style: "margin-bottom:12px;" }, q, h("button", { class: "secondary", type: "button", onclick: reload }, "🔄 " + t("s_plReload"))),
                h("p", { class: "muted", style: "font-size:12.5px;", text: t("s_plProtectedNote") }), listBox, out);
            render();
        }
        async function toggle(p) {
            if (busy) return; busy = true; msg(out, "…");
            try { await api("/api/my/plugins/toggle", { method: "POST", body: { command: p.command, enabled: p.disabled } }); msg(out, t("s_saved"), "ok"); await load(); }
            catch (e) { msg(out, e.message, "err"); } finally { busy = false; }
        }
        async function reload() {
            if (busy) return; busy = true; msg(out, "…");
            try { await api("/api/my/plugins/reload", { method: "POST" }); await load(); msg(out, t("s_plReloaded"), "ok"); }
            catch (e) { msg(out, e.message, "err"); } finally { busy = false; }
        }
        q.addEventListener("input", function () { if (data && data.running) render(); });
        await load();
    }

    async function viewStats() {
        var main = h("div"); shell(main); main.appendChild(loading());
        var d = await api("/api/my/stats");
        if (!d.running) { main.replaceChildren(pageHead(t("s_stTitle")), h("div", { class: "my-panel" }, h("p", { text: t("s_stStopped") }), h("a", { href: "/my/bot" }, h("button", { class: "primary", type: "button" }, t("s_start"))))); return; }
        var st = d.stats || {}, adv = d.advanced || {};
        function card(label, value) { return h("div", { class: "card flat" }, h("div", { class: "label", text: label }), h("div", { class: "value", text: String(value == null ? 0 : value) })); }
        function table(title, rows, keyName) {
            var body = h("tbody");
            (rows || []).slice(0, 10).forEach(function (r, i) { body.appendChild(h("tr", {}, h("td", { text: String(i + 1) }), h("td", { text: String(r[keyName] || r.command || r.plugin || r.name || "-") }), h("td", { text: String(r.count == null ? "-" : r.count) }))); });
            if (!(rows || []).length) body.appendChild(h("tr", {}, h("td", { colspan: "3", class: "muted", text: t("s_stNoData") })));
            return h("div", { class: "my-panel" }, h("h2", { text: title }), h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", { text: "#" }), h("th", { text: t("s_plColCommand") }), h("th", { text: t("s_stUses") }))), body)));
        }
        main.replaceChildren(pageHead(t("s_stTitle")),
            h("div", { class: "my-grid" }, card(t("s_stCommands"), st.totalCommands), card(t("s_stErrors"), st.totalErrors), card(t("s_stUsers"), st.knownUsers), card(t("s_stChats"), st.knownChats), card(t("s_plTotal"), d.plugins ? d.plugins.total : 0)),
            table(t("s_stTop"), st.topCommands, "command"),
            table(t("s_stPlugins"), (adv.mostUsedPlugins || []).map(function (p) { return { plugin: String(p.plugin || "").split("/").pop().replace(/\.js$/, ""), count: p.count }; }), "plugin"));
    }

    async function viewDevelopers() {
        var main = h("div"); shell(main);
        var data = await api("/api/my/developers");
        var list = data.developers || [];
        var cards = list.map(function (d) {
            var meta = [];
            if (d.alias) meta.push(t("s_devAlias") + ": " + d.alias);
            if (d.country) meta.push(t("s_devCountry") + ": " + d.country);
            var actions = h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;" });
            if (d.whatsapp) actions.appendChild(h("a", { href: "https://wa.me/" + d.whatsapp, target: "_blank", rel: "noopener noreferrer" }, h("button", { class: "primary", type: "button" }, "💬 " + t("s_devWhatsapp"))));
            (d.links || []).forEach(function (l) { actions.appendChild(h("a", { href: l.url, target: "_blank", rel: "noopener noreferrer" }, h("button", { class: "secondary", type: "button" }, "🔗 " + l.label))); });
            return h("div", { class: "my-panel" },
                h("h2", { text: d.name }),
                d.title ? h("p", { text: d.title }) : null,
                meta.length ? h("p", { class: "muted", text: meta.join(" · ") }) : null,
                d.bio ? h("p", { text: d.bio, style: "white-space:pre-line;" }) : null,
                actions);
        });
        main.replaceChildren.apply(main, [pageHead(t("s_navDevelopers")), h("p", { text: t("s_devIntro") })].concat(cards.length ? cards : [h("div", { class: "my-panel" }, h("p", { text: t("s_devNone") }))]));
    }

    var identState = null;
    var IDENT_EMOJIS = ["🤖", "⚡", "🔥", "🚀", "💎", "👑", "🌟", "🛡️", "🎮", "🎧", "📸", "💬", "🦾", "🧠", "🌍", "🦊", "🐺", "🐉", "🪐", "🎯", "💙", "✨", "🌊", "🧿"];
    var SHAPE_KEYS = { circle: "s_shapeCircle", rounded: "s_shapeRounded", squircle: "s_shapeSquircle", hexagon: "s_shapeHexagon" };
    var FRAME_KEYS = { none: "s_frameNone", ring: "s_frameRing", glow: "s_frameGlow", gradient: "s_frameGradient" };

    function fillTpl(text, vars) {
        return String(text).replace(/\{(\w+)\}/g, function (m, k) { return vars[k] != null ? vars[k] : m; });
    }
    function identFields(d) {
        return { name: d.name, source: d.source, icon: d.icon, emoji: d.emoji, color: d.color, accent: d.accent, shape: d.shape, frame: d.frame };
    }
    function identDirty(st) {
        if (st.pending || st.removeImage) return true;
        return JSON.stringify(identFields(st.draft)) !== JSON.stringify(identFields(st.base));
    }
    function hexOfColor(id, list) {
        if (typeof id === "string" && /^#[0-9a-fA-F]{6}$/.test(id)) return id.toUpperCase();
        var colors = list || (identState && identState.options && identState.options.colors) || [];
        for (var i = 0; i < colors.length; i++) if (colors[i].id === id) return colors[i].hex;
        return "#3B82F6";
    }
    function previewIdentity(st) {
        var d = st.draft;
        var colors = st.options.colors;
        function hex(id) { return hexOfColor(id, colors); }
        var source = d.source;
        var url = null;
        if (source === "image") url = st.pending ? st.pending : (st.removeImage ? null : st.server.avatarUrl);
        if (source === "image" && !url) source = d.emoji ? "emoji" : "icon";
        return { name: d.name, source: source, icon: d.icon, emoji: d.emoji, colorHex: hex(d.color), accentHex: hex(d.accent), shape: d.shape, frame: d.frame, avatarUrl: url };
    }
    function readFileAsDataUrl(file) {
        return new Promise(function (resolve, reject) {
            var r = new FileReader();
            r.onload = function () { resolve(String(r.result)); };
            r.onerror = function () { reject(new Error(t("s_identBadImage"))); };
            r.readAsDataURL(file);
        });
    }
    function measureImage(url) {
        return new Promise(function (resolve, reject) {
            var img = new Image();
            img.onload = function () { resolve({ w: img.naturalWidth, h: img.naturalHeight }); };
            img.onerror = function () { reject(new Error(t("s_identBadImage"))); };
            img.src = url;
        });
    }

    async function viewIdentity() {
        var main = h("div"); shell(main); main.appendChild(loading());
        var res = await api("/api/my/identity");
        IDENT = res.identity;
        paintShellBot();
        var st = identState;
        if (!st || !identDirty(st)) {
            var base = { name: res.identity.name || "", source: res.identity.source, icon: res.identity.icon, emoji: res.identity.emoji, color: res.identity.color, accent: res.identity.accent, shape: res.identity.shape, frame: res.identity.frame };
            st = identState = { server: res.identity, options: res.options, base: base, draft: JSON.parse(JSON.stringify(base)), pending: null, removeImage: false };
        } else {
            st.server = res.identity; st.options = res.options;
        }
        var msgEl = h("div", { class: "my-msg", "aria-live": "polite" });
        var previewHost = h("div");
        var floatHost = h("div", { class: "ident-float" });
        var formHost = h("div", { class: "ident-form" });
        var saveBtn = h("button", { class: "primary", type: "button" });
        var discardBtn = h("button", { class: "secondary", type: "button" });
        var resetBtn = h("button", { class: "danger", type: "button" });
        var dirtyNote = h("span", { class: "ident-dirty", role: "status" });
        saveBtn.innerHTML = icon("save") + "<span>" + esc(t("s_identSave")) + "</span>";
        discardBtn.innerHTML = icon("undo") + "<span>" + esc(t("s_identDiscard")) + "</span>";
        resetBtn.innerHTML = icon("refresh") + "<span>" + esc(t("s_identReset")) + "</span>";

        function paintPreview() {
            var p = previewIdentity(st);
            var nm = st.draft.name ? st.draft.name : t("brandName");
            var big = window.AstaBotAvatar.html(p, { size: 96, label: nm });
            var small = window.AstaBotAvatar.html(p, { size: 40, label: nm });
            var tiny = window.AstaBotAvatar.html(p, { size: 34, label: nm });
            previewHost.innerHTML =
                '<div class="card flat ident-preview" style="--bot-color:' + esc(p.colorHex) + ";--bot-accent:" + esc(p.accentHex) + '">' +
                '<div class="ident-banner"></div><div class="ident-av">' + big + "</div>" +
                '<div class="ident-pname">' + esc(nm) + '</div><div class="muted">' + esc(t("s_identPreviewHint")) + "</div>" +
                '<div class="ident-mini"><div class="label">' + esc(t("s_identPreviewSidebar")) + '</div><div class="sidebar-bot" style="margin:0;">' + small + '<span class="sb-text"><span class="sb-name" style="display:block">' + esc(nm) + '</span><span class="sb-sub"><span class="sb-dot on"></span><span>' + esc(t("s_connected")) + "</span></span></span></div></div>" +
                '<div class="ident-mini"><div class="label">' + esc(t("s_identPreviewList")) + '</div><div class="card flat account-card accent-edge" style="padding:12px 14px;"><div class="acct-top">' + tiny + '<div class="acct-title"><div class="acct-name">' + esc(nm) + '</div><div class="acct-id">' + esc(ME ? ME.username : "") + "</div></div></div></div></div></div>";
            floatHost.innerHTML = '<div class="ident-float-card" style="--bot-color:' + esc(p.colorHex) + ';--bot-accent:' + esc(p.accentHex) + '">' + tiny + '<div class="ident-float-name">' + esc(nm) + '</div></div>';
            var dirty = identDirty(st);
            saveBtn.disabled = !dirty;
            discardBtn.disabled = !dirty;
            dirtyNote.textContent = dirty ? t("s_identUnsaved") : "";
        }

        function section(title, body) {
            return h("section", { class: "my-panel" }, h("h2", { text: title }), body);
        }
        function optionButton(content, selected, onclick, label) {
            var b = h("button", { type: "button", class: "ident-opt" + (selected ? " selected" : ""), "aria-pressed": selected ? "true" : "false", title: label || "", "aria-label": label || "", onclick: onclick });
            if (typeof content === "string") b.innerHTML = content; else b.appendChild(content);
            return b;
        }

        function paintForm() {
            var d = st.draft, o = st.options;
            var nameInput = h("input", { type: "text", id: "identName", maxlength: String(o.nameMax * 2), value: d.name, placeholder: t("s_identNamePh"), autocomplete: "off", dir: "auto" });
            nameInput.addEventListener("input", function () { d.name = nameInput.value; paintPreview(); });
            var nameField = h("div", { class: "my-field" },
                h("label", { for: "identName", class: "sr-only", text: t("s_identName") }), nameInput,
                h("div", { class: "help", text: fillTpl(t("s_identNameHelp"), { min: o.nameMin, max: o.nameMax }) }));

            var srcRow = h("div", { class: "chip-group", role: "tablist" });
            [["icon", "s_identSrcIcon"], ["emoji", "s_identSrcEmoji"], ["image", "s_identSrcImage"]].forEach(function (x) {
                var b = h("button", { type: "button", class: "chip-btn" + (d.source === x[0] ? " active" : ""), role: "tab", "aria-selected": d.source === x[0] ? "true" : "false", text: t(x[1]), onclick: function () {
                    d.source = x[0]; msg(msgEl, ""); paintForm(); paintPreview();
                } });
                srcRow.appendChild(b);
            });

            var picker;
            if (d.source === "icon") {
                var grid = h("div", { class: "ident-grid-opts" });
                o.icons.forEach(function (name) {
                    grid.appendChild(optionButton(window.AstaIcons.svg(name, "ic"), d.icon === name, function () { d.icon = name; paintForm(); paintPreview(); }, name));
                });
                picker = h("div", {}, h("div", { class: "field-label", text: t("s_identPickIcon") }), grid);
            } else if (d.source === "emoji") {
                var emojiInput = h("input", { type: "text", id: "identEmoji", value: d.emoji, placeholder: "🤖", maxlength: "16", autocomplete: "off", style: "width:110px;font-size:20px;text-align:center;" });
                emojiInput.addEventListener("input", function () { d.emoji = emojiInput.value.trim(); paintPreview(); });
                var egrid = h("div", { class: "ident-grid-opts" });
                IDENT_EMOJIS.forEach(function (em) {
                    egrid.appendChild(optionButton(h("span", { class: "ident-emoji", text: em }), d.emoji === em, function () { d.emoji = em; paintForm(); paintPreview(); }, em));
                });
                picker = h("div", {}, h("label", { class: "field-label", for: "identEmoji", text: t("s_identEmojiLabel") }), emojiInput, h("div", { style: "height:12px;" }), egrid);
            } else {
                var fileInput = h("input", { type: "file", id: "identFile", accept: "image/png,image/jpeg,image/webp", style: "display:none;" });
                fileInput.addEventListener("change", async function () {
                    var file = fileInput.files && fileInput.files[0];
                    fileInput.value = "";
                    if (!file) return;
                    msg(msgEl, "");
                    try {
                        if (o.avatarTypes.indexOf(file.type) === -1) throw new Error(t("s_identBadType"));
                        if (file.size > o.avatarMaxBytes) throw new Error(fillTpl(t("s_identTooBig"), { kb: Math.round(o.avatarMaxBytes / 1024) }));
                        var url = await readFileAsDataUrl(file);
                        var dim = await measureImage(url);
                        if (dim.w < 32 || dim.h < 32) throw new Error(t("s_identSmall"));
                        st.pending = url; st.removeImage = false; d.source = "image";
                        paintForm(); paintPreview();
                    } catch (e) { msg(msgEl, e.message, "err"); }
                });
                var hasImage = Boolean(st.pending || (st.server.hasAvatar && !st.removeImage));
                var imagePreview = function () {
                    var box = h("div", { class: "ident-img-preview" });
                    var shown = Object.assign({}, previewIdentity(st), { source: "image", avatarUrl: st.pending || st.server.avatarUrl, frame: "ring" });
                    box.innerHTML = window.AstaBotAvatar.html(shown, { size: 96 });
                    return box;
                };
                var uploadBtn = h("button", { class: "secondary", type: "button", onclick: function () { fileInput.click(); } });
                uploadBtn.innerHTML = icon("upload") + "<span>" + esc(hasImage ? t("s_identChange") : t("s_identUpload")) + "</span>";
                var removeBtn = hasImage ? h("button", { class: "danger", type: "button", onclick: function () {
                    st.pending = null; st.removeImage = true; if (d.source === "image") d.source = d.emoji ? "emoji" : "icon";
                    paintForm(); paintPreview();
                } }) : null;
                if (removeBtn) removeBtn.innerHTML = icon("trash") + "<span>" + esc(t("s_identRemoveImg")) + "</span>";
                picker = h("div", {},
                    h("div", { class: "ident-drop" },
                        hasImage ? imagePreview() : h("div", { class: "muted", text: t("s_identNoImage") }),
                        h("div", { class: "my-row", style: "justify-content:center;" }, uploadBtn, removeBtn),
                        h("div", { class: "help muted", text: fillTpl(t("s_identImgHelp"), { kb: Math.round(o.avatarMaxBytes / 1024) }) })),
                    fileInput);
            }

            var colorGrid = function (key) {
                var presets = o.colors.map(function (c) { return c.hex; });
                return window.AstaColorPicker.create({
                    value: hexOfColor(d[key]),
                    presets: presets,
                    onChange: function (hexValue) { d[key] = hexValue; paintPreview(); }
                });
            };
            var pvBase = previewIdentity(st);
            var shapeRow = h("div", { class: "ident-grid-opts" });
            o.shapes.forEach(function (sh) {
                var mini = window.AstaBotAvatar.html(Object.assign({}, pvBase, { shape: sh, frame: "none", source: "icon" }), { size: 34 });
                var wrapEl = h("span", { class: "ident-opt-inner" });
                wrapEl.innerHTML = mini + "<small>" + esc(t(SHAPE_KEYS[sh])) + "</small>";
                shapeRow.appendChild(optionButton(wrapEl, d.shape === sh, function () { d.shape = sh; paintForm(); paintPreview(); }, t(SHAPE_KEYS[sh])));
            });
            var frameRow = h("div", { class: "ident-grid-opts" });
            o.frames.forEach(function (fr) {
                var mini = window.AstaBotAvatar.html(Object.assign({}, pvBase, { frame: fr, source: "icon", shape: d.shape }), { size: 34 });
                var wrapEl = h("span", { class: "ident-opt-inner" });
                wrapEl.innerHTML = mini + "<small>" + esc(t(FRAME_KEYS[fr])) + "</small>";
                frameRow.appendChild(optionButton(wrapEl, d.frame === fr, function () { d.frame = fr; paintForm(); paintPreview(); }, t(FRAME_KEYS[fr])));
            });

            formHost.replaceChildren(
                section(t("s_identName"), nameField),
                section(t("s_identPicture"), h("div", {}, srcRow, h("div", { style: "height:16px;" }), picker)),
                section(t("s_identLook"), h("div", {},
                    h("div", { class: "my-field" }, h("div", { class: "field-label", text: t("s_identColor") }), colorGrid("color")),
                    h("div", { class: "my-field" }, h("div", { class: "field-label", text: t("s_identAccent") }), colorGrid("accent")),
                    h("div", { class: "my-field" }, h("div", { class: "field-label", text: t("s_identShape") }), shapeRow),
                    h("div", { class: "my-field" }, h("div", { class: "field-label", text: t("s_identFrame") }), frameRow))));
        }

        function applyServerFields(fields) {
            if (!fields) return false;
            var keys = Object.keys(fields);
            if (!keys.length) return false;
            msg(msgEl, fields[keys[0]], "err");
            return true;
        }

        saveBtn.addEventListener("click", async function () {
            var d = st.draft, o = st.options;
            var nameClean = d.name.replace(/\s+/g, " ").trim();
            var len = Array.from(nameClean).length;
            if (nameClean && (len < o.nameMin || len > o.nameMax)) { msg(msgEl, fillTpl(t("s_identNameShort"), { min: o.nameMin, max: o.nameMax }), "err"); return; }
            if (d.source === "emoji" && !d.emoji) { msg(msgEl, t("s_identEmojiNeeded"), "err"); return; }
            saveBtn.disabled = true; saveBtn.classList.add("loading"); saveBtn.querySelector("span").textContent = t("s_identSaving");
            msg(msgEl, "");
            try {
                var latest = st.server;
                if (st.pending) {
                    latest = (await api("/api/my/identity/avatar", { method: "POST", body: { data: st.pending } })).identity;
                } else if (st.removeImage && st.server.hasAvatar) {
                    latest = (await api("/api/my/identity/avatar", { method: "DELETE" })).identity;
                }
                var body = identFields(d);
                body.name = nameClean;
                if (body.source === "image" && !latest.hasAvatar) body.source = body.emoji ? "emoji" : "icon";
                var saved = (await api("/api/my/identity", { method: "PUT", body: body })).identity;
                IDENT = saved;
                var nb = { name: saved.name || "", source: saved.source, icon: saved.icon, emoji: saved.emoji, color: saved.color, accent: saved.accent, shape: saved.shape, frame: saved.frame };
                st.server = saved; st.base = nb; st.draft = JSON.parse(JSON.stringify(nb)); st.pending = null; st.removeImage = false;
                setIdentity(saved);
                paintForm(); paintPreview();
                msg(msgEl, t("s_identSaved"), "ok");
            } catch (e) {
                if (!applyServerFields(e.fields)) msg(msgEl, e.message, "err");
                if (st.pending) { try { var fresh = await rawApi("/api/my/identity"); st.server = fresh.identity; } catch (x) {  } }
            } finally {
                saveBtn.classList.remove("loading");
                saveBtn.querySelector("span").textContent = t("s_identSave");
                paintPreview();
            }
        });
        discardBtn.addEventListener("click", function () {
            st.draft = JSON.parse(JSON.stringify(st.base)); st.pending = null; st.removeImage = false;
            msg(msgEl, ""); paintForm(); paintPreview();
        });
        resetBtn.addEventListener("click", async function () {
            if (!confirm(t("s_identResetConfirm"))) return;
            resetBtn.disabled = true;
            try {
                var out = (await api("/api/my/identity/reset", { method: "POST" })).identity;
                var nb = { name: out.name || "", source: out.source, icon: out.icon, emoji: out.emoji, color: out.color, accent: out.accent, shape: out.shape, frame: out.frame };
                st.server = out; st.base = nb; st.draft = JSON.parse(JSON.stringify(nb)); st.pending = null; st.removeImage = false;
                setIdentity(out);
                paintForm(); paintPreview();
                msg(msgEl, t("s_identResetDone"), "ok");
            } catch (e) { msg(msgEl, e.message, "err"); }
            finally { resetBtn.disabled = false; }
        });

        paintForm(); paintPreview();
        main.replaceChildren(
            pageHead(t("s_identTitle")),
            h("p", { class: "subtitle", text: t("s_identIntro") }),
            h("div", { class: "ident-layout" },
                h("div", { class: "ident-left" }, floatHost, formHost,
                    h("div", { class: "ident-actions" }, saveBtn, discardBtn, resetBtn, dirtyNote), msgEl),
                h("aside", { class: "ident-right" }, h("div", { class: "section-title", style: "margin-top:0;" }, h("h3", { text: t("s_identPreview") })), previewHost)));
    }

    window.addEventListener("beforeunload", function (e) {
        if (identState && identDirty(identState)) { e.preventDefault(); e.returnValue = ""; }
    });

    var VIEWS = { "/my": viewHome, "/my/bot": viewBot, "/my/identity": viewIdentity, "/my/whatsapp": viewWhatsapp, "/my/plugins": viewPlugins, "/my/stats": viewStats, "/my/settings": viewSettings, "/my/logs": viewLogs, "/my/account": viewAccount, "/my/report": viewReport, "/my/help": viewHelp, "/my/developers": viewDevelopers };

    var navToken = 0;
    async function ensureMe() {
        if (ME) return true;
        var me = await api("/api/auth/me");
        if (!me.canOwnBot) { location.href = me.home || "/"; return false; }
        ME = me; CSRF = me.csrfToken;
        return true;
    }
    async function render() {
        var token = ++navToken;
        clearTimers();
        try {
            if (!(await ensureMe())) return;
            document.title = t("brandName");
            await (VIEWS[PATH] || viewHome)();
        } catch (e) {
            if (token === navToken && e && e.message !== "Unauthorized") { shell(errorBox(e)); }
        }
    }
    function normalizePath(p) { return (String(p || "").replace(/\/+$/, "") || "/my"); }
    function navigate(path, push) {
        var next = normalizePath(path);
        if (!VIEWS[next]) { location.href = path; return; }
        if (next === PATH && push) return;
        PATH = next;
        if (push) { try { history.pushState({ my: true }, "", next); } catch (e) { location.href = next; return; } }
        render();
        if (mainEl) window.scrollTo(0, 0);
    }

    app.addEventListener("click", function (e) {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        var a = e.target.closest ? e.target.closest("a[href]") : null;
        if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download")) return;
        var url;
        try { url = new URL(a.getAttribute("href"), location.href); } catch (err) { return; }
        if (url.origin !== location.origin || url.pathname === "/" || !VIEWS[normalizePath(url.pathname)]) return;
        e.preventDefault();
        navigate(url.pathname, true);
    });
    window.addEventListener("popstate", function () { PATH = normalizePath(location.pathname); render(); });
    window.addEventListener("pagehide", clearTimers);
    render();
})();
