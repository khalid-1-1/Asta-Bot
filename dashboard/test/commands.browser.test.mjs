/**
 * dashboard/test/commands.browser.test.mjs
 * -----------------------------------------------------------------------
 * The Command Control page in a REAL browser (headless Chromium via Playwright)
 * against the real dashboard, AccountManager and forked fake Workers: the developer
 * edits a command through the form, resets it, bulk-edits, renames a category, undoes
 * a change, exports; a manager only sees it read-only; no JavaScript errors, no
 * horizontal overflow on a phone. Skips (SKIP, exit 0) when Playwright/Chromium is
 * not available - see landing.browser.test.mjs.
 * Run: npm run test:commands-browser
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-cmdb-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-cmdb-data-'));
const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
const BASE = `http://127.0.0.1:${port}`;
const DEV = 'cmdb-developer', DEV_PASS = 'Developer-Pass-123!';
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
const overrides = () => { try { return JSON.parse(fs.readFileSync(path.join(tmpRoot, 'database', 'command-overrides.json'), 'utf8')); } catch (e) { return { plugins: {}, categories: {} }; } };
const workerItem = async (pid) => (await manager.queryWorkerDashboard('default', 'getCommandCatalog', [])).find((c) => c.pluginId === pid);

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon/i.test(m.text())) page.errors.push(m.text()); });
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.addInitScript(() => {
    new MutationObserver(() => {
      const b = document.querySelector('.dlg-overlay .dlg-foot button:last-child');
      if (b) b.click();
    }).observe(document, { childList: true, subtree: true });
  });
  return { ctx, page };
}
async function uiLogin(page, u, p, landing) {
  await page.goto(`${BASE}/login`);
  await page.fill('#username', u); await page.fill('#password', p);
  await Promise.all([page.waitForURL((url) => url.pathname === landing, { timeout: 15000 }), page.click('#submitBtn')]);
}
const row = (page, name) => page.locator('#rows tr', { has: page.locator(`strong:text-is("${name}")`) });

try {
  // a bot must be running for the command list to exist
  const boot = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: DEV, password: DEV_PASS }) });
  const bootCookie = (boot.headers.get('set-cookie') || '').split(';')[0]; const bootCsrf = (await boot.json()).csrfToken;
  await fetch(`${BASE}/api/accounts/default/start`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: bootCookie, 'X-CSRF-Token': bootCsrf }, body: '{}' });
  await waitFor(() => ['connected', 'pairing'].includes(manager.getAccount('default').worker?.status));
  await fetch(`${BASE}/api/users`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: bootCookie, 'X-CSRF-Token': bootCsrf }, body: JSON.stringify({ username: 'cmdb-manager', password: 'Manager-Pass-123!', role: 'manager' }) });

  // ---------------- the developer, on a desktop
  const { ctx, page } = await newPage({ width: 1280, height: 800 });
  await uiLogin(page, DEV, DEV_PASS, '/');
  await page.waitForSelector('a.nav-link', { timeout: 15000 });
  const navLink = await page.locator('a.nav-link[href="/commands"]').count();
  check('The developer sees "Command Control" in the navigation', navLink === 1);
  await page.goto(`${BASE}/commands`);
  await page.waitForSelector('#rows tr td strong', { timeout: 15000 });
  const names = await page.$$eval('#rows tr td:nth-child(2) strong', (e) => e.map((x) => x.textContent));
  check('The page lists every command with its name, category, level and scope', names.length === 7 && names.includes('menu') && names.includes('المطور') && await page.locator('#rows tr:first-child .badge').count() > 0, names.join(','));
  check('Protected commands are marked (developer command, zarf command, recovery command)', await page.locator('#rows .badge.protected').count() === 3);
  check('The page loaded without JavaScript errors and without horizontal overflow', page.errors.length === 0 && await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), page.errors.join(' | '));

  // ---- edit one command through the form
  await row(page, 'menu').locator('[data-edit]').click();
  await page.waitForSelector('#editForm');
  check('The edit form shows the current values and what the FILE says for each field', (await page.inputValue('#eName')) === 'menu' && (await page.locator('#modalBox .muted', { hasText: /In the file|الأصلي/ }).count()) >= 6);
  await page.fill('#eName', 'قايمة');
  await page.fill('#eAliases', 'menu, m');
  await page.selectOption('#eLevel', 'owner');
  await page.selectOption('#eScope', 'private');
  const who = await page.textContent('#eWho');
  check('The form explains in plain words who can run it and where (live, as you change the selects)', /Owner|أونر/.test(who) && /Private|خاص/.test(who), who);
  await page.fill('#eDesc', 'وصف جديد');
  await page.click('#editForm button[type="submit"]');
  await page.waitForSelector('#msg:has-text("1/1"), #msg:has-text("(")', { timeout: 10000 });
  const saved = overrides().plugins['ادوات/menu.js'];
  const live = await workerItem('ادوات/menu.js');
  check('Saving stores only what changed and applies it live to the running bot', JSON.stringify(saved) === JSON.stringify({ names: ['قايمة', 'menu', 'm'], description: 'وصف جديد', level: 'owner', scope: 'private' }) && live.effective.level === 'owner' && live.effective.scope === 'private' && live.effective.names[0] === 'قايمة', JSON.stringify(saved));
  const rowText = await row(page, 'قايمة').innerText();
  check('The table shows the new name, level and scope and marks the command as modified', /menu, m/.test(rowText) && await row(page, 'قايمة').locator('.badge.info').count() === 1 && await row(page, 'قايمة').locator('.badge.warning').count() >= 1);

  // ---- a rule violation is explained, nothing is written
  await row(page, 'xo').locator('[data-edit]').click();
  await page.waitForSelector('#editForm');
  await page.fill('#eAliases', 'menu');
  await page.click('#editForm button[type="submit"]');
  await page.waitForSelector('#msg:has-text("more than one command")', { timeout: 10000 });
  check('Using a name another command already has is explained on the page and not saved', !overrides().plugins['العاب/xo.js']);

  // ---- reset
  await row(page, 'قايمة').locator('[data-edit]').click();
  await page.waitForSelector('#editForm');
  await page.click('#eReset');
  await page.waitForSelector('#rows tr td strong:text-is("menu")', { timeout: 10000 });
  check('"Reset everything to the file" brings the command back, live', !overrides().plugins['ادوات/menu.js'] && (await workerItem('ادوات/menu.js')).modified === false);

  // ---- bulk edit
  await row(page, 'menu').locator('[data-sel]').check();
  await row(page, 'xo').locator('[data-sel]').check();
  check('Selecting commands shows the bulk bar with the count', await page.locator('#bulkBar').isVisible() && (await page.textContent('#selCount')) === '2');
  await page.selectOption('#bLevel', 'elite');
  await page.selectOption('#bScope', 'group');
  await page.click('#bApply');
  await page.waitForSelector('#bulkBar', { state: 'hidden', timeout: 10000 });
  await waitFor(() => overrides().plugins['ادوات/menu.js']?.level === undefined && overrides().plugins['العاب/xo.js']?.level === undefined ? false : true, 8000);
  const bx = await workerItem('العاب/xo.js'); const bm = await workerItem('ادوات/menu.js');
  check('Bulk edit changes several commands at once', bm.effective.level === 'elite' && bm.effective.scope === 'group' && bx.effective.level === 'elite', `${bm.effective.level}/${bx.effective.level}`);

  // ---- category rename
  await page.click('#btnCats');
  await page.waitForSelector('[data-cat="ادوات"]');
  await page.fill('[data-cat="ادوات"]', 'أدواتي');
  await page.click('[data-cat-save="ادوات"]');
  await waitFor(async () => (await workerItem('ادوات/menu.js')).effective.category === 'أدواتي', 8000);
  check('Renaming a category changes it for every command in it', (await workerItem('ادوات/download.js')).effective.category === 'أدواتي' && overrides().categories['ادوات'] === 'أدواتي');
  await page.waitForSelector('#fCat option:text-is("أدواتي")', { state: 'attached', timeout: 10000 });
  check('The category filter offers the new name', (await page.$$eval('#fCat option', (o) => o.map((x) => x.textContent))).includes('أدواتي'));

  // ---- history + undo
  await page.click('#btnHist');
  await page.waitForSelector('[data-undo]');
  const histCount = await page.locator('[data-undo]').count();
  await page.locator('[data-undo]').first().click();       // undo the category rename (newest)
  await waitFor(async () => (await workerItem('ادوات/menu.js')).effective.category === 'ادوات', 8000);
  check('The history lists the changes and Undo puts the previous state back', histCount >= 3 && !overrides().categories['ادوات']);

  // ---- export
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btnExport')]);
  const exported = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
  check('Export downloads command-overrides.json with the current overrides', download.suggestedFilename() === 'command-overrides.json' && exported.plugins['العاب/xo.js']?.level === 'elite');
  // the ONE expected browser log line is the 409 the server answered to the deliberate duplicate-name attempt above
  const unexpected = page.errors.filter((m) => !/status of 409/.test(m));
  check('No JavaScript error during the whole developer session (the only console line is the 409 answered to the deliberate duplicate-name attempt)', unexpected.length === 0 && page.errors.length === 1, page.errors.join(' | '));
  await ctx.close();

  // ---------------- a phone
  const phone = await newPage({ width: 390, height: 844 });
  await uiLogin(phone.page, DEV, DEV_PASS, '/');
  await phone.page.goto(`${BASE}/commands`);
  await phone.page.waitForSelector('#rows tr td strong', { timeout: 15000 });
  await phone.page.locator('#rows tr').first().locator('[data-edit]').click();
  await phone.page.waitForSelector('#editForm');
  const box = await phone.page.$eval('#modalBox', (e) => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, sw: e.scrollWidth, cw: e.clientWidth }; });
  check('On a phone the edit form fits the screen (no horizontal overflow) and the page has no JavaScript errors', box.l >= 0 && box.r <= 390 && box.sw <= box.cw + 1 && phone.page.errors.length === 0, JSON.stringify(box));
  await phone.page.keyboard.press('Escape');
  check('ESC closes the edit form', !(await phone.page.locator('#modal.show').count()));
  await phone.ctx.close();

  // ---------------- a manager: read-only
  const mg = await newPage({ width: 1280, height: 800 });
  await uiLogin(mg.page, 'cmdb-manager', 'Manager-Pass-123!', '/');
  await mg.page.waitForSelector('a.nav-link', { timeout: 15000 });
  const mgNav = await mg.page.locator('a.nav-link[href="/commands"]').count();
  await mg.page.goto(`${BASE}/commands`);
  await mg.page.waitForSelector('#rows tr td strong', { timeout: 15000 });
  check('A manager does not get the menu entry, and the page is read-only for them (no edit buttons, no bulk, no import)', mgNav === 0 && await mg.page.locator('[data-edit]').count() === 0 && await mg.page.locator('[data-sel]').count() === 0 && await mg.page.locator('#btnImport').count() === 0 && await mg.page.locator('text=/Read-only|عرض فقط/').count() >= 1 && mg.page.errors.length === 0, mg.page.errors.join(' | '));
  await mg.ctx.close();
} catch (e) {
  console.log('TEST CRASHED:', e?.stack || e);
  failed++;
}
await browser.close();
try { await central.stop(); await manager.stopAll(); } catch (e) { /* cleanup */ }
fs.rmSync(tmpRoot, { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
