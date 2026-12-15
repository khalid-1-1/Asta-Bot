/**
 * utils/environment.js
 * -----------------------------------------------------------------------
 * Stage 6.1 (Console Restoration + Theme Runtime + Termux Compatibility).
 *
 * Read-only detection of what kind of host this process is running on.
 * Nothing here changes behavior by itself - see utils/runtime.js for the
 * actual interactive-mode decision and core/account/ControlServer.js for
 * the one place environment detection currently changes a default (the
 * control-socket path, since Android shared storage can't hold a Unix
 * socket file at all - see isAndroidSharedStoragePath() below).
 */

import fs from 'fs';
import os from 'os';

/** Termux always sets this itself - the single most reliable signal available (checked before the PREFIX fallback, which some non-Termux setups could coincidentally set). */
export function isTermux() {
    return Boolean(
        process.env.TERMUX_VERSION ||
        (process.env.PREFIX && process.env.PREFIX.includes('com.termux'))
    );
}

/** Termux running on Android is the only Android case this project ever runs under; Node itself reports os.platform() as "android" only on some Android Node builds, so both signals are checked. */
export function isAndroid() {
    return isTermux() || os.platform() === 'android';
}

export function isLinux() {
    return os.platform() === 'linux';
}

/** True on any Windows build (10/11, Server) that Node itself reports as "win32" (Node's platform string for Windows regardless of 32/64-bit). */
export function isWindows() {
    return os.platform() === 'win32';
}

/** `/.dockerenv` is created by the Docker runtime itself; the cgroup check catches container runtimes (containerd, some Docker configurations) that don't create it. Best-effort - a false negative here only means the environment shows as "linux" instead of "docker", which changes nothing functionally. */
export function isDocker() {
    try {
        if (fs.existsSync('/.dockerenv')) return true;
        if (fs.existsSync('/proc/1/cgroup')) {
            const content = fs.readFileSync('/proc/1/cgroup', 'utf8');
            if (/docker|containerd|kubepods/.test(content)) return true;
        }
    } catch (e) { /* not on Linux, or unreadable - fine, just not Docker as far as we can tell */ }
    return false;
}

/** PM2 sets several of its own env vars in every process it manages; any one of them is enough. */
export function isPM2() {
    return Boolean(process.env.PM2_HOME || process.env.pm_id !== undefined || process.env.PM2_USAGE);
}

/** A Linux host that isn't Termux/Android, Docker, or otherwise identified - the common "VPS" case for this project (a plain systemd/SSH box), by elimination rather than a positive signal (there is no universal "this is a VPS" env var). */
export function isLikelyVPS() {
    return isLinux() && !isTermux() && !isDocker();
}

/** True for a path under Android's shared/emulated storage (`/storage/emulated/<user>/...`, or the legacy `/sdcard/...` symlink target) - filesystems that don't support Unix domain sockets, FIFOs, or POSIX permission bits. Used by ControlServer to steer the control-socket default away from a project checked out there - see that file's own comment. */
export function isAndroidSharedStoragePath(p) {
    if (typeof p !== 'string') return false;
    return /\/storage\/emulated\/\d+\//.test(p) || /^\/storage\/self\//.test(p) || /^\/sdcard\//.test(p);
}

/** One-word summary, most-specific match first - for logs/diagnostics only; nothing in the project branches on this string itself (see the specific isX() checks above for that). */
export function detectEnvironment() {
    if (isTermux()) return 'termux';
    if (isDocker()) return 'docker';
    if (isPM2()) return 'pm2';
    if (isWindows()) return 'windows';
    if (isLinux()) return 'linux';
    return os.platform();
}

export default {
    isTermux,
    isAndroid,
    isLinux,
    isWindows,
    isDocker,
    isPM2,
    isLikelyVPS,
    isAndroidSharedStoragePath,
    detectEnvironment,
};
