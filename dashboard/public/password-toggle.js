(function () {
    var MARK = "data-pw-ready";

    function label(show) {
        var key = show ? "pwHide" : "pwShow";
        var text = window.AstaI18n && window.AstaI18n.t ? window.AstaI18n.t(key) : key;
        if (text && text !== key) return text;
        var ar = document.documentElement.getAttribute("dir") === "rtl";
        if (show) return ar ? "إخفاء كلمة المرور" : "Hide password";
        return ar ? "إظهار كلمة المرور" : "Show password";
    }

    function icon(show) {
        return window.AstaIcons ? window.AstaIcons.svg(show ? "eyeOff" : "eye", "ic") : (show ? "🙈" : "👁");
    }

    function enhance(input) {
        if (!input || input.getAttribute(MARK) || input.type !== "password") return;
        if (input.closest && input.closest("[data-no-pw-toggle]")) return;
        var parent = input.parentNode;
        if (!parent) return;
        input.setAttribute(MARK, "1");

        var wide = true;
        var pw = parent.clientWidth || 0;
        var iw = input.offsetWidth || 0;
        if (pw > 0 && iw > 0) wide = iw >= pw * 0.85;

        var wrap = document.createElement("span");
        wrap.className = "pw-wrap" + (wide ? " pw-block" : "");
        parent.insertBefore(wrap, input);
        wrap.appendChild(input);

        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pw-eye";
        btn.setAttribute("aria-pressed", "false");
        btn.setAttribute("aria-label", label(false));
        btn.title = label(false);
        btn.innerHTML = icon(false);
        wrap.appendChild(btn);

        function setShown(show) {
            var start = input.selectionStart;
            var end = input.selectionEnd;
            var hadFocus = document.activeElement === input;
            input.type = show ? "text" : "password";
            btn.setAttribute("aria-pressed", show ? "true" : "false");
            btn.setAttribute("aria-label", label(show));
            btn.title = label(show);
            btn.innerHTML = icon(show);
            btn.classList.toggle("on", show);
            if (hadFocus) {
                input.focus();
                try { if (start != null) input.setSelectionRange(start, end); } catch (e) {}
            }
        }

        btn.addEventListener("click", function (e) {
            e.preventDefault();
            setShown(input.type === "password");
        });
        btn.addEventListener("mousedown", function (e) { e.preventDefault(); });

        var form = input.form;
        if (form) form.addEventListener("submit", function () { if (input.type !== "password") setShown(false); }, true);
    }

    function scan(root) {
        var list = (root || document).querySelectorAll ? (root || document).querySelectorAll('input[type="password"]:not([' + MARK + "])") : [];
        for (var i = 0; i < list.length; i++) enhance(list[i]);
    }

    function start() {
        scan(document);
        var pending = false;
        var observer = new MutationObserver(function () {
            if (pending) return;
            pending = true;
            requestAnimationFrame(function () { pending = false; scan(document); });
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();

    window.AstaPasswordToggle = { scan: scan };
})();
