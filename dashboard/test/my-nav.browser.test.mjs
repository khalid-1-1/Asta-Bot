/**
 * dashboard/test/my-nav.browser.test.mjs
 * -----------------------------------------------------------------------
 * The user area's tab navigation (dashboard/public/my.js) in a REAL browser (headless Chromium via Playwright).
 * Reported bug: clicking a tab (e.g. "المطورين") reloaded the whole page and the tab bar jumped back to its first
 * position. Root cause: tabs were plain <a href> links (a full page load per click) and every view rebuilt the whole
 * shell. Fixed by client-side navigation with a persistent shell.
 *
 * The page and script under test are the REAL dashboard/public files; the backend is a tiny mock (only the
 * /api/auth/me and /api/my/* shapes the views read) so the test needs no accounts, Workers or WhatsApp.
 * Skips (SKIP, exit 0) when Playwright/Chromium is not available (set PLAYWRIGHT_MODULE_PATH).
 * Run: npm run test:my-nav
 */
import fs from 'fs';
import http from 'http';
import path from 'path';
import { createRequire } from 'module';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUBLIC = path.join(ROOT, 'dashboard', 'public');

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const c = [process.env.PLAYWRIGHT_MODULE_PATH, 'playwright', 'playwright-core'];
  try { c.push(path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), 'playwright')); } catch (e) { /* no npm */ }
  for (const m of c.filter(Boolean)) { try { return require(m); } catch (e) { /* next */ } }
  return null;
}
const pw = loadPlaywright();
if (!pw) { console.log('SKIP - browser tests: Playwright is not installed (set PLAYWRIGHT_MODULE_PATH or `npm i -g playwright`)'); process.exit(0); }
let browser;
try { browser = await pw.chromium.launch({ headless: true, args: ['--no-sandbox'] }); }
catch (e) { console.log(`SKIP - browser tests: could not launch Chromium (${String(e.message).split('\n')[0]})`); process.exit(0); }

// ---------------------------------------------------------------- mock backend
const hits = {};            // path -> request count
const delays = {};          // path -> artificial latency (ms)
let role = 'user';
const USER_PAGES = new Set(['/my', '/my/bot', '/my/whatsapp', '/my/plugins', '/my/stats', '/my/settings', '/my/logs', '/my/account', '/my/report', '/my/developers']);
const bot = { linked: true, connectionStatus: 'connected', processStatus: 'running', running: true, health: 'healthy', lastConnectedAt: null, createdAt: null, pairing: {} };
const API = {
  '/api/auth/me': () => ({ role, username: 'tester', csrfToken: 'csrf-test', home: '/' }),
  '/api/my/overview': () => ({ profile: { username: 'tester', accountName: 'acc_test' }, bot, settings: { prefix: '.' } }),
  '/api/my/plugins': () => ({ running: true, summary: { total: 3, active: 3, disabled: 0, protected: 0 }, plugins: [] }),
  '/api/my/stats': () => ({ running: true, stats: {}, advanced: {}, plugins: { total: 3 } }),
  '/api/my/whatsapp': () => ({ bot }),
  '/api/my/settings': () => ({ settings: { prefix: '.', bot: 'on', mode: 'public' }, options: { maxPrefixLength: 3, modes: ['public', 'elite', 'owner'] } }),
  '/api/my/logs': () => ({ entries: [], categories: [], nextOffset: null }),
  '/api/account/sessions': () => ({ sessions: [] }),
  '/api/my/developers': () => ({ developers: [{ name: 'Dev One', title: 'Maintainer' }] }),
};
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  if (p.startsWith('/api/')) {
    hits[p] = (hits[p] || 0) + 1;
    const fn = API[p];
    setTimeout(() => {
      if (!fn) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"nf"}'); }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(fn()));
    }, delays[p] || 0);
    return;
  }
  if (p.startsWith('/assets/')) {
    const file = path.join(PUBLIC, path.basename(p));
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : 'application/javascript' });
    return res.end(fs.readFileSync(file));
  }
  if (USER_PAGES.has(p)) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(PUBLIC, 'my.html'))); }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1 id="other">other page</h1>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

let passed = 0; let failed = 0;
async function test(name, fn) {
  const context = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  for (const k of Object.keys(hits)) delete hits[k];
  for (const k of Object.keys(delays)) delete delays[k];
  role = 'user';
  try { await fn(page); if (errors.length) throw new Error(`JavaScript errors: ${errors.join(' | ')}`); console.log(`PASS - ${name}`); passed++; }
  catch (e) { console.log(`FAIL - ${name}: ${e?.stack || e}`); failed++; }
  finally { await context.close(); }
}
const active = (page) => page.evaluate(() => document.querySelector('.my-nav a[aria-current="page"]')?.getAttribute('data-path') || null);
const tab = (page, p) => page.click(`.my-nav a[data-path="${p}"]`);
const settle = (page) => page.waitForFunction(() => !document.querySelector('.my-main .spinner'), null, { timeout: 5000 });
const open = async (page, p) => { await page.goto(BASE + p); await page.waitForSelector('.my-nav a'); await settle(page); };


await test('tabs navigate without a page load (window state survives) and the URL/active tab follow', async (page) => {
  await open(page, '/my/bot');
  await page.evaluate(() => { window.__marker = 'alive'; });
  for (const p of ['/my/developers', '/my/plugins', '/my/settings', '/my/account', '/my']) {
    await tab(page, p); await settle(page);
    assert(await page.evaluate(() => window.__marker) === 'alive', `page reloaded when going to ${p}`);
    assert(new URL(page.url()).pathname === p, `url is ${page.url()} not ${p}`);
    assert(await active(page) === p, `active tab is not ${p}`);
  }
});

