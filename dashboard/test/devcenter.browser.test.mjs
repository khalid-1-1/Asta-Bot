/**
 * dashboard/test/devcenter.browser.test.mjs
 * Developer Center page in a REAL browser: stats, daily code card, manager
 * assignment and the full "default" bot identity editor with live preview.
 * Skips (exit 0) when Playwright/Chromium is unavailable.
 * Run: npm run test:devcenter-browser
 */
import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import { createRequire } from 'module';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-devc-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-devc-data-'));
const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
const BASE = `http://127.0.0.1:${port}`;
const DEV = 'as-developer', DEV_PASS = 'Developer-Pass-123!';
Object.assign(process.env, { DASHBOARD_ENABLED: 'true', DASHBOARD_HOST: '127.0.0.1', DASHBOARD_PORT: String(port), DASHBOARD_DATA_DIR: dataDir, DASHBOARD_ADMIN_USER: DEV, DASHBOARD_ADMIN_PASSWORD: DEV_PASS, DASHBOARD_ACTION_RATE_MAX: '1000', DASHBOARD_WORKER_TIMEOUT_MS: '3000', FAKE_WORKER_PAIRING_WAIT_ALL: '1' });
delete process.env.SUPERVISOR_SOCKET_PATH; delete process.env.FAKE_WORKER_CONNECT;
const { AccountManager } = await import('../../core/account/AccountManager.js');
const { createAuthStore } = await import('../lib/auth-store.js');
const { CentralDashboard } = await import('../../core/CentralDashboard.js');
const manager = new AccountManager({ projectRoot: tmpRoot, workerEntry: path.join(ROOT, 'scripts', '__fixtures__', 'fake-worker.mjs'), stopTimeoutMs: 1500, maxRestartAttempts: 5, maxAccounts: 5 });
const central = new CentralDashboard({ accountManager: manager, logger: { info() {}, warn() {}, error() {}, success() {} }, restartDelayMs: 100 });
await manager.init(); await central.start();

let passed = 0, failed = 0;
const check = (name, ok, detail = '') => { if (ok) { console.log(`PASS - ${name}`); passed++; } else { console.log(`FAIL - ${name}${detail ? ' :: ' + detail : ''}`); failed++; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 12000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch (e) { /* poll */ } await sleep(100); } return false; };
const cfgOf = (id) => JSON.parse(fs.readFileSync(path.join(tmpRoot, 'accounts', id, 'config.json'), 'utf8'));

