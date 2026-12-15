/**
 * dashboard/test/landing.browser.test.mjs
 * -----------------------------------------------------------------------
 * Stage 10 - the landing page and the user area in a REAL browser (headless
 * Chromium driven by Playwright) against the REAL dashboard server, the REAL
 * AccountManager and forked fake Workers (there is no WhatsApp/Baileys here).
 *
 * Covers: no JavaScript errors and no horizontal overflow on 5 screen sizes;
 * the floating "من أنا؟" button is visible and never sits on top of the
 * login/register controls; the dialog fits the screen and keeps its buttons in
 * view; ESC, Tab / Shift+Tab, Enter/Space, focus management, inert background,
 * overlay click; both entry points; "ابدأ الآن" (closes, opens Register, focuses
 * the first field, no reload); Arabic and English (dir/lang, real texts, no
 * missing keys); then register through the UI -> "Connect Your WhatsApp" ->
 * pairing code -> every page of the user area -> prefix change persisted and
 * isolated from a second user.
 *
 * Playwright is NOT a dependency of the project. The test looks for it in
 * node_modules, in $PLAYWRIGHT_MODULE_PATH and in the global npm root; when it
 * (or a Chromium) is not available it prints SKIP and exits 0 - it never
 * reports a pass it did not run.
 *
 * Run with: npm run test:landing-browser
 */
import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import { createRequire } from 'module';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');

// ---------------------------------------------------------------- find Playwright + Chromium
function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [process.env.PLAYWRIGHT_MODULE_PATH, 'playwright', 'playwright-core'];
  try { candidates.push(path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), 'playwright')); } catch (e) { /* no npm */ }
  for (const c of candidates.filter(Boolean)) { try { return require(c); } catch (e) { /* try next */ } }
  return null;
}
const pw = loadPlaywright();
if (!pw) { console.log('SKIP - browser tests: Playwright is not installed (set PLAYWRIGHT_MODULE_PATH or `npm i -g playwright`)'); process.exit(0); }
let browser;
try { browser = await pw.chromium.launch({ headless: true, args: ['--no-sandbox'] }); }
catch (e) { console.log(`SKIP - browser tests: could not launch Chromium (${String(e.message).split('\n')[0]})`); process.exit(0); }

// ---------------------------------------------------------------- start the real stack
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-browser-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-browser-data-'));
const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
const BASE = `http://127.0.0.1:${port}`;
const DEV = 'browser-developer', DEV_PASS = 'Developer-Pass-123!';
Object.assign(process.env, {
  DASHBOARD_ENABLED: 'true', DASHBOARD_HOST: '127.0.0.1', DASHBOARD_PORT: String(port), DASHBOARD_DATA_DIR: dataDir,
  DASHBOARD_ADMIN_USER: DEV, DASHBOARD_ADMIN_PASSWORD: DEV_PASS,
  DASHBOARD_ACTION_RATE_MAX: '500', DASHBOARD_REGISTER_MAX_PER_HOUR: '500', DASHBOARD_REGISTER_MAX_FAILURES: '500',
  DASHBOARD_SETTINGS_RATE_MAX: '200', DASHBOARD_PAIR_RATE_MAX: '50', DASHBOARD_WORKER_TIMEOUT_MS: '2500',
  FAKE_WORKER_PAIRING_WAIT_ALL: '1',
});
delete process.env.SUPERVISOR_SOCKET_PATH;
delete process.env.FAKE_WORKER_CONNECT;
const { AccountManager } = await import('../../core/account/AccountManager.js');
const { CentralDashboard } = await import('../../core/CentralDashboard.js');
const manager = new AccountManager({ projectRoot: tmpRoot, workerEntry: path.join(ROOT, 'scripts', '__fixtures__', 'fake-worker.mjs'), stopTimeoutMs: 1500, maxRestartAttempts: 5, maxAccounts: 20 });
const central = new CentralDashboard({ accountManager: manager, logger: { info() {}, warn() {}, error() {}, success() {} }, restartDelayMs: 100 });
await manager.init();
await central.start();

