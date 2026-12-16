import fs from "fs";
import os from "os";
import path from "path";
import { startDashboard, stopDashboard } from "../server.js";

const PORT = 8802;
const BASE = `http://127.0.0.1:${PORT}`;
const USERNAME = "seoadmin";
const PASSWORD = "Seo-Pass-123!";

process.env.DASHBOARD_ENABLED = "true";
process.env.DASHBOARD_HOST = "127.0.0.1";
process.env.DASHBOARD_PORT = String(PORT);
process.env.DASHBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "asta-seo-"));
process.env.DASHBOARD_ADMIN_USER = USERNAME;
process.env.DASHBOARD_ADMIN_PASSWORD = PASSWORD;
process.env.DASHBOARD_REGISTRATION_ENABLED = "false";
process.env.PUBLIC_URL = "https://astabot.indevs.in";

const results = [];
function record(name, pass, notes = "") {
    results.push({ name, pass });
    console.log(`${pass ? "PASS" : "FAIL"} - ${name}${notes ? " :: " + notes : ""}`);
}

function mockContext() {
    return {
        getPlugins: () => ({}),
        getBotStatus: () => ({ online: true, uptimeSeconds: 1, pluginCount: 0, commandCount: 0 }),
        getStats: () => ({}),
        getPluginsSummary: () => [],
        exportPluginState: () => ({}),
        importPluginState: () => {},
    };
}

async function get(p, opts = {}) {
    const res = await fetch(BASE + p, { headers: opts.cookie ? { cookie: opts.cookie } : {}, redirect: "manual" });
    const body = await res.text();
    return { status: res.status, type: res.headers.get("content-type") || "", location: res.headers.get("location") || "", body };
}

async function main() {
    startDashboard(mockContext());
    await new Promise((r) => setTimeout(r, 600));

    const landing = await get("/");
    const h1s = landing.body.match(/<h1[\s>]/g) || [];
    record("Anonymous visitors get the landing page at / (200 HTML)", landing.status === 200 && landing.type.includes("text/html") && landing.body.includes("lp-hero"));
    record("The landing page has exactly one h1", h1s.length === 1, String(h1s.length));
    record("The landing page carries a unique title and a meta description", /<title>[^<]{20,}<\/title>/.test(landing.body) && /<meta name="description" content="[^"]{50,}"/.test(landing.body));
    record("The landing page has a canonical URL, Open Graph tags and a robots directive", landing.body.includes('<link rel="canonical" href="https://astabot.indevs.in/">') && landing.body.includes('property="og:title"') && landing.body.includes('property="og:url"') && /<meta name="robots" content="index/.test(landing.body));
    record("The landing page carries JSON-LD SoftwareApplication and FAQPage", landing.body.includes('"@type": "SoftwareApplication"') && landing.body.includes('"@type": "FAQPage"'));
    record("The landing page ships real Arabic body text (no JavaScript rendering needed)", landing.body.includes("بوت واتساب لكل مستخدم") && landing.body.includes("أسئلة شائعة"));
    record("The landing page keeps the dashboard design system (tokens, style, components, theme.js in head)", ["/assets/tokens.css", "/assets/style.css", "/assets/components.css", "/assets/landing.css"].every((f) => landing.body.includes(f)) && landing.body.slice(0, landing.body.indexOf("</head>")).includes('src="/assets/theme.js"'));
    record("The landing page has no HTML comments (repository rule)", !landing.body.includes("<!--"));

    const css = await get("/assets/landing.css");
    record("The landing stylesheet is served with a CSS content type", css.status === 200 && css.type.includes("text/css"));

    const login = await get("/login");
    record("Anonymous visitors still get the login page at /login", login.status === 200 && login.body.includes('class="auth-page"'));

    const robots = await get("/robots.txt");
    record("robots.txt is served as text/plain", robots.status === 200 && robots.type.includes("text/plain"));
    record("robots.txt allows crawlers, blocks the app and points at the sitemap", robots.body.includes("User-agent: *") && robots.body.includes("Allow: /") && robots.body.includes("Disallow: /api/") && robots.body.includes("Sitemap: https://astabot.indevs.in/sitemap.xml"));

    const sitemap = await get("/sitemap.xml");
    record("sitemap.xml is served as XML", sitemap.status === 200 && sitemap.type.includes("xml"));
    record("sitemap.xml lists the landing page and the guide", sitemap.body.includes("<loc>https://astabot.indevs.in/</loc>") && sitemap.body.includes("<loc>https://astabot.indevs.in/guide</loc>"));

    const guide = await get("/guide");
    record("The user guide is still public at /guide", guide.status === 200 && guide.type.includes("text/html"));

    const health = await get("/system/health");
    record("/system/health is untouched and still answers ok", health.status === 200 && health.body.includes('"alive"'));

    const api = await get("/api/status");
    record("The API still rejects anonymous callers with 401", api.status === 401);

    const loginRes = await fetch(BASE + "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
    });
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
    record("A dashboard user can still sign in", loginRes.status === 200 && Boolean(cookie));

    const dashboardRoot = await get("/", { cookie });
    record("Signed-in operators still get the dashboard at /", dashboardRoot.status === 200 && dashboardRoot.body.includes("/assets/app.js") && !dashboardRoot.body.includes("lp-hero"));

    const signedInLogin = await get("/login", { cookie });
    record("Signed-in operators are still sent away from /login", signedInLogin.status === 302 && signedInLogin.location === "/");

    await stopDashboard();
    const failed = results.filter((r) => !r.pass).length;
    console.log(`\n${results.length - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
    console.error(e);
    try { await stopDashboard(); } catch (err) {  }
    process.exit(1);
});
