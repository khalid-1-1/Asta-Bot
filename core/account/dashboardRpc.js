/**
 * core/account/dashboardRpc.js
 * -----------------------------------------------------------------------
 * Stage 7-8.1 - Worker-side half of DASH_QUERY / DASH_REPLY.
 *
 * Extracted out of main.js so the exact same code is exercised by the test
 * fixture (scripts/__fixtures__/fake-worker.mjs) and by the real Worker.
 * Only functions that are (a) on the shared allow-list and (b) own
 * properties of the account's dashboard context can ever be called - never
 * a lookup by arbitrary name.
 */
import { ToWorker, ToSupervisor } from './ipc.js';
import { isAllowedWorkerMethod } from './dashboardMethods.js';

/**
 * @param {object} opts
 * @param {() => object} opts.buildContext Returns the account's dashboard context.
 * @param {(type: string, payload: object) => void} opts.reply Sends to the Supervisor.
 * @returns {(msg: any) => boolean} true if `msg` was a DASH_QUERY (handled)
 */
export function createDashboardQueryHandler({ buildContext, reply }) {
    return function handleDashboardQuery(msg) {
        if (!msg || typeof msg !== 'object' || msg.type !== ToWorker.DASH_QUERY) return false;
        const { requestId, method, args } = msg;
        (async () => {
            try {
                if (!isAllowedWorkerMethod(method)) {
                    throw new Error(`Unknown dashboard method: ${JSON.stringify(String(method).slice(0, 60))}`);
                }
                const ctx = buildContext();
                const fn = ctx && Object.prototype.hasOwnProperty.call(ctx, method) ? ctx[method] : null;
                if (typeof fn !== 'function') {
                    throw new Error(`Dashboard method not available: ${method}`);
                }
                const result = await fn(...(Array.isArray(args) ? args : []));
                reply(ToSupervisor.DASH_REPLY, { requestId, ok: true, result: result === undefined ? null : result });
            } catch (e) {
                reply(ToSupervisor.DASH_REPLY, { requestId, ok: false, error: e?.message || String(e) });
            }
        })();
        return true;
    };
}

export default { createDashboardQueryHandler };
