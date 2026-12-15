/**
 * dashboard/test/landing.static.test.mjs
 * -----------------------------------------------------------------------
 * Stage 10 - checks on the landing page ("من أنا؟" dialog) and its
 * translations that need no browser (the behaviour itself - ESC, focus,
 * keyboard, language switch, "ابدأ الآن", layout on phones - is exercised in
 * a real browser by landing.browser.test.mjs):
 *
 *   - Arabic and English dictionaries have exactly the same keys, none empty;
 *   - every translation key the landing page / user area asks for exists in the
 *     dictionaries, and no s_* key is left unused (the only exceptions are the
 *     status keys my.js builds as "s_" + status);
 *   - login.html has no unused element ids and no getElementById of a missing id;
 *   - the dialog is a proper labelled modal dialog with the six sections in order;
 *   - "do not invent features": every capability the popup mentions maps to a
 *     command that really exists in plugins/, and the popup makes no AI claims;
 *   - the popup is made of short pieces (no long paragraph), in natural Arabic and English.
 *
 * Run with: npm run test:landing-static
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let passed = 0, failed = 0;
function check(name, ok, detail = '') {
  if (ok) { console.log(`PASS - ${name}`); passed++; }
  else { console.log(`FAIL - ${name}${detail ? ' :: ' + detail : ''}`); failed++; }
}

// ---- load the two dictionaries exactly as the browser does ----
function loadDictionaries() {
  const dict = { ar: {}, en: {} };
  const win = {
    localStorage: { getItem: () => null, setItem() {} },
  };
  const docEl = { _a: {}, setAttribute(k, v) { this._a[k] = v; }, getAttribute(k) { return this._a[k]; } };
  const sandbox = { window: win, document: { documentElement: docEl }, localStorage: win.localStorage, navigator: { language: 'ar' }, console };
  sandbox.window = Object.assign(win, sandbox);
  vm.createContext(sandbox);
  vm.runInContext(read('dashboard/public/i18n.js'), sandbox);
  vm.runInContext(read('dashboard/public/i18n-saas.js'), sandbox);
  const I = sandbox.window.AstaI18n;
  return { I, docEl, dict };
}
const { I, docEl } = loadDictionaries();
const tr = (lang, key) => { docEl.setAttribute('lang', lang); return I.t(key); };

const saasSrc = read('dashboard/public/i18n-saas.js');
const splitAt = saasSrc.indexOf('extend("en"');
const keysOf = (src) => new Set([...src.matchAll(/\b(s_\w+)\s*:/g)].map((m) => m[1]));
const arKeys = keysOf(saasSrc.slice(0, splitAt)), enKeys = keysOf(saasSrc.slice(splitAt));
check('Arabic and English define exactly the same s_* keys', arKeys.size === enKeys.size && [...arKeys].every((k) => enKeys.has(k)), [...arKeys].filter((k) => !enKeys.has(k)).concat([...enKeys].filter((k) => !arKeys.has(k))).join(','));
check('no s_* translation is empty or missing (each key resolves to real text in both languages)', [...arKeys].every((k) => tr('ar', k) && tr('ar', k) !== k && tr('en', k) && tr('en', k) !== k));

const loginRaw = read('dashboard/public/login.html');
// comments (HTML and JS) may quote example markup such as data-i18n="<key>" - ignore them
const login = loginRaw.replace(/<!--[\s\S]*?-->/g, '').replace(/^[ \t]*\/\/.*$/gm, '').replace(/[ \t]\/\/ .*$/gm, '');
const myJs = read('dashboard/public/my.js');
const myHtml = read('dashboard/public/my.html');
const asked = new Set([
  ...[...login.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]),
  ...[...login.matchAll(/\bt\("([^"]+)"\)/g)].map((m) => m[1]),
  ...[...myJs.matchAll(/\bt\("([^"]+)"\)/g)].map((m) => m[1]),
]);
const missing = [...asked].filter((k) => {
  for (const lang of ['ar', 'en']) { const v = tr(lang, k); if (!v || v === k) return true; }
  return false;
});
check('every translation key used by login.html and the user area exists in Arabic AND English', missing.length === 0, missing.join(','));

// s_* keys built as "s_" + status by my.js
const DYNAMIC = new Set(['connected', 'connecting', 'reconnecting', 'pairing', 'logged_out', 'disconnected', 'running', 'stopped', 'starting', 'stopping', 'failed', 'healthy', 'recovering', 'degraded', 'down', 'stopped_h'].map((x) => `s_${x}`));
check('my.js really builds status keys as "s_" + status (so the exceptions below are real)', /"s_"\s*\+/.test(myJs));
const literal = (k) => new RegExp(`["'\`]${k}["'\`]`).test(login + myJs + myHtml);
const unusedKeys = [...arKeys].filter((k) => !literal(k) && !DYNAMIC.has(k));
check('no s_* translation key is unused', unusedKeys.length === 0, unusedKeys.join(','));

// ---- login.html: ids ----
const ids = [...login.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
const script = (login.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';
const refs = new Set([
  ...[...script.matchAll(/\$\("([^"]+)"\)|getElementById\("([^"]+)"\)/g)].map((m) => m[1] || m[2]),
  ...[...login.matchAll(/\b(?:for|aria-controls|aria-labelledby|aria-describedby)="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)),
]);
const unusedIds = ids.filter((i) => !refs.has(i));
const dangling = [...refs].filter((i) => !ids.includes(i));
check('login.html has no unused element id', unusedIds.length === 0, unusedIds.join(','));
check('login.html never looks up an id that does not exist', dangling.length === 0, dangling.join(','));
check('login.html has no duplicate ids', new Set(ids).size === ids.length);
check('login.html has a single dialog implementation (one keydown handler, one open/close pair)', (script.match(/function openWho/g) || []).length === 1 && (script.match(/function closeWho/g) || []).length === 1 && (script.match(/addEventListener\("keydown"/g) || []).length === 1);

// ---- the dialog structure ----
check('the dialog is a labelled, described modal dialog', /role="dialog"/.test(login) && /aria-modal="true"/.test(login) && /aria-labelledby="whoTitle"/.test(login) && /aria-describedby="whoIntro"/.test(login));
check('both entry points (floating button and the hero link) are wired to the same dialog', /id="whoBtn"[^>]*aria-controls="whoOverlay"/.test(login) && /id="whoInline"[^>]*aria-controls="whoOverlay"/.test(login) && /openWho\(\$\("whoBtn"\)\)/.test(login) && /openWho\(\$\("whoInline"\)\)/.test(login));
const headings = [...login.matchAll(/<h3><span aria-hidden="true">([^<]+)<\/span><span data-i18n="([^"]+)">/g)].map((m) => [m[1], m[2]]);
check('six sections, in the required order, with the required emoji: 🤖 ⚙️ 📱 🎛️ 💻 🚀', JSON.stringify(headings.map((h) => h[0])) === JSON.stringify(['🤖', '⚙️', '📱', '🎛️', '💻', '🚀']) && JSON.stringify(headings.map((h) => h[1])) === JSON.stringify(['s_whoH1', 's_whoH2', 's_whoH3', 's_whoH4', 's_whoH5', 's_whoH6']), JSON.stringify(headings));
check('Arabic headings are exactly the requested questions', [tr('ar', 's_whoH1'), tr('ar', 's_whoH2'), tr('ar', 's_whoH3'), tr('ar', 's_whoH4'), tr('ar', 's_whoH5'), tr('ar', 's_whoH6')].join('|') === 'يعني إيه WhatsApp Bot؟|بيعمل إيه؟|هتبدأ إزاي؟|هتتحكم فيه منين؟|لازم أكون مبرمج؟|جاهز تبدأ؟', [1, 2, 3, 4, 5, 6].map((n) => tr('ar', 's_whoH' + n)).join('|'));
check('the "ابدأ الآن" button exists and the popup ends with it (sticky action bar after the scrolling part)', tr('ar', 's_whoStart') === 'ابدأ الآن' && login.indexOf('id="whoScroll"') < login.indexOf('id="whoStart"') && /class="who-actions"/.test(login));
check('the popup itself has ESC handling, focus restore, focus wrap and makes the page behind it inert', /"Escape"/.test(script) && /lastFocus\.focus\(\)/.test(script) && /e\.key !== "Tab"/.test(script) && /\.inert = on/.test(script));

// ---- content: no invented features ----
const whoKeys = ['s_whoTitle', 's_whoIntro', 's_whoB1', 's_whoDo1', 's_whoDo2', 's_whoDo3', 's_whoNote', 's_whoStep1', 's_whoStep2', 's_whoStep3', 's_whoB4', 's_whoB4b', 's_whoB5', 's_whoB6', 's_whoInline'];
const whoText = (lang) => whoKeys.map((k) => tr(lang, k)).join('\n');
check('no AI / "does everything" claims in either language', !/\bAI\b|GPT|artificial|ذكاء\s*(اصطناعي|صناعي)|بيعمل كل حاجة|أي حاجة تطلبها|does everything/i.test(whoText('ar') + whoText('en')));
check('it says plainly that the bot only runs a fixed set of commands (both languages)', /أوامر محددة بس/.test(tr('ar', 's_whoNote')) && /fixed set of commands/.test(tr('en', 's_whoNote')));
const pluginSrc = [];
const walk = (d) => { for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) { const p = `${d}/${e.name}`; if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js')) pluginSrc.push(read(p)); } };
walk('plugins');
const hasCommand = (cmd) => pluginSrc.some((s) => new RegExp(`command\\s*:\\s*(\\[[^\\]]*)?["'\`]${cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'\`]`).test(s));
const claims = {
  'group management (mention everyone, remove members, promote/demote admins, open/lock chat, invite link)': ['منشن', 'طرد', 'ادمن', 'خفض', 'شات', 'لينك'],
  'downloads from YouTube/TikTok/Instagram': ['تحميل'],
  'images/videos to stickers, sticker to image': ['stick', 'toimg'],
  'text to speech': ['انطق'],
  'games: XO, number guessing, bomb': ['اكس', 'تخمين', 'قنبلة'],
  'welcome messages': ['ترحيب'],
  'a command list you can ask for ("اوامر")': ['اوامر'],
};
for (const [claim, cmds] of Object.entries(claims)) {
  const absent = cmds.filter((c) => !hasCommand(c));
  check(`the popup's claim "${claim}" is backed by real commands in plugins/`, absent.length === 0, `missing: ${absent.join(',')}`);
}
const downloadSrc = pluginSrc.find((s) => /command\s*:\s*["']تحميل["']/.test(s)) || '';
check('the download claim names only sites the download command really supports (YouTube, TikTok, Instagram)', /يوتيوب|youtube/i.test(downloadSrc) && /تيك ?توك|tiktok/i.test(downloadSrc) && /انستغرام|إنستغرام|instagram/i.test(downloadSrc));
const dashboardSrc = read('dashboard/lib/my-routes.js') + myJs;
check('the control-panel claims exist in the user area: start/stop, settings + prefix, commands on/off, status, statistics, logs', ['/api/my/bot/', '/api/my/settings', '/api/my/plugins/toggle', '/api/my/stats', '/api/my/logs', '/api/my/whatsapp/pair'].every((r) => dashboardSrc.includes(r)) && /prefix/.test(myJs));

// ---- shape of the text ----
const parts = whoKeys.filter((k) => k !== 's_whoInline');
const longest = Math.max(...parts.flatMap((k) => ['ar', 'en'].map((l) => tr(l, k).length)));
check('the popup is made of short pieces (no piece longer than 260 characters)', longest <= 260, `longest=${longest}`);
check('Arabic popup text is Arabic (Egyptian, not English)', parts.every((k) => /[\u0600-\u06FF]/.test(tr('ar', k))));
check('English popup text is English (the only Arabic is the quoted command name)', parts.every((k) => !/[\u0600-\u06FF]/.test(tr('en', k).replace(/"[\u0600-\u06FF]+"/g, ''))));
check('Arabic and English popup texts are different strings', parts.every((k) => tr('ar', k) !== tr('en', k)));
check('Arabic text uses the Egyptian voice (e.g. "هتبدأ إزاي" / "لأ خالص"), English is natural (contractions)', /لأ خالص/.test(tr('ar', 's_whoB5')) && /I'm not a real person/.test(tr('en', 's_whoB1')) && /Hi 👋 I'm Khalid/.test(tr('en', 's_whoTitle')));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
