

import path from 'path';
import os from 'os';
import crypto from 'crypto';
import fs from 'fs';
import { isAndroidSharedStoragePath, isWindows } from '../../utils/environment.js';

const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';

export function isNamedPipePath(p) {
    return typeof p === 'string' && p.startsWith(WINDOWS_PIPE_PREFIX);
}

export function resolveDefaultSocketPath(projectRoot) {
    if (isWindows()) {

        const hash = crypto.createHash('sha1').update(String(projectRoot || '')).digest('hex').slice(0, 16);
        return `${WINDOWS_PIPE_PREFIX}asta-supervisor-${hash}`;
    }
    const primary = path.join(projectRoot, 'database', 'supervisor.sock');
    if (isAndroidSharedStoragePath(primary)) {
        return path.join(os.homedir(), '.asta', 'supervisor.sock');
    }
    return primary;
}

export function resolveConfiguredSocketPath({ projectRoot, explicit, env = process.env } = {}) {
    if (explicit) return explicit;
    const fromEnv = typeof env?.SUPERVISOR_SOCKET_PATH === 'string' ? env.SUPERVISOR_SOCKET_PATH.trim() : '';
    if (fromEnv) return fromEnv;
    return resolveDefaultSocketPath(projectRoot);
}

const MAX_UNIX_SOCKET_PATH = 100;

const shortHash = (value) => crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 12);

export function socketCandidates({ projectRoot, configured }) {
    const list = [configured, resolveDefaultSocketPath(projectRoot)];
    if (!isWindows()) {
        const id = shortHash(projectRoot);
        list.push(path.join(os.homedir(), '.asta', `supervisor-${id}.sock`));
        list.push(path.join(os.tmpdir(), `asta-supervisor-${id}.sock`));
    }
    const out = [];
    for (const candidate of list) {
        if (!candidate || out.includes(candidate)) continue;
        if (!isNamedPipePath(candidate) && Buffer.byteLength(candidate) > MAX_UNIX_SOCKET_PATH) continue;
        out.push(candidate);
    }
    return out;
}

export function endpointFilePath(projectRoot) {
    return path.join(projectRoot, 'database', 'supervisor.endpoint.json');
}

export function writeEndpointFile(projectRoot, socketPath, pid = process.pid) {
    try {
        const file = endpointFilePath(projectRoot);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ socketPath, pid, startedAt: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, file);
        return true;
    } catch (e) {
        return false;
    }
}

export function readEndpointFile(projectRoot) {
    try {
        const data = JSON.parse(fs.readFileSync(endpointFilePath(projectRoot), 'utf8'));
        return data && typeof data.socketPath === 'string' && data.socketPath ? data : null;
    } catch (e) {
        return null;
    }
}

export function removeEndpointFile(projectRoot, pid = process.pid) {
    try {
        const current = readEndpointFile(projectRoot);
        if (current && current.pid !== pid) return false;
        fs.unlinkSync(endpointFilePath(projectRoot));
        return true;
    } catch (e) {
        return false;
    }
}

export function clientSocketCandidates({ projectRoot, explicit, env = process.env } = {}) {
    if (explicit) return [explicit];
    const out = [];
    const recorded = readEndpointFile(projectRoot);
    if (recorded) out.push(recorded.socketPath);
    out.push(resolveConfiguredSocketPath({ projectRoot, env }));
    out.push(resolveDefaultSocketPath(projectRoot));
    return [...new Set(out.filter(Boolean))];
}

export default {
    resolveDefaultSocketPath,
    resolveConfiguredSocketPath,
    socketCandidates,
    clientSocketCandidates,
    endpointFilePath,
    writeEndpointFile,
    readEndpointFile,
    removeEndpointFile,
    isNamedPipePath,
};
