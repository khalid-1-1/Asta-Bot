/**
 * dashboard/test/dashboard.commands.test.mjs
 * -----------------------------------------------------------------------
 * COMMAND CONTROL, end to end: the REAL dashboard server + REAL AccountManager +
 * forked fake Workers (which run the REAL core/commandOverrides.js on a fixed set
 * of fake commands: an ordinary one, an elite/group one, a protected developer
 * command, a zarf-folder command and a recovery command).
 *
 * The developer changes names / aliases / category / description / usage / level /
 * scope / cooldown / visibility from the Dashboard API; the change is stored in
 * database/command-overrides.json (never in a plugin file), applied live to every
 * running bot without a restart, survives a Worker restart, can be reset, undone,
 * exported and imported - and only a developer can do any of it.
 *
 * (What the levels/scopes MEAN at run time is proven against the real
 *  permissions.canExecute() in core/commandOverrides.selftest.mjs.)
 *
 * Run: node dashboard/test/dashboard.commands.test.mjs
 */
import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-cmd-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-cmd-data-'));
const PORT = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const BASE = `http://127.0.0.1:${PORT}`;
const DEV = 'cmd-developer', DEV_PASS = 'Developer-Pass-123!';
Object.assign(process.env, {
  DASHBOARD_ENABLED: 'true', DASHBOARD_HOST: '127.0.0.1', DASHBOARD_PORT: String(PORT), DASHBOARD_DATA_DIR: dataDir,
  DASHBOARD_ADMIN_USER: DEV, DASHBOARD_ADMIN_PASSWORD: DEV_PASS, NODE_ENV: 'production',
  DASHBOARD_ACTION_RATE_MAX: '1000', DASHBOARD_REGISTER_MAX_PER_HOUR: '500', DASHBOARD_REGISTER_MAX_FAILURES: '500', DASHBOARD_WORKER_TIMEOUT_MS: '3000',
  FAKE_WORKER_PAIRING_WAIT_ALL: '1',
});
delete process.env.SUPERVISOR_SOCKET_PATH; delete process.env.FAKE_WORKER_CONNECT;

const { AccountManager } = await import('../../core/account/AccountManager.js');
const { CentralDashboard } = await import('../../core/CentralDashboard.js');
const co = await import('../../core/commandOverrides.js');

