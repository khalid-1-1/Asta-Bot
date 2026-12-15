/**
 * dashboard/routeMatching.selftest.mjs
 * -----------------------------------------------------------------------
 * Stage 6.1.5 fix - regression test for the reported "127.0.0.1:8787 says
 * Not found" alert when clicking Delete in the Accounts dashboard.
 *
 * Root cause: dashboard/public/accounts.html built EVERY action's request
 * URL as `/api/accounts/<id>/<action>` - correct for start/stop/restart
 * (`POST /api/accounts/:id/start` etc.), but delete on the server is a
 * bare `DELETE /api/accounts/:id` with NO trailing action segment (see
 * dashboard/server.js's own route dispatch). So the frontend was actually
 * requesting `DELETE /api/accounts/<id>/delete`, which
 * matchAccountsRoute() parses as accountId + an ("delete") action, which
 * matches NONE of the server's account routes (the delete handler
 * specifically requires no action) - falling through to a plain 404
 * "Not found", exactly as shown in the reported screenshot. The delete
 * button's own JS (confirm dialog, disabled state) worked fine; the
 * request it sent could never have succeeded.
 *
 * This test imports the REAL matchAccountsRoute() from dashboard/server.js
 * (exported for exactly this purpose) rather than re-implementing a copy
 * of it, and checks it against the exact URL shape accounts.html builds
 * for delete, from a static read of that file's own source - so this
 * test breaks (correctly) if either side changes without the other.
 *
 * Run with: node dashboard/routeMatching.selftest.mjs
 * (no fs-extra or other external dependency needed)
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { matchAccountsRoute } from './server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

test('matchAccountsRoute: a bare /api/accounts/<id> matches the DELETE handler\'s shape (accountId set, no action)', () => {
  const route = matchAccountsRoute('/api/accounts/acc_a1b2c3d4e5f6');
  assert.ok(route && route.accountId === 'acc_a1b2c3d4e5f6' && !route.action,
    `expected {accountId, action: null}, got ${JSON.stringify(route)}`);
});

test('matchAccountsRoute: /api/accounts/<id>/delete does NOT match the DELETE handler\'s shape (this was the bug)', () => {
  const route = matchAccountsRoute('/api/accounts/acc_a1b2c3d4e5f6/delete');
  assert.ok(route && route.accountId && route.action === 'delete',
    'this URL shape parses as accountId+action, which the delete handler (requiring no action) correctly refuses - proving the old frontend code could never have reached it');
});

test('accounts.html builds a bare /api/accounts/<id> URL for the "delete" action specifically', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'accounts.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>\s*<\/body>/)?.[1] || html;

  // Extract the exact ternary this project's handleAction() uses to build
  // the request URL, and evaluate it for action="delete" the same way the
  // browser would - rather than asserting on exact source text (fragile
  // to reformatting), prove the ACTUAL computed URL is the bare shape.
  const match = script.match(/const url = action === "delete"\s*\?\s*`([^`]+)`\s*:\s*`([^`]+)`/);
  assert.ok(match, 'expected handleAction() to build the URL with an explicit action==="delete" branch - if this no longer matches, the fix may have been reformatted/removed; re-check by eye');

  const id = 'acc_a1b2c3d4e5f6';
  const deleteUrlTemplate = match[1];
  const otherActionUrlTemplate = match[2];
  const deleteUrl = deleteUrlTemplate.replace('${encodeURIComponent(id)}', encodeURIComponent(id));
  const startUrl = otherActionUrlTemplate.replace('${encodeURIComponent(id)}', encodeURIComponent(id)).replace('${action}', 'start');

  assert.strictEqual(deleteUrl, `/api/accounts/${id}`, `delete must request the bare account URL, got: ${deleteUrl}`);
  assert.strictEqual(startUrl, `/api/accounts/${id}/start`, `start must still request the action-suffixed URL, got: ${startUrl}`);

  // And tie it back to the real server-side matcher: the URL the frontend
  // now actually builds for delete must be the shape the DELETE handler
  // accepts.
  const route = matchAccountsRoute(deleteUrl);
  assert.ok(route && route.accountId === id && !route.action,
    `the frontend's delete URL must match the DELETE handler's expected shape, got route=${JSON.stringify(route)}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
