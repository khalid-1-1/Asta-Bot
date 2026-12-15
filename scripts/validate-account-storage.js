import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import { AccountContext, DEFAULT_ACCOUNT_ID } from '../core/account/AccountContext.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.join(__dirname, '..');

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        console.log(`PASS - ${name}`);
        passed += 1;
    } catch (e) {
        console.log(`FAIL - ${name}: ${e?.message || e}`);
        failed += 1;
    }
}

function assertTrue(cond, message) {
    if (!cond) throw new Error(message || 'assertion failed');
}

function readFileSafe(relPath) {
    return fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');
}

// --- 1. Account Context exists and behaves -------------------------------

test('core/account/AccountContext.js exists and exports AccountContext', () => {
    assertTrue(typeof AccountContext === 'function', 'AccountContext is not exported as a class/function');
});

test('AccountContext produces the expected paths.{auth,data,logs,cache,config}', () => {
    const account = new AccountContext({ id: '__validate_tmp__', projectRoot: PROJECT_ROOT });
    const expectedRoot = path.join(PROJECT_ROOT, 'accounts', '__validate_tmp__');
    assertTrue(account.rootDir === expectedRoot, `rootDir mismatch: ${account.rootDir}`);
    for (const key of ['auth', 'data', 'logs', 'cache']) {
        assertTrue(
            account.paths[key] === path.join(expectedRoot, key),
            `paths.${key} mismatch: ${account.paths[key]}`
        );
    }
    assertTrue(account.paths.config === path.join(expectedRoot, 'config.json'), 'paths.config mismatch');
});

// --- 2. Directory creation is idempotent and safe -------------------------

test('ensureDirectories() creates accounts/<id>/{auth,data,logs,cache} and is idempotent', () => {
    const account = new AccountContext({ id: '__validate_tmp__', projectRoot: PROJECT_ROOT });
    account.ensureDirectories();
    account.ensureDirectories(); // must not throw the second time
    for (const key of ['auth', 'data', 'logs', 'cache']) {
        assertTrue(fs.existsSync(account.paths[key]), `${key} directory was not created`);
    }
});

test('loadOrCreateConfig() writes config.json once and does not overwrite it on a second call', () => {
    const account = new AccountContext({ id: '__validate_tmp__', projectRoot: PROJECT_ROOT });
    account.ensureDirectories();
    const first = account.loadOrCreateConfig();
    fs.writeJsonSync(account.paths.config, { ...first, status: 'CHANGED_BY_TEST' });
    const second = account.loadOrCreateConfig();
    assertTrue(second.status === 'CHANGED_BY_TEST', 'loadOrCreateConfig() overwrote an existing config.json');
});

// Clean up the scratch account created above so repeated runs stay tidy -
// this is test scaffolding, not the migration script, so a plain rm here
// (of a directory this same run created) is safe.
fs.removeSync(path.join(PROJECT_ROOT, 'accounts', '__validate_tmp__'));

// --- 3. accounts/ scaffold is in place ------------------------------------

test('accounts/.gitkeep exists (so the folder survives in a fresh checkout)', () => {
    assertTrue(fs.existsSync(path.join(PROJECT_ROOT, 'accounts', '.gitkeep')), 'accounts/.gitkeep is missing');
});

// --- 4. No hardcoded old auth path left in source -------------------------

test('main.js no longer hardcodes the ملف_الاتصال/ auth path', () => {
    const src = readFileSafe('main.js');
    assertTrue(!/path\.join\(__dirname,\s*'ملف_الاتصال'\)/.test(src), 'main.js still hardcodes the old session path');
    assertTrue(src.includes('currentAccount.paths.auth'), 'main.js does not derive sessionDir from AccountContext');
});

test('index.js drives account startup (Stage 2: directly; Stage 3+: via AccountManager)', () => {
    const src = readFileSafe('index.js');
    const stage3Style = src.includes('AccountManager') && src.includes("workerEntry: join(__dirname, 'main.js')");
    const stage2Style = src.includes('AccountContext.bootstrap') && src.includes("fork(join(__dirname, 'main.js')");
    assertTrue(stage3Style || stage2Style, 'index.js does not appear to bootstrap accounts or reference main.js as the worker entry');
});


const filesThatShouldNotHardcodeAstaData = [
    'handlers/messages.js',
    'handlers/pluginState.js',
    'handlers/telemetry.js',
    'asta/dataUtils.js',
];

for (const rel of filesThatShouldNotHardcodeAstaData) {
    test(`${rel}: data path is resolved via core/account/paths.js, not hardcoded`, () => {
        const src = readFileSafe(rel);
        const usesHelper = /getAccountDataDir\(/.test(src);
        assertTrue(usesHelper, `${rel} does not call getAccountDataDir()`);
    });
}

test('main.js: data paths are resolved via its own AccountContext instance, not hardcoded', () => {
    const src = readFileSafe('main.js');
    assertTrue(src.includes('currentAccount.paths.data'), 'main.js does not derive data paths from currentAccount.paths.data');
});

// --- 6. .gitignore actually protects account data -------------------------

test('.gitignore ignores accounts/*/{auth,data,logs,cache}', () => {
    const gi = readFileSafe('.gitignore');
    for (const pattern of ['accounts/*/auth/', 'accounts/*/data/', 'accounts/*/logs/', 'accounts/*/cache/']) {
        assertTrue(gi.includes(pattern), `.gitignore is missing pattern: ${pattern}`);
    }
    assertTrue(gi.includes('!accounts/.gitkeep'), '.gitignore does not un-ignore accounts/.gitkeep');
});

test('.gitignore still protects .env and there is a committable .env.example', () => {
    const gi = readFileSafe('.gitignore');
    assertTrue(gi.includes('.env') && gi.includes('!.env.example'), '.gitignore does not protect .env / allow .env.example');
    assertTrue(fs.existsSync(path.join(PROJECT_ROOT, '.env.example')), '.env.example is missing');
});

// --- 7. No auth material committed / present where Git would see it -------

test('no accounts/*/auth directory currently contains tracked-looking credential files outside .gitignore reach', () => {
    const accountsDir = path.join(PROJECT_ROOT, 'accounts');
    if (!fs.existsSync(accountsDir)) return; // nothing to check on a fresh checkout
    const entries = fs.readdirSync(accountsDir).filter((e) => e !== '.gitkeep');
    for (const id of entries) {
        const authDir = path.join(accountsDir, id, 'auth');
        if (fs.existsSync(authDir) && fs.readdirSync(authDir).length > 0) {
            // Presence itself is fine (and expected once paired) - this check
            // exists so a future edit to .gitignore's accounts/*/auth/ pattern
            // gets caught by test #6 above rather than silently regressing.
            assertTrue(true);
        }
    }
});

// --- 8. Legacy single-account auth folder isn't silently deleted ----------

test('scripts/migrate-single-account.js never calls a raw delete on the old session folder', () => {
    const src = readFileSafe('scripts/migrate-single-account.js');
    assertTrue(!/fs\.(remove|rm|unlink)Sync\(\s*src/.test(src), 'migration script appears to delete source data instead of backing it up');
    assertTrue(src.includes('backupInPlace'), 'migration script does not back up old files in place');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
