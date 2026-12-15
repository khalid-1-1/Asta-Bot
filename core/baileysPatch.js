/**
 * core/baileysPatch.js
 * -----------------------------------------------------------------------
 * WhatsApp has been rejecting the "WEB" platform that @whiskeysockets/baileys
 * 7.0.0-rc.x announces when a NEW device is being linked: the server closes
 * the socket with status 405 ("Connection Failure") before a pairing code can
 * even be requested. The known fix (same one the Baileys community uses via
 * patch-package) is to announce the MACOS platform instead.
 *
 * This applies that change to node_modules at start-up (idempotent, so it also
 * survives `npm install`), but ONLY for the linking flow: the patched
 * expression reads  process.env.ASTA_PAIRING === '1'  - main.js sets that flag
 * only while it is pairing an unlinked account. Every already-linked account
 * keeps logging in exactly as before (Platform.WEB).
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const MARK = 'ASTA_PAIRING';
const RE = /((?:[A-Za-z_$][\w$]*\.)*)Platform\.WEB(?![A-Za-z0-9_])/g;

function findBaileysDir() {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
        path.join(here, '..', 'node_modules', '@whiskeysockets', 'baileys'),
        path.join(process.cwd(), 'node_modules', '@whiskeysockets', 'baileys'),
    ];
    try {
        const req = createRequire(import.meta.url);
        candidates.unshift(path.dirname(req.resolve('@whiskeysockets/baileys/package.json')));
    } catch { /* package.json not exported - fall through to the paths above */ }
    return candidates.find((d) => fs.existsSync(path.join(d, 'package.json'))) || null;
}

export function applyBaileysPatch(log = console.log) {
    try {
        const dir = findBaileysDir();
        if (!dir) return { ok: false, reason: 'baileys not found' };
        const utils = path.join(dir, 'lib', 'Utils');
        const files = fs.existsSync(utils) ? fs.readdirSync(utils).filter((f) => f.endsWith('.js')) : [];
        let patched = 0, already = 0;
        for (const f of files) {
            const p = path.join(utils, f);
            const src = fs.readFileSync(p, 'utf8');
            if (src.includes(MARK)) { already++; continue; }
            if (!/Platform\.WEB(?![A-Za-z0-9_])/.test(src)) continue;
            const out = src.replace(RE, (_m, pre) => `(process.env.${MARK} === '1' ? ${pre}Platform.MACOS : ${pre}Platform.WEB)`);
            if (out !== src) {
                fs.writeFileSync(p + '.asta-orig', src);
                fs.writeFileSync(p, out);
                patched++;
            }
        }
        if (patched) log(`[WA] Baileys platform patch applied to ${patched} file(s).`);
        return { ok: patched > 0 || already > 0, patched, already };
    } catch (e) {
        log(`[WA] Baileys platform patch skipped: ${e?.message || e}`);
        return { ok: false, reason: String(e?.message || e) };
    }
}
