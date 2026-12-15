(function () {
    "use strict";

    var HEX = /^#[0-9a-fA-F]{6}$/;

    function clamp(n, a, b) { return Math.min(b, Math.max(a, n)); }

    function hexToHsl(hex) {
        var r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
        var max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, h = 0, s = 0, d = max - min;
        if (d) {
            s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
            if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
            else if (max === g) h = (b - r) / d + 2;
            else h = (r - g) / d + 4;
            h *= 60;
        }
        return { h: Math.round(h), s: Math.round(s * 100), l: Math.round(l * 100) };
    }

    function hslToHex(h, s, l) {
        s /= 100; l /= 100;
        var k = function (n) { return (n + h / 30) % 12; };
        var a = s * Math.min(l, 1 - l);
        var f = function (n) { var v = l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1))); return Math.round(255 * v).toString(16).padStart(2, "0"); };
        return ("#" + f(0) + f(8) + f(4)).toUpperCase();
    }

    function textOn(hex) {
        var r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
        return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? "#0B1020" : "#FFFFFF";
    }

    function curatedPalette() {
        var out = ["#FFFFFF", "#D1D5DB", "#9CA3AF", "#6B7280", "#374151", "#0B1020"];
        var hues = [0, 15, 30, 45, 60, 90, 140, 170, 190, 210, 235, 255, 275, 295, 320, 340];
        [[85, 55], [70, 70], [90, 40]].forEach(function (row) {
            hues.forEach(function (h) { out.push(hslToHex(h, row[0], row[1])); });
        });
        return out;
    }

    function isArabic() { return !!(window.AstaI18n && window.AstaI18n.get && window.AstaI18n.get() === "ar"); }

    function create(opts) {
        opts = opts || {};
        var ar = isArabic();
        var L = ar
            ? { hue: "الدرجة", sat: "التشبع", lig: "السطوع", pick: "اختر من الطيف الكامل", hex: "كود اللون", presets: "ألوان جاهزة", custom: "لون مخصص" }
            : { hue: "Hue", sat: "Saturation", lig: "Lightness", pick: "Pick from full spectrum", hex: "Colour code", presets: "Presets", custom: "Custom colour" };

        var value = HEX.test(opts.value || "") ? opts.value.toUpperCase() : "#3B82F6";
        var hsl = hexToHsl(value);
        var root = document.createElement("div");
        root.className = "cp";
        root.innerHTML =
            '<div class="cp-top">' +
            '<div class="cp-chip"><span class="cp-chip-label"></span><span class="cp-chip-sub">' + L.custom + "</span></div>" +
            '<label class="cp-native" title="' + L.pick + '"><input type="color" class="cp-native-input" aria-label="' + L.pick + '"><span class="cp-native-ico" aria-hidden="true">' +
            '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 0 0 18c1.1 0 2-.9 2-2 0-.5-.2-1-.5-1.3-.3-.4-.5-.8-.5-1.3 0-1.1.9-2 2-2H17a4 4 0 0 0 4-4c0-4.4-4-8-9-8z"/><circle cx="7.5" cy="11" r="1"/><circle cx="12" cy="7.5" r="1"/><circle cx="16.5" cy="11" r="1"/></svg></span></label>' +
            '<input class="cp-hex" type="text" dir="ltr" maxlength="7" spellcheck="false" autocomplete="off" aria-label="' + L.hex + '">' +
            "</div>" +
            '<div class="cp-sliders">' +
            '<label class="cp-row"><span>' + L.hue + '</span><input type="range" min="0" max="360" class="cp-range cp-h"></label>' +
            '<label class="cp-row"><span>' + L.sat + '</span><input type="range" min="0" max="100" class="cp-range cp-s"></label>' +
            '<label class="cp-row"><span>' + L.lig + '</span><input type="range" min="0" max="100" class="cp-range cp-l"></label>' +
            "</div>" +
            '<div class="cp-presets-title">' + L.presets + "</div>" +
            '<div class="cp-presets" role="group"></div>';

        var chip = root.querySelector(".cp-chip"), chipLabel = root.querySelector(".cp-chip-label"), chipSub = root.querySelector(".cp-chip-sub");
        var native = root.querySelector(".cp-native-input"), hexInput = root.querySelector(".cp-hex");
        var rh = root.querySelector(".cp-h"), rs = root.querySelector(".cp-s"), rl = root.querySelector(".cp-l");
        var presetsEl = root.querySelector(".cp-presets");

        var list = [];
        (opts.presets || []).forEach(function (c) { if (HEX.test(c) && list.indexOf(c.toUpperCase()) < 0) list.push(c.toUpperCase()); });
        curatedPalette().forEach(function (c) { if (list.indexOf(c) < 0) list.push(c); });
        var buttons = list.map(function (c) {
            var b = document.createElement("button");
            b.type = "button";
            b.className = "cp-sw";
            b.style.setProperty("--sw", c);
            b.setAttribute("aria-label", c);
            b.title = c;
            b.setAttribute("data-hex", c);
            b.addEventListener("click", function () { setValue(c, true); });
            presetsEl.appendChild(b);
            return b;
        });

        function paint(fromHexInput) {
            var h = hsl.h, s = hsl.s, l = hsl.l;
            root.style.setProperty("--cp-color", value);
            root.style.setProperty("--cp-on", textOn(value));
            root.style.setProperty("--cp-h-val", h);
            rh.style.setProperty("--track", "linear-gradient(to right,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)");
            rs.style.setProperty("--track", "linear-gradient(to right,hsl(" + h + ",0%," + l + "%),hsl(" + h + ",100%," + l + "%))");
            rl.style.setProperty("--track", "linear-gradient(to right,#000,hsl(" + h + "," + s + "%,50%),#fff)");
            rh.value = h; rs.value = s; rl.value = l;
            chipLabel.textContent = value;
            chipSub.textContent = L.custom;
            native.value = value.toLowerCase();
            if (!fromHexInput) hexInput.value = value;
            buttons.forEach(function (b) { var on = b.getAttribute("data-hex") === value; b.classList.toggle("selected", on); b.setAttribute("aria-pressed", on ? "true" : "false"); });
        }

        function setValue(hex, notify) {
            if (!HEX.test(hex)) return;
            value = hex.toUpperCase();
            hsl = hexToHsl(value);
            paint(false);
            if (notify && opts.onChange) opts.onChange(value);
        }

        function fromSliders() {
            hsl = { h: clamp(+rh.value, 0, 360), s: clamp(+rs.value, 0, 100), l: clamp(+rl.value, 0, 100) };
            value = hslToHex(hsl.h, hsl.s, hsl.l);
            paint(false);
            if (opts.onChange) opts.onChange(value);
        }

        rh.addEventListener("input", fromSliders);
        rs.addEventListener("input", fromSliders);
        rl.addEventListener("input", fromSliders);
        native.addEventListener("input", function () { setValue(native.value, true); });
        hexInput.addEventListener("input", function () {
            var v = hexInput.value.trim();
            if (v && v[0] !== "#") v = "#" + v;
            if (HEX.test(v)) {
                value = v.toUpperCase();
                hsl = hexToHsl(value);
                paint(true);
                if (opts.onChange) opts.onChange(value);
            }
        });
        hexInput.addEventListener("blur", function () { hexInput.value = value; });

        paint(false);
        root.setValue = function (hex) { setValue(hex, false); };
        root.getValue = function () { return value; };
        return root;
    }

    window.AstaColorPicker = { create: create, hexToHsl: hexToHsl, hslToHex: hslToHex };
})();
