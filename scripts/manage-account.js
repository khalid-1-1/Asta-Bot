#!/usr/bin/env node

import path from 'path';
import { fileURLToPath } from 'url';
import { AccountManager } from '../core/account/AccountManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.join(__dirname, '..');

function printAccount(a) {
    console.log(`  ${a.accountId}  status=${a.status}  createdAt=${a.createdAt}  lastConnectedAt=${a.lastConnectedAt || '-'}`);
}

async function main() {
    const [, , cmd, arg] = process.argv;
    const manager = new AccountManager({
        projectRoot: PROJECT_ROOT,
        workerEntry: path.join(PROJECT_ROOT, 'main.js'),
    });
    await manager.init();

    if (cmd === 'list') {
        const accounts = manager.listAccounts();
        console.log(`\n${accounts.length} account(s):`);
        accounts.forEach(printAccount);
        console.log('');
        return;
    }

    if (cmd === 'create') {
        const record = await manager.createAccount(arg || undefined);
        console.log(`\nCreated account:`);
        printAccount(record);
        console.log('\nNote: if the Supervisor (index.js) is already running, restart it to pick up this new account - there is no live reload yet.\n');
        return;
    }

    if (cmd === 'delete') {
        if (!arg) {
            console.error('Usage: node scripts/manage-account.js delete <id>');
            process.exit(1);
        }
        const record = manager.getAccount(arg);
        if (record && record.status && !['offline', 'failed'].includes(record.status)) {
            console.error(`Refusing to delete "${arg}": registry shows status="${record.status}" (looks like it may still be running). Stop the Supervisor or that account first, then retry.`);
            process.exit(1);
        }
        await manager.deleteAccount(arg);
        console.log(`\nDeleted account "${arg}" (accounts/${arg}/ removed, registry entry removed).\n`);
        return;
    }

    console.log(`Usage:
  node scripts/manage-account.js list
  node scripts/manage-account.js create [id]
  node scripts/manage-account.js delete <id>`);
    process.exit(cmd ? 1 : 0);
}

main().catch((err) => {
    console.error('Error:', err.message);
    process.exit(1);
});