const authStore = createAuthStore(dataDir);
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon/i.test(m.text()) && !/Failed to load resource/.test(m.text())) page.errors.push(m.text()); });
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.addInitScript(() => {
    new MutationObserver(() => {
      const b = document.querySelector('.dlg-overlay .dlg-foot button:last-child');
      if (b) b.click();
    }).observe(document, { childList: true, subtree: true });
  });

  await page.goto(`${BASE}/login`);
  await page.fill('#username', DEV); await page.fill('#password', DEV_PASS);
  await Promise.all([page.waitForURL((u) => u.pathname === '/', { timeout: 15000 }), page.click('#submitBtn')]);
  const csrfHeaders = async () => page.evaluate(() => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': (window.__csrf || '') }));
  void csrfHeaders;

  const mgrId = authStore.createUser({ username: 'dc.manager', password: 'Strong-Pass-9876!', role: 'manager', createdBy: DEV }).userId;
  authStore.createUser({ username: 'dc.user', password: 'Strong-Pass-5432!', role: 'user', createdBy: DEV });

  check('The Developer Center link is in the navigation for the responsible developer', await (async () => { await page.goto(`${BASE}/`); await page.waitForSelector('nav a, .sidebar a', { timeout: 15000 }); return (await page.$$eval('a', (as) => as.some((a) => a.getAttribute('href') === '/dev-center'))); })());

  await page.goto(`${BASE}/dev-center`);
  await page.waitForSelector('.dc-stat', { timeout: 15000 });
  check('The overview shows the account counters', (await page.$$('.dc-stat')).length >= 9);
  await page.waitForSelector('#dcCodeVal', { timeout: 10000 });
  const masked = await page.textContent('#dcCodeVal');
  await page.click('#dcTog');
  const shown = await page.textContent('#dcCodeVal');
  check('The daily install code is hidden by default and can be revealed', !/[A-Z0-9]/.test(masked) && /^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/.test(shown.trim()), `${masked}|${shown}`);

  await page.waitForSelector('#dcName', { timeout: 10000 });
  const accountBefore = JSON.stringify(manager.getAccount('default') && { id: manager.getAccount('default').accountId });
  await page.fill('#dcName', 'Asta Prime');
  await page.click('.dc-sw[data-set="color"][data-value="violet"]');
  await page.click('.dc-sw[data-set="accent"][data-value="lavender"]');
  await page.click('.dc-opt[data-set="shape"][data-value="squircle"]');
  await page.click('.dc-opt[data-set="frame"][data-value="gradient"]');
  check('The live preview reflects the name, colors, shape and frame before saving', (await page.textContent('#dcPrevName')) === 'Asta Prime' && await page.$eval('#dcPrev .bot-av', (el) => el.className.includes('shape-squircle') && el.className.includes('frame-gradient') && el.getAttribute('style').includes('#8B5CF6')));
  await page.click('#dcSaveBtn');
  await page.waitForSelector('.toast, [class*="toast"]', { timeout: 8000 }).catch(() => {});
  await sleepMs(400);
  await page.reload();
  await page.waitForSelector('#dcName', { timeout: 10000 });
  check('The default bot identity is saved permanently and survives a reload', (await page.inputValue('#dcName')) === 'Asta Prime' && (await page.getAttribute('.dc-sw[data-set="color"][data-value="violet"]', 'aria-pressed')) === 'true' && (await page.getAttribute('.dc-opt[data-set="shape"][data-value="squircle"]', 'aria-pressed')) === 'true');
  check('Saving the identity did not change the account id', JSON.stringify(manager.getAccount('default') && { id: manager.getAccount('default').accountId }) === accountBefore);

  await page.click('.dc-opt[data-set="source"][data-value="emoji"]');
  await page.fill('#dcEmoji', '🔥');
  check('Choosing an emoji updates the preview', (await page.textContent('#dcPrev .bot-av-emoji')) === '🔥');
  await page.click('#dcSaveBtn');
  await sleepMs(500);
  await page.reload();
  await page.waitForSelector('#dcName', { timeout: 10000 });
  check('The emoji icon persists', (await page.inputValue('#dcEmoji')) === '🔥');

  await page.selectOption('[data-assign="dc.user"]', 'dc.manager');
  await sleepMs(600);
  check('Assigning a user to a manager from the page is stored on the server', authStore.getUser('dc.user').managerId === mgrId);
  await page.selectOption('[data-assign="dc.user"]', '');
  await sleepMs(600);
  check('The manager can be removed again', !authStore.getUser('dc.user').managerId);

  await page.click('#dcResetBtn');
  await sleepMs(600);
  await page.reload();
  await page.waitForSelector('#dcName', { timeout: 10000 });
  check('Restoring the default identity clears the customisation', (await page.inputValue('#dcName')) === '');

  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${BASE}/dev-center`);
  await page.waitForSelector('.dc-stat', { timeout: 15000 });
  check('The page has no horizontal overflow on a phone-sized screen', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  check('No JavaScript error occurred', page.errors.length === 0, page.errors.join(' | '));
  await ctx.close();
} catch (e) {
  console.log('TEST CRASHED:', e?.stack || e);
  failed++;
}
await browser.close();
try { await central.stop(); await manager.stopAll(); } catch (e) { /* cleanup */ }
fs.rmSync(tmpRoot, { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
