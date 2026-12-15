/**
 * dashboard/server.portRetry.selftest.mjs
 * -----------------------------------------------------------------------
 * Stage 6.1.3 fix - regression test for the reported
 * "Failed to start (listen EADDRINUSE: address already in use
 * 127.0.0.1:8787). Bot continues running without it." error.
 *
 * Root cause: this project's Multi-Account architecture has EVERY
 * account's Worker start its own Dashboard instance, and they all used
 * the same DASHBOARD_PORT default (8787) - so any account after the
 * first one to bind it found the port already taken and disabled its own
 * Dashboard outright.
 *
 * This test starts two real Dashboard instances back to back, in this
 * one process, against a real port - exactly the situation two
 * concurrently-running accounts create - and proves the second one moves
 * itself to the next free port automatically instead of failing. Each
 * instance runs from its own throwaway copy of dashboard/{server.js,lib/}
 * so its DATA_DIR (bootstrap admin credentials, audit log, scheduler
 * state - none of which can be redirected via config) never touches this
 * project's real dashboard/data/.
 *
 * Uses only Node's built-in http/fs/path/crypto (no fs-extra, no other
 * external dependency) - same as dashboard/server.js itself.
 *
 * Run with: node dashboard/server.portRetry.selftest.mjs
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import net from 'net';
import { fileURLToPath, pathToFileURL } from 'url';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS - ${name}`);
    passed += 1;
  } catch (e) {
    console.log(`FAIL - ${name}: ${e?.stack || e}`);
    failed += 1;
  }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function fakeContext() {
  return {
    getStats: () => ({}),
    getHistoryPath: () => '',
    getPlugins: () => ({}),
    loadPlugins: async () => ({}),
    getLastTelemetryError: () => null,
    reload: () => {},
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_DASHBOARD_DIR = __dirname;
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'asta-dashboard-port-selftest-'));

/**
 * dashboard/server.js's DATA_DIR (and every dashboard/lib/*.js module's
 * own copy of it) is computed as `path.join(__dirname, ..., "data")` -
 * i.e. always relative to wherever THAT FILE physically lives, with no
 * way to override it. Importing the real dashboard/server.js directly
 * from this test would therefore write real bootstrap-admin credentials,
 * audit-log entries, and scheduler state straight into this project's
 * OWN dashboard/data/ folder. So each "instance" this test starts is a
 * full copy of the project's dashboard/, core/, and utils/ directories
 * (dashboard/lib/supervisor-client.js reaches into core/account/, which
 * reaches into utils/ - same relative layout as the real project, just
 * rooted in its own scratch directory) - __dirname there resolves to the
 * copy, so DATA_DIR is fully isolated, and the real project's
 * dashboard/data/ is never touched.
 */
const PROJECT_ROOT = path.resolve(REAL_DASHBOARD_DIR, '..');
function makeIsolatedDashboardInstance(name) {
  const dest = path.join(SCRATCH, name);
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(path.join(PROJECT_ROOT, 'dashboard'), path.join(dest, 'dashboard'), { recursive: true });
  fs.cpSync(path.join(PROJECT_ROOT, 'core'), path.join(dest, 'core'), { recursive: true });
  fs.cpSync(path.join(PROJECT_ROOT, 'utils'), path.join(dest, 'utils'), { recursive: true });
  return pathToFileURL(path.join(dest, 'dashboard', 'server.js')).href;
}