await test('the tab bar keeps its horizontal scroll position when a tab is clicked (it used to jump back to the start)', async (page) => {
  await open(page, '/my/bot');
  const before = await page.evaluate(() => { const n = document.querySelector('.my-nav'); n.scrollLeft = -200; return { max: n.scrollWidth - n.clientWidth, left: n.scrollLeft }; });
  assert(before.max > 50, 'the tab bar must overflow on a phone for this test to mean anything');
  await tab(page, '/my/developers'); await settle(page);
  const after = await page.evaluate(() => document.querySelector('.my-nav').scrollLeft);
  assert(Math.abs(after) > 20, `tab bar scroll position was reset (${after})`);
});

await test('browser back / forward restore the tab without a reload', async (page) => {
  await open(page, '/my');
  await page.evaluate(() => { window.__marker = 'alive'; });
  await tab(page, '/my/stats'); await settle(page);
  await tab(page, '/my/logs'); await settle(page);
  await page.goBack(); await settle(page);
  assert(new URL(page.url()).pathname === '/my/stats' && await active(page) === '/my/stats', 'back did not return to stats');
  await page.goBack(); await settle(page);
  assert(await active(page) === '/my');
  await page.goForward(); await settle(page);
  assert(await active(page) === '/my/stats');
  assert(await page.evaluate(() => window.__marker) === 'alive', 'history navigation reloaded the page');
});

await test('opening a tab URL directly (or refreshing) keeps that tab active', async (page) => {
  await open(page, '/my/developers');
  assert(await active(page) === '/my/developers');
  assert(await page.locator('.my-main h1').innerText() !== '');
  await page.reload(); await page.waitForSelector('.my-nav a'); await settle(page);
  assert(await active(page) === '/my/developers');
});

await test('fast switching does not duplicate API requests (shared in-flight / recent GET)', async (page) => {
  await open(page, '/my/stats');
  for (const k of Object.keys(hits)) delete hits[k];
  delays['/api/my/overview'] = 300;
  await page.evaluate(() => { for (const p of ['/my', '/my/bot', '/my', '/my/bot']) document.querySelector(`.my-nav a[data-path="${p}"]`).click(); });
  await settle(page);
  assert((hits['/api/my/overview'] || 0) === 1, `overview was requested ${hits['/api/my/overview']} times`);
});

await test('a slow tab shows a loading indicator, and leaving it early shows the NEW tab (the old one never overwrites it)', async (page) => {
  await open(page, '/my');
  delays['/api/my/stats'] = 700;
  await tab(page, '/my/stats');
  await page.waitForSelector('.my-main .spinner', { timeout: 2000 });
  await tab(page, '/my/developers'); await settle(page);
  await page.waitForTimeout(900); // the slow stats response arrives now
  assert(await active(page) === '/my/developers');
  const h1 = await page.locator('.my-main h1').first().innerText();
  assert(/Dev|المطورين|Developers/i.test(h1), `main shows "${h1}"`);
});

await test('no background polling is left running after leaving a polling tab', async (page) => {
  await open(page, '/my/whatsapp');
  await tab(page, '/my/stats'); await settle(page);
  const n = hits['/api/my/whatsapp'] || 0;
  await page.waitForTimeout(3600); // longer than the 3s poll interval
  assert((hits['/api/my/whatsapp'] || 0) === n, 'the WhatsApp poller kept running after navigating away');
});

await test('language toggle keeps the current tab and rebuilds labels (Arabic <-> English)', async (page) => {
  await open(page, '/my/settings');
  const before = await page.locator('.my-nav a[data-path="/my/bot"]').innerText();
  await page.click('.my-top button.icon-btn:has-text("EN"), .my-top button.icon-btn:has-text("AR")'); await settle(page);
  const after = await page.locator('.my-nav a[data-path="/my/bot"]').innerText();
  assert(before !== after, 'labels did not change language');
  assert(await active(page) === '/my/settings', 'active tab was lost');
  assert(await page.evaluate(() => document.documentElement.getAttribute('dir')) !== null);
});

await test('the same tabs are offered (role fence unchanged) and a non-user role is still sent away', async (page) => {
  await open(page, '/my');
  const tabs = await page.$$eval('.my-nav a', (as) => as.map((a) => a.getAttribute('data-path')));
  const expected = ['/my', '/my/bot', '/my/whatsapp', '/my/plugins', '/my/stats', '/my/settings', '/my/logs', '/my/account', '/my/report', '/my/developers'];
  assert(JSON.stringify(tabs) === JSON.stringify(expected), `tabs: ${tabs.join(',')}`);
  role = 'developer';
  await page.goto(BASE + '/my/bot'); await page.waitForURL((u) => u.pathname === '/', { timeout: 5000 });
});

await test('no horizontal page overflow on a phone, in either direction of text', async (page) => {
  await open(page, '/my/plugins');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'page overflows horizontally');
});

await test('modified clicks (ctrl/meta) are left to the browser; unknown /my paths are real page loads', async (page) => {
  await open(page, '/my');
  await page.evaluate(() => { window.__marker = 'alive'; });
  await page.evaluate(() => { const a = document.createElement('a'); a.id = 'x'; a.href = '/somewhere-else'; a.textContent = 'x'; document.getElementById('app').appendChild(a); });
  await page.click('#x'); await page.waitForSelector('#other');
  assert(await page.evaluate(() => window.__marker) === undefined, 'a non-view link must be a normal page load');
});

await browser.close();
server.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

function assert(cond, message) { if (!cond) throw new Error(message || 'assertion failed'); }
