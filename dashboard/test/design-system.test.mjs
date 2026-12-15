import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(here, "..", "public");
const dashRoot = path.join(here, "..");
const read = (f) => fs.readFileSync(path.join(pub, f), "utf8");

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
    if (ok) { console.log(`PASS - ${name}`); passed++; } else { console.log(`FAIL - ${name}${detail ? " :: " + detail : ""}`); failed++; }
};

const tokens = read("tokens.css");
const darkBlock = tokens.slice(0, tokens.indexOf('html[data-theme="light"]'));
const lightBlock = tokens.slice(tokens.indexOf('html[data-theme="light"]'));
const pages = fs.readdirSync(pub).filter((f) => f.endsWith(".html"));

const palette = { "--bg": "#04050F", "--bg-elevated": "#0A0D20", "--panel": "#0E1330", "--accent": "#E11D3F", "--accent-strong": "#FF5A73", "--cyan": "#3DB9E0", "--success": "#34D399", "--warning": "#FBBF24", "--danger": "#FF6B81" };
const missing = Object.entries(palette).filter(([k, v]) => !new RegExp(`${k}:\\s*${v}`, "i").test(darkBlock));
check("Red, black and navy palette is defined exactly in the dark theme tokens", missing.length === 0, missing.map((m) => m[0]).join(", "));

const sharedKeys = ["--bg", "--panel", "--text", "--text-dim", "--muted", "--accent", "--success", "--warning", "--danger", "--border", "--shadow-1", "--focus-ring"];
check("Light theme redefines every colour token it depends on", sharedKeys.every((k) => lightBlock.includes(k + ":")), sharedKeys.filter((k) => !lightBlock.includes(k + ":")).join(", "));