await test('a second Dashboard instance auto-retries to the next port instead of failing (DASHBOARD_PORT not pinned)', async () => {
  // Deliberately NOT setting DASHBOARD_PORT here - that's the exact
  // real-world scenario (an operator running two accounts, neither with
  // DASHBOARD_PORT configured, both falling back to the same built-in
  // default). Setting DASHBOARD_PORT to control the test port would mark
  // it "explicit" and disable the very retry behavior under test.
  const prevEnv = { DASHBOARD_PORT: process.env.DASHBOARD_PORT, DASHBOARD_ENABLED: process.env.DASHBOARD_ENABLED, DASHBOARD_ADMIN_USER: process.env.DASHBOARD_ADMIN_USER, DASHBOARD_ADMIN_PASSWORD: process.env.DASHBOARD_ADMIN_PASSWORD };
  delete process.env.DASHBOARD_PORT;
  process.env.DASHBOARD_ENABLED = 'true';
  process.env.DASHBOARD_ADMIN_USER = 'test-admin';
  process.env.DASHBOARD_ADMIN_PASSWORD = 'test-password-for-selftest-only';
  const DEFAULT_PORT = 8787; // dashboard/lib/config.js's own built-in default

  const mod1 = await import(makeIsolatedDashboardInstance('instance1'));
  const mod2 = await import(makeIsolatedDashboardInstance('instance2'));

  const ctx = fakeContext();
  let server1, server2;
  try {
    server1 = mod1.startDashboard(ctx);
    // Give the first server a moment to actually bind before starting the second.
    await new Promise((r) => setTimeout(r, 150));
    server2 = mod2.startDashboard(ctx);
    await new Promise((r) => setTimeout(r, 250));

    const port1 = mod1.getDashboardPort();
    const port2 = mod2.getDashboardPort();

    assert.strictEqual(port1, DEFAULT_PORT, `the first Dashboard instance should bind the built-in default port ${DEFAULT_PORT}, got ${port1}`);
    assert.ok(port2 !== null, 'the second Dashboard instance must still end up running (not disabled) despite the port collision');
    assert.notStrictEqual(port2, port1, 'the second instance must move to a DIFFERENT port instead of silently failing');
    assert.strictEqual(port2, DEFAULT_PORT + 1, `expected the second instance to land on ${DEFAULT_PORT + 1} (the very next port), got ${port2}`);
  } finally {
    if (server1) await mod1.stopDashboard();
    if (server2) await mod2.stopDashboard();
    for (const k of Object.keys(prevEnv)) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  }
});

await test('an EXPLICIT DASHBOARD_PORT collision is still reported, never silently moved', async () => {
  const freePort = await findFreePort();
  const prevEnv = { DASHBOARD_PORT: process.env.DASHBOARD_PORT, DASHBOARD_ENABLED: process.env.DASHBOARD_ENABLED, DASHBOARD_ADMIN_USER: process.env.DASHBOARD_ADMIN_USER, DASHBOARD_ADMIN_PASSWORD: process.env.DASHBOARD_ADMIN_PASSWORD };
  process.env.DASHBOARD_PORT = String(freePort);
  process.env.DASHBOARD_ENABLED = 'true';
  process.env.DASHBOARD_ADMIN_USER = 'test-admin';
  process.env.DASHBOARD_ADMIN_PASSWORD = 'test-password-for-selftest-only';

  // Occupy the port with a plain, unrelated TCP server first, so anything
  // that DOES try to move off it would collide with something that isn't
  // even a Dashboard instance - isolates this test from the previous one.
  const occupier = net.createServer();
  await new Promise((resolve) => occupier.listen(freePort, '127.0.0.1', resolve));

  const errors = [];
  const origError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };

  const mod = await import(makeIsolatedDashboardInstance('instance-explicit'));
  let server;
  try {
    server = mod.startDashboard(fakeContext());
    await new Promise((r) => setTimeout(r, 250));
    assert.strictEqual(mod.getDashboardPort(), null, 'with an explicit, colliding DASHBOARD_PORT, the Dashboard must end up NOT running, not silently rebound elsewhere');
    assert.ok(errors.some((e) => e.includes('Failed to start')), `expected a "Failed to start" error to be logged, got: ${JSON.stringify(errors)}`);
  } finally {
    console.error = origError;
    if (server) await mod.stopDashboard();
    occupier.close();
    for (const k of Object.keys(prevEnv)) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(SCRATCH, { recursive: true, force: true });
if (failed > 0) process.exit(1);
