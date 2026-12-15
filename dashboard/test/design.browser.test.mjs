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
  try { c.push(path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), 'playwright')); } catch (e) {  }
  for (const m of c.filter(Boolean)) { try { return require(m); } catch (e) {  } }
  return null;
}
const pw = loadPlaywright();
if (!pw) { console.log('SKIP - browser tests: Playwright is not installed (set PLAYWRIGHT_MODULE_PATH or `npm i -g playwright`)'); process.exit(0); }
let browser;
try { browser = await pw.chromium.launch({ headless: true, args: ['--no-sandbox'] }); }
catch (e) { console.log(`SKIP - browser tests: could not launch Chromium (${String(e.message).split('\n')[0]})`); process.exit(0); }

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-dsgn-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-dsgn-data-'));
const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
const BASE = `http://127.0.0.1:${port}`;
const DEV = 'dsgn-developer', DEV_PASS = 'Developer-Pass-123!';
Object.assign(process.env, { DASHBOARD_ENABLED: 'true', DASHBOARD_HOST: '127.0.0.1', DASHBOARD_PORT: String(port), DASHBOARD_DATA_DIR: dataDir, DASHBOARD_ADMIN_USER: DEV, DASHBOARD_ADMIN_PASSWORD: DEV_PASS, DASHBOARD_ACTION_RATE_MAX: '1000', DASHBOARD_WORKER_TIMEOUT_MS: '3000', FAKE_WORKER_PAIRING_WAIT_ALL: '1' });
delete process.env.SUPERVISOR_SOCKET_PATH; delete process.env.FAKE_WORKER_CONNECT;
const { AccountManager } = await import('../../core/account/AccountManager.js');
const { CentralDashboard } = await import('../../core/CentralDashboard.js');
const manager = new AccountManager({ projectRoot: tmpRoot, workerEntry: path.join(ROOT, 'scripts', '__fixtures__', 'fake-worker.mjs'), stopTimeoutMs: 1500, maxRestartAttempts: 5, maxAccounts: 5 });
const central = new CentralDashboard({ accountManager: manager, logger: { info() {}, warn() {}, error() {}, success() {} }, restartDelayMs: 100 });
await manager.init(); await central.start();

let passed = 0, failed = 0;
const check = (name, ok, detail = '') => { if (ok) { console.log(`PASS - ${name}`); passed++; } else { console.log(`FAIL - ${name}${detail ? ' :: ' + detail : ''}`); failed++; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 12000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch (e) {} await sleep(100); } return false; };
const shots = process.env.DESIGN_SHOTS_DIR || '';
if (shots) fs.mkdirSync(shots, { recursive: true });

const pagesList = ['/', '/accounts', '/health', '/statistics', '/plugins', '/commands', '/logs', '/controls', '/settings', '/developers', '/alerts', '/scheduler', '/backups', '/audit', '/users', '/reports', '/account'];
const viewports = [['mobile', 390, 844], ['tablet', 820, 1100], ['desktop', 1280, 800], ['large', 1920, 1080]];

try {
  const boot = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: DEV, password: DEV_PASS }) });
  const bootCookie = (boot.headers.get('set-cookie') || '').split(';')[0]; const bootCsrf = (await boot.json()).csrfToken;
  await fetch(`${BASE}/api/accounts/default/start`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: bootCookie, 'X-CSRF-Token': bootCsrf }, body: '{}' });
  await waitFor(() => ['connected', 'pairing'].includes(manager.getAccount('default').worker?.status));

  for (const theme of ['dark', 'light']) {
    for (const [vpName, width, height] of viewports) {
      const ctx = await browser.newContext({ viewport: { width, height } });
      await ctx.addInitScript((th) => { try { localStorage.setItem('asta-dashboard-theme', th); } catch (e) {} }, theme);
      const page = await ctx.newPage();
      const errors = [];
      page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${BASE}/login`);
      await page.fill('#username', DEV); await page.fill('#password', DEV_PASS);
      await Promise.all([page.waitForURL((u) => u.pathname === '/', { timeout: 15000 }), page.click('#submitBtn')]);
      const overflowing = [];
      const wrongTheme = [];
      for (const p of pagesList) {
        await page.goto(`${BASE}${p}`);
        await page.waitForSelector('#content', { timeout: 15000 });
        await sleep(600);
        const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, theme: document.documentElement.getAttribute('data-theme'), dir: document.documentElement.getAttribute('dir') }));
        if (m.sw > m.cw + 1) overflowing.push(`${p}(${m.sw}>${m.cw})`);
        if (m.theme !== theme) wrongTheme.push(p);
        if (shots) await page.screenshot({ path: path.join(shots, `${theme}-${vpName}-${p === '/' ? 'overview' : p.slice(1)}.png`) });
      }
      check(`[${theme}/${vpName}] no horizontal overflow on any of ${pagesList.length} pages`, overflowing.length === 0, overflowing.join(', '));
      check(`[${theme}/${vpName}] the saved theme is applied on every page`, wrongTheme.length === 0, wrongTheme.join(', '));
      check(`[${theme}/${vpName}] no JavaScript errors on any page`, errors.length === 0, [...new Set(errors)].slice(0, 3).join(' | '));
      await ctx.close();
    }
  }

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`);
  await page.fill('#username', DEV); await page.fill('#password', DEV_PASS);
  await Promise.all([page.waitForURL((u) => u.pathname === '/', { timeout: 15000 }), page.click('#submitBtn')]);
  await page.waitForSelector('#themeToggleBtn');
  const before = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  await page.click('#themeToggleBtn');
  const after = await page.evaluate(() => ({ t: document.documentElement.getAttribute('data-theme'), s: localStorage.getItem('asta-dashboard-theme') }));
  check('Toggling the theme switches it and saves the choice', after.t !== before && after.s === after.t);
  await page.reload();
  check('The saved theme survives a reload', (await page.evaluate(() => document.documentElement.getAttribute('data-theme'))) === after.t);
  await page.click('#langToggleBtn');
  await page.waitForSelector('#content');
  const dirEn = await page.evaluate(() => document.documentElement.getAttribute('dir'));
  check('Switching to English flips the layout to LTR', dirEn === 'ltr');
  check('Breadcrumbs are shown in the top bar', (await page.locator('.breadcrumbs').count()) === 1);
  await page.goto(`${BASE}/`);
  await page.waitForSelector('.page-head');
  const cards = await page.locator('.stat-card').count();
  check('Overview renders its status cards from live data', cards >= 8);
  await page.evaluate(() => toast('hello', 'success', 0));
  check('Toast notifications render', (await page.locator('.toast').count()) === 1);
  await page.evaluate(() => { window.__r = null; confirmDialog({ message: 'x' }).then((v) => { window.__r = v; }); });
  await page.keyboard.press('Escape');
  await sleep(200);
  check('Confirm dialog closes with Escape and resolves false', (await page.evaluate(() => window.__r)) === false);
  await ctx.close();
} catch (e) {
  console.log('TEST CRASHED:', e?.stack || e);
  failed++;
}
await browser.close();
try { await central.stop(); await manager.stopAll(); } catch (e) {}
fs.rmSync(tmpRoot, { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
