/**
 * scripts/repo-hygiene.test.mjs
 * -----------------------------------------------------------------------
 * Keeps the repository clean (Stage 10). Four checks:
 *
 *  1. DEPENDENCIES  every package in package.json "dependencies" is imported by
 *     some source file, and every third-party package the source imports is
 *     declared (no dead dependency, no undeclared one).
 *  2. LOCKFILE      package-lock.json's root lists exactly the packages of
 *     package.json (an out-of-sync lock makes `npm ci` fail in CI).
 *  3. RUNTIME DATA  WhatsApp auth, sessions, dashboard users, logs, caches,
 *     registry, console config, .env, backups and atomic-write leftovers are
 *     git-ignored (checked with `git check-ignore`), while the .gitkeep files and
 *     .env.example are NOT; and no such file is tracked.
 *     (Skipped - reported as SKIP - when this is not a git checkout.)
 *  4. DEAD FILES    every tracked source file (.js/.mjs/.cjs/.html/.css) outside
 *     plugins/, the theme assets and the tests is referenced, by name, from at
 *     least one OTHER tracked file. Entry points are listed below.
 *
 * Run with: npm run test:repo-hygiene
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { builtinModules } from 'module';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0, skipped = 0;
function check(name, ok, detail = '') {
  if (ok) { console.log(`PASS - ${name}`); passed++; }
  else { console.log(`FAIL - ${name}${detail ? ' :: ' + detail : ''}`); failed++; }
}
function skip(name, why) { console.log(`SKIP - ${name} :: ${why}`); skipped++; }

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
let isRepo = false;
try { isRepo = git('rev-parse', '--is-inside-work-tree').trim() === 'true'; } catch (e) { isRepo = false; }

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
// The files of the project: tracked ones when this is a git checkout, otherwise everything on disk minus runtime data folders.
const files = isRepo
  ? git('ls-files', '-z').split('\0').filter(Boolean)
  : walk(ROOT).map((f) => path.relative(ROOT, f).split(path.sep).join('/')).filter((f) => !/^(accounts|database|dashboard\/data)\//.test(f));
const isSource = (f) => /\.(js|mjs|cjs)$/.test(f);
const read = (f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch (e) { return ''; } };

// ---------------------------------------------------------------- 1. dependencies
const pkg = JSON.parse(read('package.json'));
const declared = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]);
const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
const imported = new Set();
const spec = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)(['"])([^'"\n]+)\1/gm;
for (const f of files.filter(isSource)) {
  for (const m of read(f).matchAll(spec)) {
    const s = m[2];
    if (s.startsWith('.') || s.startsWith('/') || builtins.has(s.split('/')[0]) || builtins.has(s)) continue;
    if (!/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(\/.*)?$/.test(s)) continue; // ignore text that merely looks like an import
    imported.add(s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0]);
  }
}
const unusedDeps = [...declared].filter((d) => !imported.has(d));
const undeclared = [...imported].filter((d) => !declared.has(d));
check('every dependency in package.json is actually imported by the source', unusedDeps.length === 0, unusedDeps.join(', '));
check('every third-party package the source imports is declared in package.json', undeclared.length === 0, undeclared.join(', '));

// ---------------------------------------------------------------- 2. lockfile
const lock = JSON.parse(read('package-lock.json'));
const lockRoot = new Set(Object.keys(lock.packages?.['']?.dependencies || {}));
const declaredRuntime = new Set(Object.keys(pkg.dependencies || {}));
const extraInLock = [...lockRoot].filter((d) => !declaredRuntime.has(d));
const missingInLock = [...declaredRuntime].filter((d) => !lockRoot.has(d) || !lock.packages[`node_modules/${d}`]);
check('package-lock.json is in sync with package.json (same root dependencies, all resolved)', extraInLock.length === 0 && missingInLock.length === 0, `extra in lock: ${extraInLock.join(', ') || '-'}; missing: ${missingInLock.join(', ') || '-'}`);

// ---------------------------------------------------------------- 3. runtime data vs git
if (!isRepo) {
  skip('runtime data is git-ignored', 'not a git checkout');
  skip('no runtime data is tracked', 'not a git checkout');
} else {
  const ignored = (p) => { try { git('check-ignore', '-q', '--', p); return true; } catch (e) { return false; } };
  const mustIgnore = [
    'accounts/acc_1/auth/creds.json', 'accounts/acc_1/data/History.txt', 'accounts/acc_1/data/pluginState.json', 'accounts/acc_1/logs/bot.log',
    'accounts/acc_1/cache/x.json', 'accounts/acc_1/config.json',
    'database/accounts.json', 'database/console.json', 'database/command-overrides.json', 'database/backups/command-overrides-2026-01-01T00-00-00-000Z-ab12.json', 'database/backups/accounts-2026-01-01.json', 'database/accounts.json.tmp.1-2-abc',
    'dashboard/data/admin.json', 'dashboard/data/audit.log', 'dashboard/data/scheduler.json', 'dashboard/data/settings.json', 'dashboard/data/recovery.log',
    'dashboard/data/backups/bk_abc.json', 'dashboard/data/.admin.json.tmp-1-2-abc',
    '.env', '.env.production', 'enc', 'enc1', 'temp/video.mp4', 'logs/bot.log',
  ];
  const notIgnored = ['accounts/.gitkeep', 'database/.gitkeep', 'database/backups/.gitkeep', 'dashboard/data/backups/.gitkeep', '.env.example', 'package-lock.json', 'README.md'];
  const wronglyVisible = mustIgnore.filter((p) => !ignored(p));
  const wronglyIgnored = notIgnored.filter((p) => ignored(p));
  check('WhatsApp auth, sessions, dashboard users, logs, caches, registry, console config, .env and temp files are git-ignored', wronglyVisible.length === 0, wronglyVisible.join(', '));
  check('the .gitkeep placeholders, .env.example and the lockfile are NOT ignored', wronglyIgnored.length === 0, wronglyIgnored.join(', '));
  const trackedRuntime = files.filter((f) => /^(accounts|database|dashboard\/data)\//.test(f) && !f.endsWith('.gitkeep'));
  check('no runtime data file is tracked by git', trackedRuntime.length === 0, trackedRuntime.join(', '));
}

// ---------------------------------------------------------------- 4. dead files
const ENTRY_POINTS = new Set(['index.js', 'main.js', 'ecosystem.config.cjs']);
const candidates = files.filter((f) =>
  /\.(js|mjs|cjs|html|css)$/.test(f) &&
  !ENTRY_POINTS.has(f) &&
  !f.startsWith('plugins/') &&            // loaded dynamically by handlers/plugins.js
  !f.startsWith('asta/themes/') &&        // loaded dynamically by core/account/themeConfig.js
  !f.startsWith('.github/') &&
  !/\.(test|selftest)\.mjs$/.test(f) &&   // run by npm scripts (checked below)
  !f.startsWith('scripts/__fixtures__/'));
const textFiles = files.filter((f) => /\.(js|mjs|cjs|json|md|html|css|yml|yaml|service|conf|example)$/.test(f) || /Caddyfile/.test(f));
const bodies = new Map(textFiles.map((f) => [f, read(f)]));
const unreferenced = candidates.filter((f) => {
  const base = path.basename(f);
  for (const [g, body] of bodies) { if (g !== f && (body.includes(base) || body.includes(f))) return false; }
  return true;
});
check('no source/HTML/CSS file is left unreferenced (dead)', unreferenced.length === 0, unreferenced.join(', '));
const scriptsText = JSON.stringify(pkg.scripts || {});
const unwiredTests = files.filter((f) => /\.(test|selftest)\.mjs$/.test(f) && !scriptsText.includes(f));
check('every test file is wired into an npm script', unwiredTests.length === 0, unwiredTests.join(', '));

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
if (failed) process.exit(1);
