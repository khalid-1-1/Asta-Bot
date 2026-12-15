(function () {
    var STORAGE_KEY = "asta-dashboard-theme";

    function systemTheme() {
        return "dark";
    }

    function getSavedTheme() {
        try {
            var saved = localStorage.getItem(STORAGE_KEY);
            if (saved === "light" || saved === "dark") return saved;
        } catch (e) {
            return systemTheme();
        }
        return systemTheme();
    }

    function applyTheme(theme, persist) {
        document.documentElement.setAttribute("data-theme", theme);
        if (persist) {
            try { localStorage.setItem(STORAGE_KEY, theme); } catch (e) {}
        }
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute("content", theme === "light" ? "#F3F4FB" : "#04050F");
        try { window.dispatchEvent(new CustomEvent("asta-theme", { detail: theme })); } catch (e) {}
    }

    applyTheme(getSavedTheme(), false);

    window.AstaTheme = {
        get: function () {
            return document.documentElement.getAttribute("data-theme") || "dark";
        },
        set: function (theme) { applyTheme(theme, true); },
        toggle: function () {
            var next = window.AstaTheme.get() === "dark" ? "light" : "dark";
            applyTheme(next, true);
            return next;
        },
    };
})();

(function () {
    ["/assets/bg-code.js", "/assets/redesign.js"].forEach(function (src) {
        var s = document.createElement("script");
        s.src = src;
        s.defer = true;
        document.head.appendChild(s);
    });
})();
