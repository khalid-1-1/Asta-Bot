

import net from 'net';
import { clientSocketCandidates, resolveConfiguredSocketPath } from '../../core/account/socketPath.js';

const DEFAULT_TIMEOUT_MS = 5000;

const CONNECT_PHASE_CODES = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM', 'ENOTSOCK', 'ENAMETOOLONG', 'ENOTDIR', 'EINVAL']);

export class SupervisorUnavailableError extends Error {

    constructor(message, info = {}) {
        super(message);
        this.name = 'SupervisorUnavailableError';
        this.reason = info.reason || null;
        this.attempts = Array.isArray(info.attempts) ? info.attempts : [];
    }
}

export function explainUnavailable(err) {
    const attempts = (err?.attempts || []).map((a) => `${a.code} @ ${a.path}`).join(' | ');
    return `${err?.reason || 'UNKNOWN'}${attempts ? ` (${attempts})` : ''}`;
}

export function createSupervisorClient({ projectRoot, socketPath, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {

    const resolvedSocketPath = resolveConfiguredSocketPath({ projectRoot, explicit: socketPath });

    function attempt(target, op, params, effectiveTimeout) {
        return new Promise((resolve, reject) => {
            const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const socket = net.connect(target);
            let buffer = '';
            let settled = false;
            let connected = false;

            const finish = (fn, arg) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { socket.destroy(); } catch (e) {}
                fn(arg);
            };
            const timer = setTimeout(() => {
                finish(reject, { phase: connected ? 'after' : 'connect', code: 'TIMEOUT', error: new Error('timeout') });
            }, effectiveTimeout);

            socket.on('connect', () => {
                connected = true;
                socket.write(JSON.stringify({ id, op, params }) + '\n');
            });
            socket.on('data', (chunk) => {
                buffer += chunk.toString();
                const newlineIndex = buffer.indexOf('\n');
                if (newlineIndex === -1) return;
                try {
                    const response = JSON.parse(buffer.slice(0, newlineIndex));
                    if (response.ok) finish(resolve, response.result);
                    else {
                        const err = new Error(response.error || 'Unknown control-channel error');
                        if (response.code) err.code = response.code;
                        finish(reject, { phase: 'app', error: err });
                    }
                } catch (e) {
                    finish(reject, { phase: 'app', error: new Error('Malformed response from the Supervisor control channel') });
                }
            });
            socket.on('error', (err) => {
                finish(reject, { phase: connected ? 'after' : 'connect', code: err.code || 'ERR', error: err });
            });
            socket.on('close', () => {

                finish(reject, { phase: connected ? 'after' : 'connect', code: connected ? 'ECONNRESET' : 'ECLOSED', error: new Error('connection closed') });
            });
        });
    }

    async function request(op, params = {}, timeoutOverrideMs = null) {
        const effectiveTimeout = timeoutOverrideMs || timeoutMs;

        const candidates = clientSocketCandidates({ projectRoot, explicit: socketPath });
        const attempts = [];
        for (const target of candidates) {
            try {
                return await attempt(target, op, params, effectiveTimeout);
            } catch (failure) {
                if (failure.phase === 'app') throw failure.error;
                attempts.push({ path: target, code: failure.code });

                if (failure.phase === 'after') {
                    throw new SupervisorUnavailableError(
                        failure.code === 'TIMEOUT'
                            ? 'Timed out waiting for the Supervisor control channel to respond.'
                            : `The Supervisor control channel dropped the connection (${failure.code}).`,
                        { reason: failure.code === 'TIMEOUT' ? 'TIMEOUT' : failure.code, attempts },
                    );
                }
                if (failure.code !== 'TIMEOUT' && !CONNECT_PHASE_CODES.has(failure.code) && failure.code !== 'ECLOSED') {
                    throw failure.error;
                }
            }
        }

        const codes = attempts.map((a) => a.code);
        const reason = codes.includes('EACCES') || codes.includes('EPERM') ? (codes.includes('EACCES') ? 'EACCES' : 'EPERM')
            : codes.includes('ECONNREFUSED') ? 'ECONNREFUSED'
            : codes.includes('TIMEOUT') ? 'TIMEOUT'
            : codes.includes('ENAMETOOLONG') ? 'ENAMETOOLONG'
            : 'ENOENT';
        throw new SupervisorUnavailableError('The Supervisor control channel is not available - is index.js running?', { reason, attempts });
    }

    async function ping() {
        try {
            await request('list', {}, Math.min(timeoutMs, 3000));
            return { ok: true };
        } catch (e) {
            return { ok: false, reason: e?.reason || e?.code || 'ERROR', attempts: e?.attempts || [], message: String(e?.message || e).slice(0, 160) };
        }
    }

    return {
        socketPath: resolvedSocketPath,
        ping,
        listAccounts: () => request('list'),
        getAccount: (accountId) => request('get', { accountId }),
        createAccount: (accountId, options = {}) => request('create', { accountId, ownerUserId: options?.ownerUserId }),

        ensureOwnerAccount: (ownerUserId) => request('ensureOwnerAccount', { ownerUserId }),
        getSettings: (accountId) => request('getSettings', { accountId }),
        updateSettings: (accountId, patch, role) => request('updateSettings', { accountId, patch, role }),
        disconnectAccount: (accountId) => request('disconnect', { accountId }),
        clearSession: (accountId) => request('clearSession', { accountId }),
        getCommandOverrides: () => request('getCommandOverrides', {}),
        getCommandCatalog: () => request('getCommandCatalog', {}),
        startAccount: (accountId) => request('start', { accountId }),
        stopAccount: (accountId) => request('stop', { accountId }),
        restartAccount: (accountId) => request('restart', { accountId }),
        deleteAccount: (accountId) => request('delete', { accountId }),
        pairAccount: (accountId, phoneNumber, code, authz) => request('pair', { accountId, phoneNumber, code, authz }),

        queryWorker: (accountId, method, args = [], opts = {}) => request('query', { accountId, method, args, timeoutMs: opts.timeoutMs }, (opts.timeoutMs || 8000) + 2000),
    };
}
