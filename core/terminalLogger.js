/**
 * core/terminalLogger.js
 * -----------------------------------------------------------------------
 * Stage 5 (Production Console + Logger Refactor).
 *
 * This is the ONLY module in the project allowed to build a scope tag
 * ("[system]", "[default]", "[account_2]", "[dashboard]", ...) and attach
 * it to a printed line. Every other module (index.js Supervisor, main.js
 * Worker, AccountManager, the Dashboard) must call a logger returned from
 * here instead of writing its own "[Account: x]"-style prefix.
 *
 * Why this file exists (see docs/STAGE_5_FINAL_AUDIT.md for the full
 * write-up): before Stage 5 there were TWO places building that prefix -
 * core/account/AccountManager.js#_relayOutput() tagged every line coming
 * out of a Worker's stdout, and then handed that already-tagged line to
 * index.js's logger, which tagged it AGAIN. That double-wrap is what
 * produced "[Account: default] [Account: default] ...". Centralizing
 * tagging here (and deleting both of the old ad-hoc tag() helpers) makes
 * that class of bug structurally impossible: nothing else in the codebase
 * concatenates a scope tag onto a message string.
 *
 * Two output modes, auto-selected from process.stdout.isTTY (overridable):
 *   - "pretty" (interactive TTY): `[HH:MM:SS] [scope] ✓ message` + ANSI color
 *   - "plain"  (VPS/PM2/systemd/Docker/non-TTY): full ISO timestamp, no
 *     ANSI, no cursor control, one event per line - safe to grep/tail/pipe.
 *
 * Env vars (Stage 5, item #36 - no source edits needed to change these):
 *   ASTA_LOG_LEVEL  = debug|info|warn|error   (default: info)
 *   ASTA_LOG_FORMAT = auto|pretty|plain       (default: auto)
 *   ASTA_LOG_COLORS = auto|on|off             (default: auto)
 *
 * Stage 6.1 fix: "auto" format/colors used to mean strictly
 * `process.stdout.isTTY`, which is false for a Termux session in some
 * setups and always false under PM2/systemd/Docker even when an operator
 * is actively tailing that output and would want it themed. "auto" now
 * defers to utils/runtime.js#isInteractiveMode(), which additionally
 * treats Termux (auto-detected) and an explicit `FORCE_THEME=true` as
 * interactive - see that file for the full reasoning. An explicit
 * ASTA_LOG_FORMAT/ASTA_LOG_COLORS value still always wins outright.
 */

import { isInteractiveMode } from '../utils/runtime.js';

const LEVEL_WEIGHT = { debug: 10, info: 20, success: 20, event: 20, warn: 30, error: 40 };

const LEVEL_LABEL = { debug: 'DEBUG', info: 'INFO', success: 'SUCCESS', event: 'EVENT', warn: 'WARN', error: 'ERROR' };
const LEVEL_ICON = { debug: '·', info: 'ℹ', success: '✓', event: '•', warn: '⚠', error: '✗' };
// Brief item #3's table: SUCCESS=green, INFO=blue/cyan, WARNING=yellow,
// ERROR=red - fixed, semantic, and never theme-overridden. SYSTEM/PLUGIN-
// style lines use `event`, which IS theme-colored per scope when a theme
// color has been set (see setScopeThemeColor below), magenta otherwise.
const LEVEL_COLOR_KEY = { debug: 'gray', info: 'cyan', success: 'green', event: 'magenta', warn: 'yellow', error: 'red' };
const THEME_COLORED_LEVELS = new Set(['event']);

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bright: '\x1b[1m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  gray: '\x1b[90m',
};

// Stage 6 (Security + Account Isolation + Console Theme Restoration):
// restores the old Asta Console's multi-color, Theme-driven look on top
// of Stage 5's single-tag/no-duplication fix - see item #3/#11/#46 of the
// brief ("ألوان الـ Theme القديم", not one hardcoded palette). Each
// account can set its own scope's accent from its OWN selected theme
// (asta/themes/<n>/*.js's chalk.hex(...) color - see main.js's
// bootstrapSystem()), so [default] and [account_2] can render in two
// different colors when they've picked two different themes, exactly
// like the pre-Stage-5 per-theme console did. Semantic level colors
// (success=green, warn=yellow, error=red, info=cyan) are unaffected -
// only the scope tag itself, and the "event"/"system" accent level used
// for banner/plugin-summary-style lines, pick up the theme's hue.
const scopeThemeColor = new Map();

/** Sets the 24-bit accent color (hex, e.g. "#FF6BFF") used for a scope's tag and its "system"/"event"-level lines. Call again to update, e.g. when an account changes its theme (a restart already follows that in practice - see plugins/إعدادات/settings.js). */
export function setScopeThemeColor(scope, hex) {
  const key = scope || 'system';
  if (typeof hex === 'string' && /^#?[0-9A-Fa-f]{6}$/.test(hex)) {
    scopeThemeColor.set(key, hex.startsWith('#') ? hex : `#${hex}`);
  }
}

