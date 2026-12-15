/**
 * core/account/socketPath.selftest.mjs
 * -----------------------------------------------------------------------
 * Stage 6.1.1 fix - regression test for the exact bug just reported:
 * ControlServer.js (the Supervisor's listening side) and
 * dashboard/lib/supervisor-client.js (the Dashboard's connecting side)
 * silently computed two DIFFERENT default socket paths after Stage 6.1
 * added the Android-shared-storage fallback to only one of them - so the
 * Dashboard would show "The Supervisor is not reachable right now" even
 * though the Supervisor was actually running, just listening somewhere
 * else. See core/account/socketPath.js's header for the full story.
 *
 * Run with: node core/account/socketPath.selftest.mjs
 * (requires fs-extra, like the rest of the account layer's own selftests,
 * because it constructs a real ControlServer against a real AccountManager)
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { resolveDefaultSocketPath } from './socketPath.js';
import { ControlServer } from './ControlServer.js';
import { createSupervisorClient } from '../../dashboard/lib/supervisor-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS - ${name}`);
    passed += 1;
  } catch (e) {
    console.log(`FAIL - ${name}: ${e?.stack || e}`);
    failed += 1;
  }
}

test('resolveDefaultSocketPath: ordinary filesystem', () => {
  assert.strictEqual(
    resolveDefaultSocketPath('/home/user/AstaBot'),
    path.join('/home/user/AstaBot', 'database', 'supervisor.sock')
  );
});

test('resolveDefaultSocketPath: falls back under Android shared storage', () => {
  assert.strictEqual(
    resolveDefaultSocketPath('/storage/emulated/0/AstaBot'),
    path.join(os.homedir(), '.asta', 'supervisor.sock')
  );
});

test('ControlServer and the Dashboard client resolve to the EXACT SAME path on an ordinary filesystem', () => {
  const projectRoot = '/home/user/AstaBot';
  const server = new ControlServer({ accountManager: { projectRoot } });
  const client = createSupervisorClient({ projectRoot });
  assert.strictEqual(server.socketPath, client.socketPath,
    `Supervisor listens on "${server.socketPath}" but the Dashboard client connects to "${client.socketPath}" - this exact mismatch is the bug that was just reported.`);
});

test('ControlServer and the Dashboard client resolve to the EXACT SAME path under Android shared storage', () => {
  const projectRoot = '/storage/emulated/0/AstaBot';
  const server = new ControlServer({ accountManager: { projectRoot } });
  const client = createSupervisorClient({ projectRoot });
  assert.strictEqual(server.socketPath, client.socketPath,
    `Supervisor listens on "${server.socketPath}" but the Dashboard client connects to "${client.socketPath}" - this exact mismatch is the bug that was just reported.`);
});

test('an explicit SUPERVISOR_SOCKET_PATH-style override is honored identically by both sides', () => {
  const projectRoot = '/storage/emulated/0/AstaBot';
  const override = '/custom/shared/path.sock';
  const server = new ControlServer({ accountManager: { projectRoot }, socketPath: override });
  const client = createSupervisorClient({ projectRoot, socketPath: override });
  assert.strictEqual(server.socketPath, override);
  assert.strictEqual(client.socketPath, override);
});

test('neither ControlServer.js nor supervisor-client.js keeps its own independent path computation anymore', () => {
  const controlServerSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'core', 'account', 'ControlServer.js'), 'utf8');
  const clientSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'dashboard', 'lib', 'supervisor-client.js'), 'utf8');
  assert.ok(/from ['"].*socketPath\.js['"]/.test(controlServerSrc), 'ControlServer.js must import the shared resolveDefaultSocketPath');
  assert.ok(/from ['"].*socketPath\.js['"]/.test(clientSrc), 'supervisor-client.js must import the shared resolveDefaultSocketPath');
  assert.ok(!/path\.join\([^)]*['"]database['"],\s*['"]supervisor\.sock['"]\)/.test(clientSrc.replace(/\/\/.*$/gm, '')),
    'supervisor-client.js must not reintroduce its own hardcoded database/supervisor.sock computation (comments referencing it are fine, code is not)');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
