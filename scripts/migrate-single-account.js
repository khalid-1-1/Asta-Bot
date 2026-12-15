#!/usr/bin/env node

import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import { AccountContext, DEFAULT_ACCOUNT_ID } from '../core/account/AccountContext.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.join(__dirname, '..');

function parseAccountIdArg() {
    const idx = process.argv.indexOf('--account');
    if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
    return process.env.ASTA_ACCOUNT_ID || DEFAULT_ACCOUNT_ID;
}

function timestampSuffix() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Renames `src` to `src.migrated-<timestamp>` - never a delete. */
function backupInPlace(src) {
    const backupPath = `${src}.migrated-${timestampSuffix()}`;
    fs.renameSync(src, backupPath);
    return backupPath;
}

/**
 * Copies a single file from `src` to `destDir/basename`, then backs up
 * `src` in place. Skips (does nothing) if `src` doesn't exist or the
 * destination already exists.
 */
function migrateFile(src, destDir, destName = path.basename(src)) {
    const dest = path.join(destDir, destName);
    if (fs.existsSync(dest)) {
        console.log(`  SKIPPED (destination exists): ${path.relative(PROJECT_ROOT, dest)}`);
        return;
    }
    if (!fs.existsSync(src)) {
        console.log(`  NOTHING TO MIGRATE: ${path.relative(PROJECT_ROOT, src)} (not present)`);
        return;
    }
    fs.ensureDirSync(destDir);
    fs.copySync(src, dest);
    const backupPath = backupInPlace(src);
    console.log(`  MIGRATED: ${path.relative(PROJECT_ROOT, src)} -> ${path.relative(PROJECT_ROOT, dest)}`);
    console.log(`    (old file kept as ${path.relative(PROJECT_ROOT, backupPath)})`);
}

/**
 * Same idea as migrateFile but for a whole directory (used for the
 * WhatsApp auth/session folder, which is several files, not one).
 */
function migrateDirectory(src, dest) {
    const destHasContent = fs.existsSync(dest) && fs.readdirSync(dest).length > 0;
    if (destHasContent) {
        console.log(`  SKIPPED (destination already has content): ${path.relative(PROJECT_ROOT, dest)}`);
        return;
    }
    const srcHasContent = fs.existsSync(src) && fs.readdirSync(src).length > 0;
    if (!srcHasContent) {
        console.log(`  NOTHING TO MIGRATE: ${path.relative(PROJECT_ROOT, src)} (not present or empty)`);
        return;
    }
    fs.ensureDirSync(dest);
    fs.copySync(src, dest);
    const backupPath = backupInPlace(src);
    console.log(`  MIGRATED: ${path.relative(PROJECT_ROOT, src)}/ -> ${path.relative(PROJECT_ROOT, dest)}/`);
    console.log(`    (old folder kept as ${path.relative(PROJECT_ROOT, backupPath)}/)`);
}

function main() {
    const accountId = parseAccountIdArg();
    console.log(`\nAsta Stage 2 migration -> account "${accountId}"\n${'-'.repeat(50)}`);

    const account = new AccountContext({ id: accountId, projectRoot: PROJECT_ROOT });
    account.ensureDirectories();
    account.loadOrCreateConfig();

    console.log('\n[1/3] WhatsApp session (auth)');
    migrateDirectory(path.join(PROJECT_ROOT, 'ملف_الاتصال'), account.paths.auth);

    console.log('\n[2/3] Account data files');
    const legacyDataDir = path.join(PROJECT_ROOT, 'asta', 'data');
    const legacyAstaDir = path.join(PROJECT_ROOT, 'asta');
    [
        [path.join(legacyDataDir, 'History.txt'), account.paths.data],
        [path.join(legacyDataDir, 'groupStates.json'), account.paths.data],
        [path.join(legacyDataDir, 'pluginState.json'), account.paths.data],
        [path.join(legacyDataDir, 'stats.json'), account.paths.data],
        [path.join(legacyDataDir, '3dd.json'), account.paths.data],
        [path.join(legacyAstaDir, 'welcome.json'), account.paths.data],
        [path.join(legacyAstaDir, 'welcomeGroups.json'), account.paths.data],
        [path.join(legacyAstaDir, 'guilds.json'), account.paths.data],
        [path.join(PROJECT_ROOT, 'groups.json'), account.paths.data],
        [path.join(PROJECT_ROOT, 'enc'), account.paths.data],
        [path.join(PROJECT_ROOT, 'enc1'), account.paths.data],
    ].forEach(([src, destDir]) => migrateFile(src, destDir));

    console.log('\n[3/3] Deferred (not migrated by this script - see this file\'s header)');
    ['handlers/owner-pro.json', 'handlers/sub-owner.json', 'handlers/elite-pro.json'].forEach((rel) => {
        const p = path.join(PROJECT_ROOT, rel);
        console.log(`  ${fs.existsSync(p) ? 'PRESENT, LEFT IN PLACE' : 'not present'}: ${rel}`);
    });

    console.log(`\nDone. Account "${accountId}" root: ${path.relative(PROJECT_ROOT, account.rootDir)}/`);
    console.log('Re-run this script any time - it only ever acts on files it hasn\'t already migrated.\n');
}

main();
