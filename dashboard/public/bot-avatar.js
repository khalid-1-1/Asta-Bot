(function () {
    function esc(s) {
        return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
            return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
        });
    }

    function displayName(identity, fallback) {
        return identity && identity.name ? identity.name : fallback || "";
    }

    function glyph(identity) {
        if (identity && identity.source === "image" && identity.avatarUrl) return '<img src="' + esc(identity.avatarUrl) + '" alt="" draggable="false" loading="lazy">';
        if (identity && identity.source === "emoji" && identity.emoji) return '<span class="bot-av-emoji" aria-hidden="true">' + esc(identity.emoji) + "</span>";
        var name = identity && identity.icon ? identity.icon : "bot";
        return window.AstaIcons ? window.AstaIcons.svg(name, "ic") : "";
    }

    function html(identity, opts) {
        opts = opts || {};
        var id = identity || {};
        var size = opts.size || 44;
        var color = id.colorHex || "#3B82F6";
        var accent = id.accentHex || "#22D3EE";
        var shape = id.shape || "rounded";
        var frame = id.frame || "glow";
        var cls = "bot-av shape-" + shape + " frame-" + frame + (id.source === "image" && id.avatarUrl ? " has-image" : "") + (opts.cls ? " " + opts.cls : "");
        return '<span class="' + cls + '" style="--bot-color:' + esc(color) + ";--bot-accent:" + esc(accent) + ";--bot-size:" + size + 'px" role="img" aria-label="' + esc(opts.label || displayName(id, "")) + '">' + glyph(id) + "</span>";
    }

    function applyTo(el, identity, opts) {
        if (!el) return;
        el.innerHTML = html(identity, opts);
    }

    window.AstaBotAvatar = { html: html, applyTo: applyTo, displayName: displayName, escape: esc };
})();