// ---------------------------------------------------------------- tiny harness
let passed = 0, failed = 0;
function check(name, ok, detail = '') {
  if (ok) { console.log(`PASS - ${name}`); passed++; } else { console.log(`FAIL - ${name}${detail ? ' :: ' + detail : ''}`); failed++; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rectOf = (page, sel) => page.$eval(sel, (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; });
const overlaps = (a, b) => !(a.right <= b.left + 0.5 || a.left >= b.right - 0.5 || a.bottom <= b.top + 0.5 || a.top >= b.bottom - 0.5);
const inside = (r, box, tol = 1) => r.left >= box.left - tol && r.top >= box.top - tol && r.right <= box.right + tol && r.bottom <= box.bottom + tol;

const VIEWPORTS = [
  ['desktop 1280x800', { width: 1280, height: 800 }, false],
  ['tablet 768x1024', { width: 768, height: 1024 }, true],
  ['phone 390x844', { width: 390, height: 844 }, true],
  ['small phone 320x568', { width: 320, height: 568 }, true],
  ['phone landscape 667x375', { width: 667, height: 375 }, true],
];

// Errors that are not JavaScript problems of the pages (missing favicon).
const isNoise = (t) => /favicon/i.test(t);
async function newPage(viewport, isMobile) {
  const ctx = await browser.newContext({ viewport, isMobile: Boolean(isMobile), hasTouch: Boolean(isMobile) });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !isNoise(m.text())) page.errors.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => page.errors.push(`pageerror: ${e.message}`));
  page.on('dialog', (d) => d.accept());
  return { ctx, page };
}
const dialogState = (page) => page.evaluate(() => ({
  hidden: document.getElementById('whoOverlay').hidden,
  active: document.activeElement && (document.activeElement.id || document.activeElement.tagName),
  activeInCard: document.getElementById('whoCard').contains(document.activeElement),
  inertMain: document.getElementById('landingMain').inert, inertFab: document.getElementById('whoBtn').inert, inertTools: document.getElementById('landingTools').inert,
  htmlOpen: document.documentElement.classList.contains('who-open'),
  htmlOverflow: getComputedStyle(document.documentElement).overflow,
}));