const results = [];
const record = (name, pass, notes = '') => { results.push({ name, pass }); console.log(`${pass ? 'PASS' : 'FAIL'} - ${name}${notes ? ' :: ' + notes : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 12000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch (e) { /* poll */ } await sleep(100); } return false; };

async function req(method, p, { cookie, csrf, body } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (cookie) h.Cookie = cookie; if (csrf) h['X-CSRF-Token'] = csrf;
  const res = await fetch(`${BASE}${p}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text(); let data; try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
  return { status: res.status, data, text, res };
}
const login = async (u, p) => { const r = await req('POST', '/api/auth/login', { body: { username: u, password: p } }); return { ...r, cookie: (r.res.headers.get('set-cookie') || '').split(';')[0], csrf: r.data.csrfToken }; };
const register = async (u, p) => { const r = await req('POST', '/api/auth/register', { body: { username: u, password: p } }); return { ...r, cookie: (r.res.headers.get('set-cookie') || '').split(';')[0], csrf: r.data.csrfToken }; };
const overridesFile = () => path.join(tmpRoot, 'database', 'command-overrides.json');
const readFileOv = () => JSON.parse(fs.readFileSync(overridesFile(), 'utf8'));

const manager = new AccountManager({ projectRoot: tmpRoot, workerEntry: path.join(ROOT, 'scripts', '__fixtures__', 'fake-worker.mjs'), stopTimeoutMs: 1500, maxRestartAttempts: 5, maxAccounts: 10 });
const central = new CentralDashboard({ accountManager: manager, logger: { info() {}, warn() {}, error() {}, success() {} }, restartDelayMs: 100 });

async function main() {
  await manager.init();
  await central.start();
  const dev = await login(DEV, DEV_PASS); const D = { cookie: dev.cookie, csrf: dev.csrf };
  await req('POST', '/api/users', { ...D, body: { username: 'cmd-manager', password: 'Manager-Pass-123!', role: 'manager' } });
  const mgr = await login('cmd-manager', 'Manager-Pass-123!'); const M = { cookie: mgr.cookie, csrf: mgr.csrf };
  const usr = await register('cmd.user', 'Cmd-User-Pass-91!'); const Us = { cookie: usr.cookie, csrf: usr.csrf };
  const post = (who, p, body) => req('POST', p, { ...who, body });
  const ids = { menu: 'ادوات/menu.js', dl: 'ادوات/download.js', kick: 'ادارة/kick.js', xo: 'العاب/xo.js', dev: 'المطورين/Owner.js', boom: 'الزرف/boom.js', bot: 'إعدادات/on-off.js' };
  const item = async (id, who = D) => (await req('GET', '/api/commands', who)).data.catalog.find((c) => c.pluginId === id);

  // ------------------------------------------------ no bot running yet
  const early = await req('GET', '/api/commands', D);
  const earlyPost = await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { level: 'elite' } });
  record('With no bot running the page says so (the command list comes from a running bot) and nothing can be saved', early.status === 200 && early.data.needsRunningBot === true && early.data.catalog === null && earlyPost.status >= 400 && !fs.existsSync(overridesFile()), `${early.status}/${earlyPost.status}`);

  // start two bots: the developer's default account and a user's own
  await post(D, '/api/accounts/default/start', {});
  await post(Us, '/api/my/bot/start', {});
  const userAcc = JSON.parse(fs.readFileSync(path.join(dataDir, 'admin.json'), 'utf8')).accounts.find((u) => u.username === 'cmd.user').accountId;
  const up = (id) => ['connected', 'pairing'].includes(manager.getAccount(id).worker?.status);
  record('Two bots are running (the developer\'s and a user\'s)', await waitFor(() => up('default') && up(userAcc)));
  const workerCat = async (id) => manager.queryWorkerDashboard(id, 'getCommandCatalog', []);
  const wItem = async (id, pid) => (await workerCat(id)).find((c) => c.pluginId === pid);

  // ------------------------------------------------ reading + who may do what
  const list = await req('GET', '/api/commands', D);
  const cat = list.data.catalog || [];
  record('Developer sees every command with what its file says, what it is now, the override, and protected/modified flags', list.status === 200 && cat.length === 7 && cat.every((c) => c.base && c.effective && 'override' in c && 'modified' in c && 'protected' in c) && list.data.canEdit === true && !cat.some((c) => c.modified));
  record('The protected commands are flagged: the developer command, the zarf folder and the recovery command - and only those', ['dev', 'boom', 'bot'].every((k) => cat.find((c) => c.pluginId === ids[k]).protected) && ['menu', 'dl', 'kick', 'xo'].every((k) => !cat.find((c) => c.pluginId === ids[k]).protected));
  record('The API never exposes internals (no raw snapshot, no server paths)', !list.text.includes('"raw"') && !list.text.includes(tmpRoot) && !list.text.includes(dataDir));
  const mgrGet = await req('GET', '/api/commands', M);
  record('A manager can LOOK (read-only)', mgrGet.status === 200 && mgrGet.data.canEdit === false);
  const denied = [
    (await post(M, '/api/commands/update', { pluginId: ids.menu, changes: { level: 'owner' } })).status,
    (await post(M, '/api/commands/reset', { pluginId: ids.menu })).status,
    (await post(M, '/api/commands/bulk', { pluginIds: [ids.menu], changes: { hidden: true } })).status,
    (await post(M, '/api/commands/category', { from: 'ادوات', to: 'x' })).status,
    (await post(M, '/api/commands/import', { data: '{"plugins":{}}' })).status,
    (await post(M, '/api/commands/undo', { id: 'x' })).status,
    (await req('GET', '/api/commands', Us)).status, (await post(Us, '/api/commands/update', { pluginId: ids.menu, changes: { level: 'public' } })).status,
    (await req('GET', '/api/commands')).status,
  ];
  record('Only the developer can change commands: a manager gets 403 on every write, a regular user 403, an anonymous visitor 401', denied.slice(0, 8).every((s) => s === 403) && denied[8] === 401 && !fs.existsSync(overridesFile()), denied.join(','));
  const noCsrf = await req('POST', '/api/commands/update', { cookie: dev.cookie, body: { pluginId: ids.menu, changes: { level: 'owner' } } });
  record('A change without the CSRF token is refused and not applied', noCsrf.status === 403 && !fs.existsSync(overridesFile()));

  // ------------------------------------------------ rename + aliases, live on every bot
  const pids = { d: manager.getAccount('default').worker.pid, u: manager.getAccount(userAcc).worker.pid };
  const ren = await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { names: ['قايمة', 'menu', 'm'], description: 'new description', usage: 'قايمة [فئة]' } });
  const wd = await wItem('default', ids.menu), wu = await wItem(userAcc, ids.menu);
  record('Renaming a command and changing its aliases / description / usage: saved, and applied LIVE to every running bot with no restart', ren.status === 200 && ren.data.applied.running === 2 && ren.data.applied.applied === 2 && JSON.stringify(wd.effective.names) === '["قايمة","menu","m"]' && wu.effective.description === 'new description' && wu.effective.usage === 'قايمة [فئة]' && manager.getAccount('default').worker.pid === pids.d && manager.getAccount(userAcc).worker.pid === pids.u, JSON.stringify(ren.data));
  record('...the plugin file\'s own values are untouched: "the file says" is still the original name', wd.base.names[0] === 'menu' && wd.base.description === 'shows the menu' && wd.modified === true);
  const stored = readFileOv();
  record('...and the change is stored as data in database/command-overrides.json (only what changed), with a history entry', JSON.stringify(stored.plugins[ids.menu]) === JSON.stringify({ names: ['قايمة', 'menu', 'm'], description: 'new description', usage: 'قايمة [فئة]' }) && stored.history.length === 1 && stored.history[0].by === DEV);

  // ------------------------------------------------ level + scope
  const lv = await post(D, '/api/commands/update', { pluginId: ids.kick, changes: { level: 'owner', scope: 'private' } });
  const lv2 = await post(D, '/api/commands/update', { pluginId: ids.dl, changes: { level: 'public', cooldownMs: 1500 } });
  const lv3 = await post(D, '/api/commands/update', { pluginId: ids.xo, changes: { level: 'developer', scope: 'both', hidden: true } });
  const k = await wItem('default', ids.kick), dl = await wItem(userAcc, ids.dl), xo = await wItem('default', ids.xo);
  record('Access level (public / elite / owner / developer) and scope (group / private / both) can be changed per command', lv.status === 200 && lv2.status === 200 && lv3.status === 200 && k.effective.level === 'owner' && k.effective.scope === 'private' && k.base.level === 'elite' && k.base.scope === 'group' && dl.effective.level === 'public' && dl.base.level === 'elite' && dl.effective.cooldownMs === 1500 && xo.effective.level === 'developer' && xo.effective.scope === 'both' && xo.effective.hidden === true);
  const lockedOne = await post(D, '/api/commands/update', { pluginId: ids.bot, changes: { level: 'elite' } });
  record('An explicit level replaces an old "lock" flag; a protected recovery command warns that users lose it at owner/developer level', lockedOne.status === 200 && (await wItem('default', ids.bot)).effective.locked === false && (await post(D, '/api/commands/update', { pluginId: ids.bot, changes: { level: 'developer' } })).data.warnings.some((w) => /protected recovery/i.test(w)));

  // ------------------------------------------------ safety rules
  const bad = [
    await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { level: 'admin' } }),
    await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { scope: 'groups' } }),
    await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { names: ['a b'] } }),
    await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { names: [] } }),
    await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { cooldownMs: -1 } }),
    await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { description: 'x'.repeat(401) } }),
    await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { file: 'x.js' } }),
    await post(D, '/api/commands/update', { pluginId: ids.menu, changes: {} }),
  ];
  record('Invalid values are refused with 400 and field errors (level, scope, names, cooldown, length, unknown field, empty change)', bad.every((r) => r.status === 400) && bad[0].data.fields?.level && bad[6].data.fields?.file, bad.map((r) => r.status).join(','));
  const before409 = JSON.stringify(readFileOv().plugins);
  const dup = [
    await post(D, '/api/commands/update', { pluginId: ids.xo, changes: { names: ['menu'] } }),
    await post(D, '/api/commands/update', { pluginId: ids.xo, changes: { names: ['xo', 'MENU'] } }),
    await post(D, '/api/commands/update', { pluginId: ids.xo, changes: { names: ['m'] } }),
    await post(D, '/api/commands/update', { pluginId: ids.dl, changes: { names: ['طرد'] } }),
  ];
  record('A name or alias that another command already uses is refused (409), in any letter case - and nothing is written', dup.every((r) => r.status === 409) && dup[0].data.problems?.length >= 1 && JSON.stringify(readFileOv().plugins) === before409, dup.map((r) => r.status).join(','));
  const prot = [
    await post(D, '/api/commands/update', { pluginId: ids.dev, changes: { names: ['dev'] } }),
    await post(D, '/api/commands/update', { pluginId: ids.boom, changes: { names: ['x'] } }),
    await post(D, '/api/commands/update', { pluginId: ids.bot, changes: { names: ['toggle'] } }),
  ];
  record('A PROTECTED command can never lose its original name (recovery stays reachable): renaming without it is refused', prot.every((r) => r.status === 409), prot.map((r) => r.status).join(','));
  const protOk = await post(D, '/api/commands/update', { pluginId: ids.dev, changes: { names: ['dev', 'المطور'] } });
  const protCat = await wItem('default', ids.dev);
  record('...but adding a new name/alias next to the original is fine, and the developer can rename the primary', protOk.status === 200 && JSON.stringify(protCat.effective.names) === '["dev","المطور"]');
  const drop = await post(D, '/api/commands/update', { pluginId: ids.kick, changes: { names: ['kick2'] } });
  record('An ordinary command may drop its old names - and the response warns which ones stop working', drop.status === 200 && drop.data.warnings.some((w) => /no longer work/.test(w) && w.includes('طرد')));
  const same = await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { names: ['قايمة', 'menu', 'm'] } });
  const equalsFile = await post(D, '/api/commands/update', { pluginId: ids.dl, changes: { level: 'elite' } });
  record('Saving what is already in effect (or what the file already says) is "nothing changed", not a new override', same.status === 400 && equalsFile.status === 200 && (await item(ids.dl)).override?.level === undefined);

  // ------------------------------------------------ reset
  const resetField = await post(D, '/api/commands/reset', { pluginId: ids.menu, fields: ['usage'] });
  const afterField = await item(ids.menu);
  const resetAll = await post(D, '/api/commands/reset', { pluginId: ids.menu });
  const afterAll = await item(ids.menu);
  record('Reset one field, or everything, back to what the file says - live', resetField.status === 200 && afterField.override.usage === undefined && afterField.override.description === 'new description' && resetAll.status === 200 && afterAll.override === null && afterAll.modified === false && JSON.stringify((await wItem(userAcc, ids.menu)).effective.names) === '["menu","قائمة"]');
  record('Resetting an unknown command or field is refused', (await post(D, '/api/commands/reset', { pluginId: 'nope.js' })).status === 404 && (await post(D, '/api/commands/reset', { pluginId: ids.menu, fields: ['zzz'] })).status === 400);

  // ------------------------------------------------ bulk + categories
  const bulk = await post(D, '/api/commands/bulk', { pluginIds: [ids.menu, ids.dl, ids.xo], changes: { level: 'elite', scope: 'group', category: 'مجموعة' } });
  const b1 = await wItem('default', ids.menu), b2 = await wItem(userAcc, ids.xo);
  record('Bulk edit: level, scope and category of several commands at once', bulk.status === 200 && b1.effective.level === 'elite' && b1.effective.scope === 'group' && b1.effective.category === 'مجموعة' && b2.effective.level === 'elite' && b2.effective.category === 'مجموعة');
  const bulkBad = [
    await post(D, '/api/commands/bulk', { pluginIds: [ids.menu], changes: { names: ['x'] } }),
    await post(D, '/api/commands/bulk', { pluginIds: [], changes: { hidden: true } }),
    await post(D, '/api/commands/bulk', { pluginIds: Array.from({ length: 301 }, (_, i) => `x${i}.js`), changes: { hidden: true } }),
    await post(D, '/api/commands/bulk', { pluginIds: [ids.menu, 'nope.js'], changes: { hidden: true } }),
  ];
  record('Bulk edit cannot rename or description-edit, needs 1-300 known commands, and an unknown one aborts the whole batch', bulkBad[0].status === 400 && bulkBad[1].status === 400 && bulkBad[2].status === 400 && bulkBad[3].status === 404 && (await item(ids.menu)).effective.hidden === false);
  await post(D, '/api/commands/bulk', { pluginIds: [ids.menu, ids.dl, ids.xo], changes: { level: null, scope: null, category: null } });
  const rc = await post(D, '/api/commands/category', { from: 'ادارة', to: 'الإدارة' });
  const kk = await wItem('default', ids.kick);
  record('Rename a category everywhere (the folder name stays as "the file says")', rc.status === 200 && kk.effective.category === 'الإدارة' && kk.base.category === 'ادارة' && (await req('GET', '/api/commands', D)).data.categories['ادارة'] === 'الإدارة');
  const rcBad = [await post(D, '/api/commands/category', { from: 'no-such', to: 'x' }), await post(D, '/api/commands/category', { from: 'ادارة', to: 'x'.repeat(41) })];
  await post(D, '/api/commands/category', { from: 'ادارة', to: null });
  record('An unknown category is 404, an over-long name is 400, and resetting brings the folder name back', rcBad[0].status === 404 && rcBad[1].status === 400 && (await wItem('default', ids.kick)).effective.category === 'ادارة');

  // ------------------------------------------------ history + undo
  const hist = (await req('GET', '/api/commands', D)).data.history;
  record('The history lists who changed what and when (fields only, no long texts), newest first', hist.length >= 5 && hist[0].by === DEV && hist[0].at && Array.isArray(hist[0].fields) && !JSON.stringify(hist).includes('new description'));
  await post(D, '/api/commands/update', { pluginId: ids.xo, changes: { level: 'owner', description: 'UNDO-ME' } });
  const latest = (await req('GET', '/api/commands', D)).data.history[0];
  const undo = await post(D, '/api/commands/undo', { id: latest.id });
  const xo2 = await wItem('default', ids.xo);
  record('Undo puts the previous state back, live, and is itself recorded', undo.status === 200 && xo2.effective.description !== 'UNDO-ME' && (await req('GET', '/api/commands', D)).data.history[0].action === 'command_undo');
  record('Undoing something that is not in the history is 404', (await post(D, '/api/commands/undo', { id: 'h_nope' })).status === 404);

  // ------------------------------------------------ export / import
  await post(D, '/api/commands/update', { pluginId: ids.menu, changes: { names: ['قايمة', 'menu'], level: 'owner' } });
  const exp = await req('GET', '/api/commands/export', D);
  record('Export gives the overrides (plugins + categories, without the history)', exp.status === 200 && exp.data.plugins[ids.menu].level === 'owner' && !('history' in exp.data));
  await post(D, '/api/commands/reset', { pluginId: ids.menu });
  const imp = await post(D, '/api/commands/import', { data: JSON.stringify({ plugins: exp.data.plugins, categories: exp.data.categories }), mode: 'merge' });
  record('Import (merge) restores them, live', imp.status === 200 && (await wItem('default', ids.menu)).effective.level === 'owner');
  const impBad = [
    await post(D, '/api/commands/import', { data: '{oops' }), await post(D, '/api/commands/import', { data: '[]' }),
    await post(D, '/api/commands/import', { data: 'x'.repeat(co.MAX_IMPORT_BYTES + 5) }),
    await post(D, '/api/commands/import', { data: JSON.stringify({ plugins: { [ids.xo]: { names: ['menu'] } } }), mode: 'merge' }),
  ];
  const huge = await post(D, '/api/commands/import', { data: 'x'.repeat(co.MAX_IMPORT_BYTES * 2) }).catch(() => ({ status: 'connection closed' }));
  const stillUp = await req('GET', '/api/commands', D);
  record('Import refuses invalid JSON, wrong shape, oversized files (a huge body just gets the connection closed, the server carries on) - and an import that would create duplicate names (409)', impBad[0].status === 400 && impBad[1].status === 400 && impBad[2].status === 400 && impBad[3].status === 409 && (huge.status === 'connection closed' || huge.status >= 400) && stillUp.status === 200);
  const impDrop = await post(D, '/api/commands/import', { data: JSON.stringify({ plugins: { [ids.dl]: { level: 'bogus' }, [ids.kick]: { hidden: true } } }), mode: 'replace' });
  record('Import (replace) drops invalid entries with a warning and replaces everything else', impDrop.status === 200 && impDrop.data.warnings.some((w) => /invalid/.test(w)) && Object.keys(readFileOv().plugins).join() === ids.kick);
  await post(D, '/api/commands/reset', { pluginId: ids.kick });

  // ------------------------------------------------ durability
  await post(D, '/api/commands/update', { pluginId: ids.dl, changes: { names: ['تنزيل', 'dl'], level: 'owner' } });
  const oldPid = manager.getAccount(userAcc).worker.pid;
  await post(Us, '/api/my/bot/restart', {});
  const restarted = await waitFor(() => up(userAcc) && manager.getAccount(userAcc).worker.pid !== oldPid);
  const afterRestart = await wItem(userAcc, ids.dl);
  record('Overrides survive a Worker restart (a new process reads the file on start)', restarted && JSON.stringify(afterRestart.effective.names) === '["تنزيل","dl"]' && afterRestart.effective.level === 'owner');
  await post(Us, '/api/my/bot/stop', {});
  await waitFor(() => !up(userAcc));
  await post(D, '/api/commands/update', { pluginId: ids.xo, changes: { hidden: true } });
  await post(Us, '/api/my/bot/start', {});
  await waitFor(() => up(userAcc));
  record('A bot that was STOPPED while a change was made gets it when it starts', (await wItem(userAcc, ids.xo)).effective.hidden === true);

  // ------------------------------------------------ concurrency
  const fields = [{ level: 'elite' }, { scope: 'group' }, { hidden: true }, { cooldownMs: 700 }, { category: 'كونكارنت' }, { description: 'd-concurrent' }, { usage: 'u-concurrent' }, { names: ['boomer', 'boom'] }];
  await post(D, '/api/commands/reset', { pluginId: ids.boom });
  const conc = await Promise.all(fields.map((changes) => post(D, '/api/commands/update', { pluginId: ids.boom, changes })));
  const merged = readFileOv().plugins[ids.boom];
  record('8 simultaneous edits of the same command are serialized: none is lost (no lost-update race)', conc.every((r) => r.status === 200) && Object.keys(merged).sort().join() === 'category,cooldownMs,description,hidden,level,names,scope,usage', `${conc.map((r) => r.status).join(',')} ${Object.keys(merged)}`);
  const noTmp = fs.readdirSync(path.join(tmpRoot, 'database')).filter((f) => f.includes('.tmp'));
  const backups = fs.readdirSync(path.join(tmpRoot, 'database', 'backups')).filter((f) => f.startsWith('command-overrides-'));
  record('Every write is atomic (no temp files left) and backed up (kept to the newest 20)', noTmp.length === 0 && backups.length >= 5 && backups.length <= co.BACKUPS_KEPT, `tmp=${noTmp.length} backups=${backups.length}`);

  // ------------------------------------------------ orphans + corruption
  const cur = readFileOv(); cur.plugins['removed/plugin.js'] = { level: 'elite' }; fs.writeFileSync(overridesFile(), JSON.stringify(cur));
  const orph = await req('GET', '/api/commands', D);
  record('An override whose plugin file was removed is reported as orphaned (not silently dropped, not applied)', orph.data.orphans.includes('removed/plugin.js') && orph.data.catalog.length === 7);
  fs.writeFileSync(overridesFile(), '{corrupt');
  const corrupt = await req('GET', '/api/commands', D);
  const heal = await post(D, '/api/commands/update', { pluginId: ids.xo, changes: { level: 'owner' } });
  record('A corrupt overrides file is reported, treated as empty (bots keep running on the file values), and the next save writes a valid file', corrupt.data.fileError && heal.status === 200 && readFileOv().plugins[ids.xo].level === 'owner');

  // ------------------------------------------------ audit, pages, static wiring
  const auditText = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  const wantAudit = ['command_update', 'command_reset', 'command_bulk', 'command_category', 'command_import', 'command_undo'];
  record('Every kind of change is audited - with the changed FIELD names, never their text', wantAudit.every((a) => auditText.includes(`"${a}"`)) && !auditText.includes('new description') && !auditText.includes('d-concurrent') && !auditText.includes('UNDO-ME'));
  const page = await fetch(`${BASE}/commands`, { headers: { Cookie: dev.cookie }, redirect: 'manual' });
  const pageUser = await fetch(`${BASE}/commands`, { headers: { Cookie: usr.cookie }, redirect: 'manual' });
  const pageHtml = await page.text();
  record('The Command Control page is served to the developer and a regular user is sent to their own area', page.status === 200 && pageHtml.includes('/api/commands') && pageUser.status === 302 && pageUser.headers.get('location') === '/my');
  const me = await req('GET', '/api/auth/me', D), meMgr = await req('GET', '/api/auth/me', M);
  record('Only the developer holds the commands.manage permission (a manager does not)', me.data.permissions.includes('commands.manage') && !meMgr.data.permissions.includes('commands.manage') && meMgr.data.permissions.includes('plugins.view'));
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const loader = read('handlers/plugins.js'), main = read('main.js');
  record('[static] the real plugin loader applies the overrides on load and on demand, judges protection on the original names too, and has the emergency switch', loader.includes('commandOverrides.applyToHandler(handler') && loader.includes('export function reapplyCommandOverrides') && loader.includes('export function getCommandCatalog') && loader.includes('ASTA_IGNORE_COMMAND_OVERRIDES') && loader.includes('handler.__base?.names') && main.includes('applyCommandOverrides:') && main.includes('getCommandCatalog:') && read('core/account/dashboardMethods.js').includes("'applyCommandOverrides'"));
  record('[static] no plugin file is ever written by this feature', !/writeFile|appendFile/.test(read('dashboard/lib/commands-routes.js')) && !/writeFile[^;]*plugins/.test(read('core/commandOverrides.js')));
}

let crashed = null;
try { await main(); } catch (e) { crashed = e; console.log('TEST CRASHED:', e?.stack || e); record('test run completed without crashing', false, String(e?.message || e)); }
const passed = results.filter((r) => r.pass).length, failed = results.length - passed;
console.log(`\n${passed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}.`);
for (const r of results.filter((x) => !x.pass)) console.log(`  FAILED: ${r.name}`);
try { await central.stop(); await manager.stopAll(); } catch (e) { /* cleanup */ }
fs.rmSync(tmpRoot, { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
