/**
 * core/terminalLogger.selftest.mjs
 * -----------------------------------------------------------------------
 * Stage 5, item #33/#34 - Logger tests: no duplicated Account prefix, no
 * missing Account ID, system logs use "[system]", account logs use
 * "[accountId]", non-TTY vs TTY output, log-level filtering.
 *
 * Deliberately has zero dependencies outside core/terminalLogger.js
 * itself (no fs-extra, no fork, no network) so it always runs in any
 * environment, including this one - see docs/STAGE_5_FINAL_AUDIT.md,
 * "Tests Blocked", for why the pre-existing AccountManager.selftest.mjs
 * cannot run here (it needs the fs-extra package, which isn't installed
 * and can't be fetched without network access).
 *
 * Run with: node core/terminalLogger.selftest.mjs
 */

import assert from 'assert';
import { createScopedLogger } from './terminalLogger.js';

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

/** Captures everything a callback writes to process.stdout/stderr and returns it as an array of lines, restoring the real streams afterwards no matter what. */
function captureOutput(fn) {
  const lines = [];
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    fn();
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
  return lines.join('');
}

function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) prev[k] = process.env[k];
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

test('account-scoped line carries the tag exactly once, never doubled', () => {
  const out = withEnv({ ASTA_LOG_FORMAT: 'plain' }, () => {
    return captureOutput(() => createScopedLogger('default').info('Connected to WhatsApp'));
  });
  const occurrences = (out.match(/\[default\]/g) || []).length;
  assert.strictEqual(occurrences, 1, `expected exactly one "[default]" tag, got ${occurrences} in: ${out}`);
  assert.ok(!out.includes('[Account:'), `old "[Account: x]" format leaked through: ${out}`);
});

test('system-scoped line uses "[system]", not an account id', () => {
  const out = withEnv({ ASTA_LOG_FORMAT: 'plain' }, () => {
    return captureOutput(() => createScopedLogger('system').info('Supervisor started'));
  });
  assert.ok(out.includes('[system]'), `missing "[system]" tag in: ${out}`);
});

test('an empty/missing scope still gets a tag, never a blank "[]"', () => {
  const out = withEnv({ ASTA_LOG_FORMAT: 'plain' }, () => {
    return captureOutput(() => createScopedLogger('').info('boot'));
  });
  assert.ok(out.includes('[system]'), `expected fallback to "[system]" for an empty scope, got: ${out}`);
});

test('two different accounts never cross-contaminate each other\'s tag', () => {
  const out = withEnv({ ASTA_LOG_FORMAT: 'plain' }, () => {
    return captureOutput(() => {
      createScopedLogger('default').info('Connected');
      createScopedLogger('khalid_2').warn('Reconnecting');
    });
  });
  assert.ok(out.includes('[default]') && out.includes('Connected'));
  assert.ok(out.includes('[khalid_2]') && out.includes('Reconnecting'));
  assert.ok(!/\[default\][^\n]*\[khalid_2\]/.test(out), `tags bled into the same line: ${out}`);
});

test('non-TTY (plain) mode: full ISO timestamp, no ANSI escape codes', () => {
  const out = withEnv({ ASTA_LOG_FORMAT: 'plain', ASTA_LOG_COLORS: 'off' }, () => {
    return captureOutput(() => createScopedLogger('default').success('Plugins loaded: 48'));
  });
  assert.ok(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(out), `expected an ISO timestamp in plain mode: ${out}`);
  assert.ok(!out.includes('\x1b['), `plain mode must never emit ANSI escape codes: ${JSON.stringify(out)}`);
});

test('pretty (TTY-style) mode: short clock time, colors on when forced on', () => {
  const out = withEnv({ ASTA_LOG_FORMAT: 'pretty', ASTA_LOG_COLORS: 'on' }, () => {
    return captureOutput(() => createScopedLogger('default').error('Connection failed'));
  });
  assert.ok(/\[\d{2}:\d{2}:\d{2}\]/.test(out), `expected a short HH:MM:SS clock in pretty mode: ${out}`);
  assert.ok(out.includes('\x1b['), `expected ANSI color codes when ASTA_LOG_COLORS=on: ${JSON.stringify(out)}`);
});

test('ASTA_LOG_LEVEL filters out lower-priority levels', () => {
  const out = withEnv({ ASTA_LOG_FORMAT: 'plain', ASTA_LOG_LEVEL: 'warn' }, () => {
    return captureOutput(() => {
      createScopedLogger('default').debug('noisy debug line');
      createScopedLogger('default').info('routine info line');
      createScopedLogger('default').warn('Reconnecting');
      createScopedLogger('default').error('Connection failed');
    });
  });
  assert.ok(!out.includes('noisy debug line'));
  assert.ok(!out.includes('routine info line'));
  assert.ok(out.includes('Reconnecting'));
  assert.ok(out.includes('Connection failed'));
});

test('error/warn go to stderr, info/success go to stdout', () => {
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  const outLines = [];
  const errLines = [];
  process.stdout.write = (c) => { outLines.push(String(c)); return true; };
  process.stderr.write = (c) => { errLines.push(String(c)); return true; };
  try {
    withEnv({ ASTA_LOG_FORMAT: 'plain' }, () => {
      const log = createScopedLogger('default');
      log.info('Account ready');
      log.error('Connection failed');
    });
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
  assert.ok(outLines.join('').includes('Account ready'));
  assert.ok(errLines.join('').includes('Connection failed'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
