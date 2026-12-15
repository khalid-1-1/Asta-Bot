import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { ToWorker, sendToWorker } from './ipc.js';

const CODE_DIRS = ['core', 'handlers', 'utils', 'plugins', 'dashboard'];
const SUPERVISOR_PATHS = ['index.js', 'core', 'dashboard'];

function listJs(target) {
    let stat;
    try { stat = fs.statSync(target); } catch { return []; }
    if (stat.isFile()) return /\.(js|mjs)$/.test(target) ? [target] : [];
    return fs.readdirSync(target).filter((n) => n !== 'node_modules' && !n.startsWith('.')).flatMap((n) => listJs(path.join(target, n)));
}

const checkFile = (file) => new Promise((resolve) => {
    execFile(process.execPath, ['--check', file], (err) => resolve(err ? file : null));
});

export async function findSyntaxErrors(root) {
    const files = ['index.js', 'main.js', ...CODE_DIRS].flatMap((p) => listJs(path.join(root, p))).filter((f) => !f.includes(`${path.sep}public${path.sep}`));
    const bad = [];
    for (let i = 0; i < files.length; i += 8) {
        bad.push(...(await Promise.all(files.slice(i, i + 8).map(checkFile))).filter(Boolean));
    }
    return bad.map((f) => path.relative(root, f));
}

export function supervisorFilesChanged(root, since) {
    return SUPERVISOR_PATHS.flatMap((p) => listJs(path.join(root, p))).some((f) => fs.statSync(f).mtimeMs > since);
}

async function waitFor(manager, id, needConnected, timeoutMs, pollMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        const status = manager.getAccount(id)?.worker?.status;
        if (status === 'connected' || (!needConnected && status === 'connecting')) return true;
        if (!status || ['failed', 'offline', 'logged_out'].includes(status)) return false;
        await new Promise((r) => setTimeout(r, pollMs));
    }
    return false;
}

export async function updateAllAccounts(manager, { requesterId, timeoutMs = 90000, pollMs = 500, check = findSyntaxErrors } = {}) {
    const broken = await check(manager.projectRoot);
    if (broken.length) return { aborted: broken, updated: [], failed: [], stopped: [] };
    const all = manager.listAccounts();
    const running = manager.listRunning().map((a) => a.accountId).sort((a, b) => (a === requesterId) - (b === requesterId));
    const stopped = all.map((a) => a.accountId).filter((id) => !running.includes(id));
    const updated = [];
    const failed = [];
    for (const id of running) {
        const needConnected = manager.getAccount(id)?.worker?.status === 'connected';
        try {
            await manager.restartAccount(id);
            (await waitFor(manager, id, needConnected, timeoutMs, pollMs) ? updated : failed).push(id);
        } catch (err) {
            manager.logger.error(id, `Update restart failed: ${err.message}`);
            failed.push(id);
        }
    }
    return { aborted: null, updated, failed, stopped };
}

export function formatUpdateReport(result, needsSupervisorRestart) {
    if (result.aborted) return `❌ اتلغى التحديث، فيه أخطاء كتابة في الملفات:\n${result.aborted.slice(0, 10).join('\n')}\n\nمفيش أي حساب اتقفل.`;
    const lines = ['✅ *نتيجة التحديث*', `🔄 تم تحديثها: ${result.updated.length}`, `❌ فشلت: ${result.failed.length}`, `⏸ متوقفة: ${result.stopped.length}`];
    if (result.failed.length) lines.push(`الحسابات الفاشلة: ${result.failed.join('، ')}`);
    if (needsSupervisorRestart) lines.push('⚠️ فيه ملفات خاصة بالمشرف أو الداشبورد اتغيرت، محتاجة إعادة تشغيل السيرفر.');
    return lines.join('\n');
}

export function createUpdateCoordinator(manager, options = {}) {
    let busy = false;
    let pending = null;
    const startedAt = Date.now() - process.uptime() * 1000;
    const deliver = (id) => {
        const child = manager.accounts.get(id)?.worker?.child;
        if (!pending || pending.requesterId !== id || !child) return false;
        sendToWorker(child, ToWorker.UPDATE_REPORT, { requestId: pending.requestId, chatId: pending.chatId, text: pending.text });
        pending = null;
        return true;
    };
    return {
        async request(requesterId, { requestId, chatId } = {}) {
            if (typeof requestId !== 'string' || typeof chatId !== 'string') return;
            if (busy) {
                const child = manager.accounts.get(requesterId)?.worker?.child;
                sendToWorker(child, ToWorker.UPDATE_REPORT, { requestId, chatId, text: '⏳ فيه تحديث شغال بالفعل.' });
                return;
            }
            busy = true;
            try {
                const result = await updateAllAccounts(manager, { ...options, requesterId });
                pending = { requesterId, requestId, chatId, text: formatUpdateReport(result, supervisorFilesChanged(manager.projectRoot, startedAt)) };
            } catch (err) {
                manager.logger.error(requesterId, `Update failed: ${err.message}`);
                pending = { requesterId, requestId, chatId, text: '❌ التحديث فشل، راجع سجل السيرفر.' };
            } finally {
                busy = false;
            }
            if (manager.getAccount(requesterId)?.worker?.status === 'connected') deliver(requesterId);
        },
        onConnected: deliver,
    };
}
