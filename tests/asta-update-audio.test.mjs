import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateCoordinator, updateAllAccounts, findSyntaxErrors } from '../core/account/updateAll.js';
import { fetchAudio } from '../core/audioFetch.js';

function fakeManager(statuses, failing = [], sent = []) {
    const accounts = new Map(Object.entries(statuses).map(([id, status]) => [id, { worker: { status, child: { send: (m) => sent.push({ id, ...m }) } } }]));
    const restarted = [];
    return {
        accounts, restarted, sent,
        projectRoot: process.cwd(),
        logger: { error() {} },
        getAccount: (id) => ({ accountId: id, ...accounts.get(id) }),
        listAccounts: () => [...accounts.keys()].map((accountId) => ({ accountId, ...accounts.get(accountId) })),
        listRunning() { return this.listAccounts().filter((a) => !['offline', 'failed'].includes(a.worker.status)); },
        async restartAccount(id) {
            restarted.push(id);
            if (failing.includes(id)) throw new Error('boom');
        },
    };
}

const clean = async () => [];

test('restarts running accounts, requester last, one failure does not stop others', async () => {
    const manager = fakeManager({ me: 'connected', bad: 'connected', ok: 'connected', off: 'offline' }, ['bad']);
    const result = await updateAllAccounts(manager, { requesterId: 'me', check: clean, pollMs: 1 });
    assert.deepEqual(manager.restarted, ['bad', 'ok', 'me']);
    assert.deepEqual(result.updated, ['ok', 'me']);
    assert.deepEqual(result.failed, ['bad']);
    assert.deepEqual(result.stopped, ['off']);
});

test('syntax errors abort before any restart', async () => {
    const manager = fakeManager({ me: 'connected' });
    await updateAllAccounts(manager, { requesterId: 'me', check: async () => ['x.js'] });
    assert.deepEqual(manager.restarted, []);
});

test('second request is refused and report is delivered once', async () => {
    const manager = fakeManager({ me: 'connected' });
    const updates = createUpdateCoordinator(manager, { check: clean, pollMs: 1 });
    await Promise.all([updates.request('me', { requestId: '1', chatId: 'c' }), updates.request('me', { requestId: '2', chatId: 'c' })]);
    assert.equal(manager.sent.length, 2);
    updates.onConnected('me');
    assert.equal(manager.sent.length, 2);
});

test('project has no syntax errors', async () => {
    assert.deepEqual(await findSyntaxErrors(process.cwd()), []);
});

test('audio download validates the response', async () => {
    const fetcher = (type, size) => async () => new Response(new Uint8Array(size), { headers: { 'content-type': type } });
    assert.equal((await fetchAudio('https://x/a.mp3', { fetcher: fetcher('audio/mpeg', 2048) })).length, 2048);
    await assert.rejects(fetchAudio('https://x/a.mp3', { fetcher: fetcher('text/html', 2048) }));
    await assert.rejects(fetchAudio('https://x/a.mp3', { fetcher: fetcher('audio/mpeg', 10) }));
    await assert.rejects(fetchAudio('https://x/a.mp3', { fetcher: fetcher('audio/mpeg', 4096), maxBytes: 2000 }));
    await assert.rejects(fetchAudio('http://x/a.mp3'));
});