const lum = (hex) => {
    const h = hex.replace("#", "");
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const vars = (s) => Object.fromEntries([...s.matchAll(/--([\w-]+):\s*(#[0-9A-Fa-f]{6})/g)].map((m) => [m[1], m[2]]));
const dark = vars(darkBlock);
const light = { ...dark, ...vars(lightBlock) };
const weak = [];
for (const [name, v] of [["dark", dark], ["light", light]]) {
    for (const fg of ["text", "text-dim", "muted", "accent-strong", "success", "warning", "danger", "info"]) {
        for (const bg of ["bg", "panel", "panel-2"]) if (ratio(v[fg], v[bg]) < 4.5) weak.push(`${name}:${fg}/${bg}`);
    }
    if (ratio(v["on-accent"], v["accent-2"]) < 4.5) weak.push(`${name}:on-accent`);
    if (ratio(v["on-accent"], v["accent-deep"]) < 4.5) weak.push(`${name}:on-accent-deep`);
    if (ratio(v["on-danger"], v["danger"]) < 4.5) weak.push(`${name}:on-danger`);
}
check("Text, status colours and button labels reach WCAG AA contrast (4.5:1) in both themes", weak.length === 0, weak.join(", "));

check("Reduced-motion preference is honoured globally", /prefers-reduced-motion:\s*reduce/.test(tokens));

const cssFiles = fs.readdirSync(pub).filter((f) => f.endsWith(".css"));
const external = cssFiles.filter((f) => /@import|https?:\/\//.test(read(f)));
check("No stylesheet imports anything from the network", external.length === 0, external.join(", "));

const oldBrand = [...pages, ...fs.readdirSync(pub).filter((f) => /\.(css|js)$/.test(f))].filter((f) => /#e0293e|#a81f2e|#ff4757|rgba\(224,\s*41,\s*62/i.test(read(f)));
check("No leftover colours from the previous red theme", oldBrand.length === 0, oldBrand.join(", "));

const noLinks = pages.filter((p) => { const s = read(p); return !(s.includes("/assets/tokens.css") && s.includes("/assets/style.css") && s.includes("/assets/components.css")); });
check("Every page loads tokens.css, style.css and components.css", noLinks.length === 0, noLinks.join(", "));

const flash = pages.filter((p) => {
    const s = read(p);
    const head = s.slice(0, s.indexOf("</head>"));
    return !/<script src="\/assets\/theme\.js"><\/script>/.test(head);
});
check("theme.js runs synchronously in <head> on every page (no flash of the wrong theme)", flash.length === 0, flash.join(", "));

const themeJs = read("theme.js");
check("Theme choice is saved and defaults to dark", themeJs.includes("localStorage.setItem") && /systemTheme\(\) \{\s*return "dark";/.test(themeJs));

const noViewport = pages.filter((p) => !/viewport-fit=cover/.test(read(p)));
check("Every page declares a responsive viewport", noViewport.length === 0, noViewport.join(", "));

const rtl = pages.filter((p) => !/<html lang="ar" dir="rtl">/.test(read(p)));
check("Every page starts RTL/Arabic and the language switch flips direction", rtl.length === 0 && /dir/.test(read("i18n.js")), rtl.join(", "));

const server = fs.readFileSync(path.join(dashRoot, "server.js"), "utf8");
const app = read("app.js");
const navHrefs = [...app.matchAll(/\["(\/[a-z-]*)",\s*"nav\w+"/g)].map((m) => m[1]);
const unrouted = navHrefs.filter((h) => !server.includes(`"${h}":`));
check("Every sidebar link has a server route", unrouted.length === 0, unrouted.join(", "));
check("Smart Health Center page exists and is in the navigation", navHrefs.includes("/health") && fs.existsSync(path.join(pub, "health.html")));

const i18n = read("i18n.js") + read("i18n-platform.js") + app;
const used = new Set();
for (const f of ["index.html", "health.html"]) for (const m of read(f).matchAll(/\bt\("([A-Za-z0-9_]+)"\)/g)) used.add(m[1]);
for (const m of app.matchAll(/\bt\("([A-Za-z0-9_]+)"\)/g)) used.add(m[1]);
const untranslated = [...used].filter((k) => (i18n.match(new RegExp(`\\b${k}:`, "g")) || []).length < 2);
check("Every text key used by the shell, Overview and Health pages exists in Arabic and English", untranslated.length === 0, untranslated.join(", "));

const naInOverview = read("index.html").includes("notAvailable()") && read("health.html").includes("notAvailable()");
check("Missing data shows a Not Available label instead of invented numbers", naInOverview);

const jsFiles = ["app.js", "charts.js", "theme.js", "i18n-platform.js"];
const hardcodedNumbers = jsFiles.filter((f) => /Math\.random\(\)/.test(read(f)));
check("No random or placeholder data generators in dashboard scripts", hardcodedNumbers.length === 0 && !/Math\.random/.test(read("index.html") + read("health.html")));

const commentRe = /(^|[^:"'`\\])\/\/[^\n]*|\/\*[\s\S]*?\*\//;
const stripStrings = (s) => s.replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
const commented = [];
const scan = (dir, exts) => {
    for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        if (fs.statSync(p).isDirectory()) { if (!["node_modules", "test", "data"].includes(f)) scan(p, exts); continue; }
        if (!exts.some((e) => f.endsWith(e)) || f.endsWith("selftest.mjs")) continue;
        let s = fs.readFileSync(p, "utf8");
        if (f.endsWith(".html")) { if (/<!--/.test(s)) commented.push(path.relative(dashRoot, p)); continue; }
        if (f.endsWith(".css")) { if (/\/\*/.test(s)) commented.push(path.relative(dashRoot, p)); continue; }
        s = stripStrings(s).replace(/\/(?:\\.|[^\/\n\\])+\/[gimsuy]*/g, '""');
        if (commentRe.test(s)) commented.push(path.relative(dashRoot, p));
    }
};
scan(pub, [".js", ".css", ".html"]);
scan(path.join(dashRoot, "lib"), [".js"]);
if (/(^|\n)\s*\/\//.test(server) || /\/\*/.test(server.replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""'))) commented.push("server.js");
check("Dashboard code contains no comments", commented.length === 0, commented.join(", "));

const devText = [];
for (const f of ["i18n.js", "i18n-platform.js"]) {
    for (const m of read(f).matchAll(/:\s*"([^"\n]*)"/g)) if (/\/api\/|TODO|FIXME|localStorage|stack trace/i.test(m[1])) devText.push(m[1].slice(0, 40));
}
check("No developer-facing wording in interface text", devText.length === 0, devText.join(" | "));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
