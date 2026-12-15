import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createAuthStore } from '../dashboard/lib/auth-store.js';

test('temporary password must be changed and expires', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-'));
    const store = createAuthStore(dir);
    store.createUser({ username: 'boss', password: 'Owner-Pass-123', role: 'admin', createdBy: 'test' });
    store.createUser({ username: 'someone', password: 'Start-Pass-123', role: 'user', createdBy: 'test' });

    store.resetPassword('someone', 'Temp-Pass-4567', { temporary: true });
    assert.equal(store.verify('someone', 'Temp-Pass-4567').mustChangePassword, true);
    assert.throws(() => store.changeOwnPassword('someone', 'Temp-Pass-4567', 'Temp-Pass-4567'));

    const file = path.join(dir, 'admin.json');
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('Temp-Pass-4567'));
    fs.writeFileSync(file, raw.replace(/("tempPasswordExpiresAt":\s*")[^"]+/, '$12000-01-01T00:00:00.000Z'));
    assert.equal(store.verify('someone', 'Temp-Pass-4567'), null);

    store.resetPassword('someone', 'Temp-Pass-8901', { temporary: true });
    store.changeOwnPassword('someone', 'Temp-Pass-8901', 'Final-Pass-2345');
    assert.equal(store.verify('someone', 'Final-Pass-2345').mustChangePassword, false);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('username change keeps the user and blocks duplicates', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-'));
    const store = createAuthStore(dir);
    store.createUser({ username: 'boss', password: 'Owner-Pass-123', role: 'admin', createdBy: 'test' });
    const user = store.createUser({ username: 'someone', password: 'Start-Pass-123', role: 'user', createdBy: 'boss' });
    store.createUser({ username: 'taken', password: 'Start-Pass-123', role: 'user', createdBy: 'boss' });
    assert.throws(() => store.changeOwnUsername('someone', 'wrong-password', 'fresh'));
    assert.throws(() => store.changeOwnUsername('someone', 'Start-Pass-123', 'TAKEN'));
    assert.throws(() => store.changeOwnUsername('someone', 'Start-Pass-123', 'a b'));
    const renamed = store.changeOwnUsername('someone', 'Start-Pass-123', 'fresh');
    assert.equal(renamed.userId, store.getUser('fresh').userId);
    assert.equal(store.getUser('someone'), null);
    assert.ok(store.verify('fresh', 'Start-Pass-123'));
    fs.rmSync(dir, { recursive: true, force: true });
});