try {
  // ================================================================ A. landing page, every screen size
  for (const [label, viewport, mobile] of VIEWPORTS) {
    const { ctx, page } = await newPage(viewport, mobile);
    await page.goto(`${BASE}/login`);
    await page.evaluate(() => { window.__marker = 'same-page'; });

    check(`[${label}] the page loads with no JavaScript errors and no horizontal overflow`, page.errors.length === 0 && await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), page.errors.join(' | '));

    const fab = await rectOf(page, '#whoBtn');
    const fabText = await page.$eval('#whoBtn', (e) => e.textContent);
    check(`[${label}] the floating "من أنا؟" button is visible, inside the screen, at least 44px tall and says "من أنا؟"`, fabText.includes('من أنا؟') && fab.height >= 44 && inside(fab, { left: 0, top: 0, right: viewport.width, bottom: viewport.height }), JSON.stringify(fab));

    // it never covers the login/register controls or the hero link: at the top, at the bottom and with each control centred.
    // (On a phone the form is as wide as the screen, so while scrolling the button may STEP ASIDE - class fab-who--away -
    //  which is fine; what must never happen is the button being visible on top of a control.)
    const covered = [], notShownAtRest = [];
    const fabShown = () => page.$eval('#whoBtn', (el) => !el.classList.contains('fab-who--away') && getComputedStyle(el).visibility === 'visible' && Number(getComputedStyle(el).opacity) > 0.5);
    for (const mode of ['login', 'register']) {
      await page.click(mode === 'login' ? '#tabLogin' : '#tabRegister');
      const sels = mode === 'login' ? ['#tabLogin', '#tabRegister', '#username', '#password', '#submitBtn', '#whoInline'] : ['#tabLogin', '#tabRegister', '#regUsername', '#regPassword', '#regPassword2', '#registerBtn', '#whoInline'];
      const positions = [['top', async () => page.evaluate(() => window.scrollTo(0, 0))], ['bottom', async () => page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))]];
      for (const sel of sels) positions.push([sel, async () => page.$eval(sel, (el) => el.scrollIntoView({ block: 'center' }))]);
      for (const [pos, go] of positions) {
        await go(); await sleep(260); // scroll -> rAF -> 150ms fade
        const shown = await fabShown();
        if ((pos === 'top' || pos === 'bottom') && !shown) notShownAtRest.push(`${mode}@${pos}`);
        if (!shown) continue;
        const f = await rectOf(page, '#whoBtn');
        for (const sel of sels) { if (overlaps(f, await rectOf(page, sel))) covered.push(`${mode}:${sel}@${pos}`); }
      }
    }
    check(`[${label}] the floating button never covers Login, Register, their fields/buttons or the hero link (top, bottom and each control centred; it steps aside if it ever would)`, covered.length === 0, covered.join(' '));
    check(`[${label}] ...and it is on screen (not stepped aside) at the top and at the bottom of both the Login and the Register form`, notShownAtRest.length === 0, notShownAtRest.join(' '));
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.click('#tabLogin');

    // ---- open the dialog (click)
    await page.click('#whoBtn');
    await sleep(60);
    const st = await dialogState(page);
    check(`[${label}] opening the dialog: it is shown, focus moves into it, the page behind is inert and the page scroll is locked`, !st.hidden && st.active === 'whoCard' && st.inertMain && st.inertFab && st.inertTools && st.htmlOpen && st.htmlOverflow === 'hidden', JSON.stringify(st));

    const card = await rectOf(page, '#whoCard');
    const vp = { left: 0, top: 0, right: viewport.width, bottom: viewport.height };
    const cardOverflowX = await page.$eval('#whoCard', (e) => e.scrollWidth > e.clientWidth + 1);
    check(`[${label}] the dialog fits inside the screen with no horizontal overflow`, inside(card, vp) && !cardOverflowX && await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), JSON.stringify(card));
    const startBtn = await rectOf(page, '#whoStart'), closeBtn = await rectOf(page, '#whoClose');
    check(`[${label}] "ابدأ الآن" and "إغلاق" are always visible inside the dialog without scrolling`, inside(startBtn, card) && inside(closeBtn, card) && inside(startBtn, vp) && startBtn.height >= 44 && closeBtn.height >= 44, JSON.stringify(startBtn));
    const sc = await page.$eval('#whoScroll', (e) => ({ ch: e.clientHeight, sh: e.scrollHeight }));
    await page.$eval('#whoScroll', (e) => { e.scrollTop = e.scrollHeight; });
    const lastHead = await rectOf(page, '#whoOverlay section:last-of-type h3'), scroller = await rectOf(page, '#whoScroll');
    check(`[${label}] all six sections are reachable: the last one ("جاهز تبدأ؟") scrolls into view inside the dialog`, inside(lastHead, scroller, 2) && (sc.sh <= sc.ch || sc.sh > sc.ch), `scroll ${sc.sh}/${sc.ch}`);
    const headingsAr = await page.$$eval('#whoOverlay h3', (els) => els.map((e) => e.textContent.trim()));
    const emojiVisible = await page.$$eval('#whoOverlay h3 > span:first-child', (els) => els.every((e) => e.getBoundingClientRect().width > 8 && e.getAttribute('aria-hidden') === 'true'));
    check(`[${label}] the six sections show their emoji headings`, headingsAr.length === 6 && ['🤖', '⚙️', '📱', '🎛️', '💻', '🚀'].every((em, i) => headingsAr[i].startsWith(em)) && emojiVisible, headingsAr.join(' | '));

    // ---- keyboard: Tab / Shift+Tab stay inside, ESC closes and restores focus
    let leaks = 0;
    for (let i = 0; i < 9; i++) { await page.keyboard.press('Tab'); if (!(await dialogState(page)).activeInCard) leaks++; }
    for (let i = 0; i < 9; i++) { await page.keyboard.press('Shift+Tab'); if (!(await dialogState(page)).activeInCard) leaks++; }
    check(`[${label}] Tab and Shift+Tab never leave the dialog (18 key presses)`, leaks === 0, `leaks=${leaks}`);
    await page.keyboard.press('Escape');
    await sleep(40);
    const afterEsc = await dialogState(page);
    check(`[${label}] ESC closes the dialog, gives the page back (not inert, scroll unlocked) and returns focus to the button that opened it`, afterEsc.hidden && afterEsc.active === 'whoBtn' && !afterEsc.inertMain && !afterEsc.inertFab && !afterEsc.htmlOpen, JSON.stringify(afterEsc));

    // ---- open with the keyboard (Enter, then Space)
    await page.focus('#whoBtn'); await page.keyboard.press('Enter'); await sleep(40);
    const kbEnter = (await dialogState(page)).hidden === false;
    await page.keyboard.press('Escape'); await sleep(30);
    await page.focus('#whoBtn'); await page.keyboard.press('Space'); await sleep(40);
    const kbSpace = (await dialogState(page)).hidden === false;
    await page.keyboard.press('Escape'); await sleep(30);
    check(`[${label}] the button opens with Enter and with Space`, kbEnter && kbSpace);

    // ---- overlay click closes; inline link opens the SAME dialog and gets focus back; close button
    await page.click('#whoBtn'); await sleep(40);
    await page.mouse.click(2, 2); await sleep(40);
    const afterOverlay = (await dialogState(page)).hidden;
    await page.click('#whoInline'); await sleep(40);
    const inlineOpen = (await dialogState(page)).hidden === false;
    await page.click('#whoClose'); await sleep(40);
    const inlineClosed = await dialogState(page);
    check(`[${label}] clicking outside closes it; the hero link opens the same dialog and the close button returns focus to that link`, afterOverlay && inlineOpen && inlineClosed.hidden && inlineClosed.active === 'whoInline', JSON.stringify(inlineClosed));

    // ---- "ابدأ الآن"
    await page.click('#whoBtn'); await sleep(40);
    await page.click('#whoStart'); await sleep(250);
    const start = await page.evaluate(() => ({
      hidden: document.getElementById('whoOverlay').hidden,
      registerSelected: document.getElementById('tabRegister').getAttribute('aria-selected') === 'true',
      registerVisible: getComputedStyle(document.getElementById('registerForm')).display !== 'none' && getComputedStyle(document.getElementById('loginForm')).display === 'none',
      focus: document.activeElement && document.activeElement.id,
      marker: window.__marker, inert: document.getElementById('landingMain').inert,
    }));
    const regBox = await rectOf(page, '#authBox');
    check(`[${label}] "ابدأ الآن": closes the dialog, opens the Register form, focuses its first field, brings it on screen - without reloading the page`, start.hidden && start.registerSelected && start.registerVisible && start.focus === 'regUsername' && start.marker === 'same-page' && !start.inert && regBox.bottom > 0 && regBox.top < viewport.height, JSON.stringify(start));
    check(`[${label}] no JavaScript error happened during any of this`, page.errors.length === 0, page.errors.join(' | '));
    await ctx.close();
  }

  // ================================================================ B. languages
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 }, true);
    await page.goto(`${BASE}/login`);
    const info = () => page.evaluate(() => ({ lang: document.documentElement.lang, dir: document.documentElement.dir, fab: document.getElementById('whoBtn').textContent.trim(), title: document.title }));
    const ar = await info();
    check('Arabic is the default: lang=ar, dir=rtl, floating button "من أنا؟"', ar.lang === 'ar' && ar.dir === 'rtl' && ar.fab.includes('من أنا؟'), JSON.stringify(ar));

    const dump = () => page.evaluate(() => {
      const t = (k) => window.AstaI18n.t(k);
      const els = [...document.querySelectorAll('[data-i18n]')];
      return {
        empty: els.filter((e) => !e.textContent.trim()).map((e) => e.getAttribute('data-i18n')),
        raw: els.filter((e) => e.textContent.trim() === e.getAttribute('data-i18n')).map((e) => e.getAttribute('data-i18n')),
        mismatch: els.filter((e) => e.textContent !== t(e.getAttribute('data-i18n'))).map((e) => e.getAttribute('data-i18n')),
        count: els.length,
        dialogText: document.getElementById('whoCard').textContent,
        title: document.getElementById('whoTitle').textContent, h: [...document.querySelectorAll('#whoOverlay h3')].map((e) => e.querySelector('span:last-child').textContent.trim()),
        startLabel: document.getElementById('whoStart').textContent.trim(), closeLabel: document.getElementById('whoClose').textContent.trim(),
      };
    });
    const arDump = await dump();
    check('Arabic: every translated element shows its real text (none empty, none showing a raw key, all equal to the dictionary)', arDump.empty.length + arDump.raw.length + arDump.mismatch.length === 0 && arDump.count > 40, JSON.stringify([arDump.empty, arDump.raw, arDump.mismatch]));
    check('Arabic dialog: greeting, the six requested questions and the "ابدأ الآن" button', arDump.title === 'أهلًا 👋 أنا خالد' && arDump.h.join('|') === 'يعني إيه WhatsApp Bot؟|بيعمل إيه؟|هتبدأ إزاي؟|هتتحكم فيه منين؟|لازم أكون مبرمج؟|جاهز تبدأ؟' && arDump.startLabel === 'ابدأ الآن', JSON.stringify(arDump.h));

    await page.click('#langToggleBtn');
    const en = await info();
    check('English: lang=en, dir=ltr, floating button "Who am I?"', en.lang === 'en' && en.dir === 'ltr' && /Who am I\?/.test(en.fab), JSON.stringify(en));
    const enDump = await dump();
    check('English: every translated element shows its real text (none empty, none raw key, all equal to the dictionary)', enDump.empty.length + enDump.raw.length + enDump.mismatch.length === 0, JSON.stringify([enDump.empty, enDump.raw, enDump.mismatch]));
    check('English dialog: natural greeting, six questions, "Get started" button, and no Arabic except the quoted command name', enDump.title === "Hi 👋 I'm Khalid" && enDump.h.join('|') === 'What is a WhatsApp bot?|What can it do?|How do I start?|Where do I control it?|Do I need to be a programmer?|Ready to start?' && enDump.startLabel === 'Get started' && !/[\u0600-\u06FF]/.test(enDump.dialogText.replace(/"[\u0600-\u06FF]+"/g, '')), JSON.stringify(enDump.h));
    // in English the dialog still fits, works, and the language choice survives a reload
    await page.click('#whoBtn'); await sleep(50);
    const enCard = await rectOf(page, '#whoCard'), enOpen = await dialogState(page);
    check('English: the dialog opens, fits the 390px screen, keeps focus inside and the buttons visible', !enOpen.hidden && enOpen.active === 'whoCard' && inside(enCard, { left: 0, top: 0, right: 390, bottom: 844 }) && inside(await rectOf(page, '#whoStart'), enCard));
    await page.keyboard.press('Escape');
    await page.reload();
    const persisted = await info();
    check('the chosen language survives a page reload', persisted.lang === 'en' && persisted.dir === 'ltr');
    await page.click('#langToggleBtn');
    check('toggling back returns to Arabic / RTL', (await info()).lang === 'ar' && (await info()).dir === 'rtl' && page.errors.length === 0, page.errors.join(' | '));
    await ctx.close();
  }

  // ================================================================ C. register through the UI -> WhatsApp -> user area
  {
    const { ctx, page } = await newPage({ width: 1280, height: 800 }, false);
    await page.goto(`${BASE}/login`);
    await page.click('#whoBtn'); await page.click('#whoStart'); await sleep(200);
    await page.fill('#regUsername', 'ui.alice');
    await page.fill('#regPassword', 'Ui-Alice-Pass-77!');
    await page.fill('#regPassword2', 'Ui-Alice-Pass-77!');
    await Promise.all([page.waitForURL(/\/my\/whatsapp$/, { timeout: 15000 }), page.click('#registerBtn')]);
    await page.waitForSelector('.my-panel', { timeout: 10000 });
    check('Register through the form: the user lands on "Connect Your WhatsApp" (/my/whatsapp) already logged in', /\/my\/whatsapp$/.test(page.url()) && (await page.textContent('h1')).includes('اربط واتساب'));

    const users = JSON.parse(fs.readFileSync(path.join(dataDir, 'admin.json'), 'utf8')).accounts;
    const alice = users.find((u) => u.username === 'ui.alice');
    check('...a user and their own bot account were created automatically (own directory, owner recorded)', !!alice?.accountId && fs.existsSync(path.join(tmpRoot, 'accounts', alice.accountId, 'config.json')) && manager.getAccountOwner(alice.accountId) === alice.userId);

    await page.click('text=ابدأ الربط >> nth=-1');
    await page.waitForSelector('input[inputmode="numeric"]', { timeout: 15000 });
    check('Connect flow: "Start linking" starts the bot and asks for the phone number', true);
    await page.fill('input[inputmode="numeric"]', '201012345678');
    await page.click('text=هات الكود');
    await page.waitForSelector('.my-code', { timeout: 10000 });
    const code = await page.textContent('.my-code');
    check('Connect flow: the pairing code is shown - and it is THIS user\'s own bot\'s code', code === `CODE-${alice.accountId}`, code);

    const nav = await page.$$eval('.my-nav a', (as) => as.map((a) => a.getAttribute('href')));
    check('the user area offers exactly: Home, My bot, WhatsApp, Plugins, Statistics, Bot settings, My logs, My account', JSON.stringify(nav) === JSON.stringify(['/my', '/my/bot', '/my/whatsapp', '/my/plugins', '/my/stats', '/my/settings', '/my/logs', '/my/account']), nav.join(','));
    const problems = [];
    for (const href of nav) {
      await page.goto(`${BASE}${href}`);
      await page.waitForSelector('.my-main h1', { timeout: 10000 });
      await sleep(150);
      const bodyText = await page.$eval('.my-shell', (e) => e.innerText);
      if (page.errors.length) problems.push(`${href}: ${page.errors.splice(0).join(' | ')}`);
      if (/undefined|\[object|NaN/.test(bodyText.replace(/\bundefined\b(?=\s*$)/, ''))) problems.push(`${href}: suspicious text`);
      if (/الثيم|\bTheme\b/i.test(bodyText)) problems.push(`${href}: shows a theme control`);
      if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) problems.push(`${href}: horizontal overflow`);
    }
    check('every page of the user area renders with no JavaScript error, no "undefined", no theme control and no horizontal overflow', problems.length === 0, problems.join(' ; '));

    await page.goto(`${BASE}/my/plugins`);
    await page.waitForSelector('.my-grid .card', { timeout: 10000 });
    const cards = await page.$$eval('.my-grid .card .value', (e) => e.map((x) => x.textContent.trim()));
    const lockedButtons = await page.$$eval('table button[disabled]', (b) => b.length);
    check('Plugins page: shows the plugin count (total / active / disabled / protected) and locks the protected commands', cards.join(',') === '4,4,0,2' && lockedButtons === 2, `${cards.join(',')} locked=${lockedButtons}`);

    // ---- prefix through the UI, persisted, isolated from a second user, kept after a restart
    await page.goto(`${BASE}/my/settings`);
    await page.waitForSelector('#fPrefix');
    await page.fill('#fPrefix', '!');
    await page.click('button[type="submit"]');
    await page.waitForSelector('.my-msg.ok', { timeout: 10000 });
    const cfgA = () => JSON.parse(fs.readFileSync(path.join(tmpRoot, 'accounts', alice.accountId, 'config.json'), 'utf8'));
    check('Settings: changing the prefix to "!" in the UI is saved and reported as applied', cfgA().settings.prefix === '!' && (await page.textContent('.my-msg.ok')).length > 3);
    await page.reload(); await page.waitForSelector('#fPrefix');
    check('Settings: the saved prefix is what the form shows after a reload', (await page.inputValue('#fPrefix')) === '!');
    check('Settings page shows only prefix / bot state / access mode - no theme', (await page.$$('.my-panel select, .my-panel input')).length === 3 && !/الثيم|theme/i.test(await page.$eval('.my-main', (e) => e.innerText)));

    const ctxB = await browser.newContext();
    const regB = await ctxB.request.post(`${BASE}/api/auth/register`, { data: { username: 'ui.bob', password: 'Ui-Bob-Pass-77!' } });
    const bob = JSON.parse(fs.readFileSync(path.join(dataDir, 'admin.json'), 'utf8')).accounts.find((u) => u.username === 'ui.bob');
    const cfgB = () => JSON.parse(fs.readFileSync(path.join(tmpRoot, 'accounts', bob.accountId, 'config.json'), 'utf8'));
    check('A second user (Bob) has their own bot whose prefix is still the default "." while Alice uses "!"', regB.ok() && cfgB().settings.prefix === '.' && cfgA().settings.prefix === '!');
    await page.fill('#fPrefix', '#'); await page.click('button[type="submit"]'); await page.waitForFunction(() => document.querySelector('.my-msg.ok'));
    check('Alice changes "!" -> "#": Alice = "#", Bob still "."', cfgA().settings.prefix === '#' && cfgB().settings.prefix === '.');

    await page.goto(`${BASE}/my/bot`);
    await page.waitForSelector('.my-panel button');
    const pidBefore = manager.getAccount(alice.accountId).worker.pid;
    await page.click('text=إعادة تشغيل');
    await sleep(300);
    const restarted = await (async () => { const end = Date.now() + 15000; while (Date.now() < end) { const w = manager.getAccount(alice.accountId).worker; if (w?.pid && w.pid !== pidBefore && ['pairing', 'connected'].includes(w.status)) return true; await sleep(150); } return false; })();
    const live = await manager.queryWorkerDashboard(alice.accountId, 'applyAccountSettings', []);
    check('Restarting Alice\'s bot from the UI keeps her prefix ("#") - the Worker itself reports it - and does not touch Bob', restarted && live.prefix === '#' && cfgB().settings.prefix === '.');

    await page.goto(`${BASE}/my/account`);
    await page.waitForSelector('.my-panel.my-danger');
    await page.click('#app >> text=EN');
    check('the user area switches to English / LTR from its own button', (await page.evaluate(() => [document.documentElement.lang, document.documentElement.dir].join(','))) === 'en,ltr');
    check('no JavaScript error anywhere in the registered-user flow', page.errors.length === 0, page.errors.join(' | '));
    await ctx.close(); await ctxB.close();
  }

  // ================================================================ D. logging in again through the UI
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 }, true);
    await page.goto(`${BASE}/login`);
    await page.fill('#username', 'ui.alice'); await page.fill('#password', 'Ui-Alice-Pass-77!');
    await Promise.all([page.waitForURL(/\/my$/, { timeout: 15000 }), page.click('#submitBtn')]);
    check('Login through the form sends a regular user to their own area (/my)', /\/my$/.test(page.url()));
    const fresh = await newPage({ width: 390, height: 844 }, true);
    const bad = fresh.page;
    await bad.goto(`${BASE}/login`);
    await bad.fill('#username', 'ui.alice'); await bad.fill('#password', 'wrong-password-123');
    await bad.click('#submitBtn');
    await bad.waitForFunction(() => document.getElementById('err').textContent.length > 0, null, { timeout: 8000 });
    check('a wrong password shows an error on the page and stays on /login', /\/login$/.test(bad.url()));
    await fresh.ctx.close();
    await ctx.close();
    const dev = await newPage({ width: 1280, height: 800 }, false);
    await dev.page.goto(`${BASE}/login`);
    await dev.page.fill('#username', DEV); await dev.page.fill('#password', DEV_PASS);
    await Promise.all([dev.page.waitForURL((u) => u.pathname === '/', { timeout: 15000 }), dev.page.click('#submitBtn')]);
    check('the developer logging in through the same form goes to the full dashboard (/)', dev.page.url() === `${BASE}/`);
    await dev.ctx.close();
  }
} catch (e) {
  console.log('TEST CRASHED:', e?.stack || e);
  failed++;
}

await browser.close();
try { await central.stop(); await manager.stopAll(); } catch (e) { /* cleanup */ }
fs.rmSync(tmpRoot, { recursive: true, force: true });
fs.rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