function hexToTruecolorAnsi(hex) {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `\x1b[38;2;${r};${g};${b}m`;
}

function resolveLevelWeight() {
  const raw = String(process.env.ASTA_LOG_LEVEL || 'info').toLowerCase();
  return LEVEL_WEIGHT[raw] ?? LEVEL_WEIGHT.info;
}

function resolveFormat() {
  const raw = String(process.env.ASTA_LOG_FORMAT || 'auto').toLowerCase();
  if (raw === 'pretty' || raw === 'plain') return raw;
  // Stage 6.1: "auto" now means isInteractiveMode() (TTY, or Termux, or
  // FORCE_THEME=true), not raw process.stdout.isTTY - see file header.
  return isInteractiveMode() ? 'pretty' : 'plain';
}

function resolveColors(format) {
  const raw = String(process.env.ASTA_LOG_COLORS || 'auto').toLowerCase();
  if (raw === 'on') return true;
  if (raw === 'off') return false;
  return format === 'pretty' && isInteractiveMode();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function timePrefix(format) {
  const now = new Date();
  if (format === 'pretty') {
    return `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
  }
  return now.toISOString();
}

function formatLine(level, scope, message) {
  const format = resolveFormat();
  const colors = resolveColors(format);
  const ts = timePrefix(format);
  const key = scope || 'system';
  const themeHex = scopeThemeColor.get(key);

  if (format === 'plain') {
    // One event per line, no ANSI, no scope duplication - safe for
    // VPS/PM2/systemd/Docker logs and for `| grep`/`| tail -f`.
    return `${ts} [${key}] ${LEVEL_LABEL[level] || level.toUpperCase()} ${message}`;
  }

  // Item #3/#46: the scope tag itself carries that account's theme color
  // when one has been set (multi-account = multiple visibly distinct
  // colors), falling back to a plain dim tag for [system] or an account
  // that hasn't loaded a theme yet.
  const tagColor = colors && themeHex ? hexToTruecolorAnsi(themeHex) : (colors ? ANSI.dim : '');
  const scopeTag = `${tagColor}[${key}]${colors ? ANSI.reset : ''}`;

  const useThemeColor = colors && themeHex && THEME_COLORED_LEVELS.has(level);
  const c = colors ? (useThemeColor ? hexToTruecolorAnsi(themeHex) : ANSI[LEVEL_COLOR_KEY[level] || 'cyan']) : '';
  const dim = colors ? ANSI.dim : '';
  const reset = colors ? ANSI.reset : '';
  const icon = LEVEL_ICON[level] || '';
  return `${dim}[${ts}]${reset} ${scopeTag} ${c}${icon} ${message}${reset}`;
}

function emit(level, scope, message) {
  const weight = LEVEL_WEIGHT[level] ?? LEVEL_WEIGHT.info;
  if (weight < resolveLevelWeight()) return; // filtered out by ASTA_LOG_LEVEL
  const line = formatLine(level, scope, message);
  const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
  stream.write(line + '\n');
}

/**
 * Builds a logger fixed to one scope ("system", an accountId, "dashboard").
 * This is the only function in the project that is allowed to attach a
 * scope tag to a line - see file header.
 */
export function createScopedLogger(scope) {
  const tag = scope || 'system';
  return {
    scope: tag,
    debug: (message) => emit('debug', tag, message),
    info: (message) => emit('info', tag, message),
    success: (message) => emit('success', tag, message),
    warn: (message) => emit('warn', tag, message),
    error: (message) => emit('error', tag, message),
    event: (message) => emit('event', tag, message),
  };
}

const scopedLoggerCache = new Map();

/** Same scope always resolves to the same logger instance (stable identity per account/system/dashboard) without every call site managing its own cache. */
export function getScopedLogger(scope) {
  const key = scope || 'system';
  if (!scopedLoggerCache.has(key)) {
    scopedLoggerCache.set(key, createScopedLogger(key));
  }
  return scopedLoggerCache.get(key);
}

export function isDebugEnabled() {
  return resolveLevelWeight() <= LEVEL_WEIGHT.debug;
}

export function isInteractiveTTY() {
  // Stage 6.1: delegates to isInteractiveMode() (TTY, Termux, or
  // FORCE_THEME=true) - every existing caller (index.js's banner,
  // main.js's old per-worker banner) picks this up automatically.
  return isInteractiveMode();
}

export default { createScopedLogger, getScopedLogger, isDebugEnabled, isInteractiveTTY, setScopeThemeColor };
