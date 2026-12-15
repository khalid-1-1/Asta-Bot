/**
 * dashboard/test/account-settings.browser.test.mjs
 * -----------------------------------------------------------------------
 * The developer's new "⚙️ إعدادات" button on the Accounts page (a UI for the
 * GET/PUT /api/accounts/:id/settings routes that already existed since Stage 9
 * but had no page using them) - in a REAL browser (Playwright/Chromium)
 * against the real dashboard + AccountManager + a forked fake Worker.
 *
 * Covers exactly the gap the developer reported: being unable to change the
 * PREFIX of their own "default" bot (an ownerless account, reachable only
 * from this developer-facing page, never from /my/settings). Also checks the
 * full DEVELOPER_MODES list (including "developer") is offered here, unlike
 * the user-facing settings form.
 *
 * Skips (SKIP, exit 0) when Playwright/Chromium is not available - see
 * landing.browser.test.mjs for the same pattern.
 * Run: npm run test:account-settings-browser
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-acctset-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-acctset-data-'));
const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
const BASE = `http://127.0.0.1:${port}`;
const DEV = 'as-developer', DEV_PASS = 'Developer-Pass-123!';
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
const waitFor = async (fn, ms = 12000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch (e) { /* poll */ } await sleep(100); } return false; };
const cfgOf = (id) => JSON.parse(fs.readFileSync(path.join(tmpRoot, 'accounts', id, 'config.json'), 'utf8'));

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.errors = [];
  // Chromium logs a failed fetch/XHR (any non-2xx) to the console as a "Failed to load resource" line automatically,
  // regardless of whether the page's own JS handled the rejection - that is expected network noise here (the polling
  // "start" button and the deliberate invalid-prefix save both provoke server-side 4xx on purpose), not a script bug.
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon/i.test(m.text()) && !/Failed to load resource/.test(m.text())) page.errors.push(m.text()); });
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.addInitScript(() => {
    new MutationObserver(() => {
      const b = document.querySelector('.dlg-overlay .dlg-foot button:last-child');
      if (b) b.click();
    }).observe(document, { childList: true, subtree: true });
  });

  await page.goto(`${BASE}/login`);
  await page.fill('#username', DEV); await page.fill('#password', DEV_PASS);
  await Promise.all([page.waitForURL((u) => u.pathname === '/', { timeout: 15000 }), page.click('#submitBtn')]);

  await page.goto(`${BASE}/accounts`);
  await page.waitForSelector('.account-card', { timeout: 15000 });
  const before = cfgOf('default').settings;
  check('The default account starts with the plain default settings', before.prefix === '.' && before.mode === 'public' && before.bot === 'on', JSON.stringify(before));

  const defaultCard = page.locator('.account-card', { has: page.locator('.acct-id', { hasText: 'default' }) });
  await defaultCard.locator('[data-action="settings"]').click();
  await page.waitForSelector('#setPrefix', { timeout: 10000 });
  check('The settings modal opens for the ownerless "default" account and shows its current values', (await page.inputValue('#setPrefix')) === '.' && (await page.inputValue('#setMode')) === 'public');
  const modeOptions = await page.$$eval('#setMode option', (o) => o.map((x) => x.value));
  check('The developer is offered every access mode, including "dev" (unlike a regular user\'s own settings page, which never offers it)', JSON.stringify(modeOptions.sort()) === JSON.stringify(['dev', 'elite', 'owner', 'public'].sort()), modeOptions.join(','));

  await page.fill('#setPrefix', '!');
  await page.selectOption('#setMode', 'owner');
  await page.selectOption('#setBot', 'off');
  await page.click('#settingsSaveBtn');
  await page.locator('#settingsModal').waitFor({ state: 'hidden', timeout: 10000 });
  const after = cfgOf('default').settings;
  check('Saving changes the PREFIX (and mode/bot state) of the developer\'s own default bot - this is exactly the gap that was reported', after.prefix === '!' && after.mode === 'owner' && after.bot === 'off', JSON.stringify(after));

  await defaultCard.locator('[data-action="settings"]').click();
  await page.waitForSelector('#setPrefix', { timeout: 10000 });
  check('Reopening the modal shows the value that was actually saved (not stale)', (await page.inputValue('#setPrefix')) === '!' && (await page.inputValue('#setMode')) === 'owner' && (await page.inputValue('#setBot')) === 'off');
  await page.click('#settingsCancelBtn');
  await page.locator('#settingsModal').waitFor({ state: 'hidden', timeout: 5000 });

  // start it and confirm the change reached the Worker live (no restart needed - the Worker was never running before this save)
  await page.selectOption('#setBot', 'on').catch(() => {}); // (modal is closed - this is a no-op; start via the Start button instead)
  await defaultCard.locator('[data-action="start"]').click();
  await waitFor(() => ['connected', 'pairing'].includes(manager.getAccount('default').worker?.status));
  const live = await manager.queryWorkerDashboard('default', 'applyAccountSettings', []);
  check('The Worker, once started, runs with the prefix set from this page', live.prefix === '!');

  check('Invalid input (e.g. a prefix with a space) is rejected on the page and nothing is corrupted', await (async () => {
    await defaultCard.locator('[data-action="settings"]').click();
    await page.waitForSelector('#setPrefix', { timeout: 10000 });
    await page.fill('#setPrefix', 'a b');
    await page.click('#settingsSaveBtn');
    await page.waitForSelector('#settingsError:not(:empty)', { timeout: 10000 });
    const stillOk = cfgOf('default').settings.prefix === '!';
    await page.click('#settingsCancelBtn');
    return stillOk;
  })());

  check('No JavaScript error anywhere in this flow, and the page has no horizontal overflow', page.errors.length === 0 && await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), page.errors.join(' | '));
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
