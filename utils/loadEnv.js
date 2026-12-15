// utils/loadEnv.js
// -----------------------------------------------------------------------
// Release Candidate fix: this project has no `dotenv` dependency, and
// nothing was ever actually reading `.env` into process.env when you run
// `node index.js` / `node main.js` directly (only PM2 `env_file` or
// systemd's `EnvironmentFile=` would do that, and this project uses
// neither by default - see ecosystem.config.cjs / deploy/asta-bot.service).
// That's why DEV_NUMBERS/DEV_LIDS (and anything else in .env) were being
// silently ignored outside of PM2/systemd.
//
// Zero dependencies, synchronous, side-effect only: fills process.env
// from a .env file in the project root for any key that ISN'T already
// set - so a real environment variable (shell export, PM2, or systemd's
// EnvironmentFile=) always wins over the file. Safe to import more than
// once and safe if .env doesn't exist yet (fresh checkout before
// `cp .env.example .env`).
//
// Must be the FIRST import in any entry file (index.js, main.js) so it
// runs before other modules that read process.env at import time
// (e.g. handlers/developer.js).

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, '..', '.env');

function parseLine(line) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return null;
    const eq = trimmed.indexOf('=');
    if (eq === -1) return null;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
    ) {
        value = value.slice(1, -1);
    }
    return key ? [key, value] : null;
}

try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
        const pair = parseLine(line);
        if (!pair) continue;
        const [key, value] = pair;
        if (process.env[key] === undefined) process.env[key] = value;
    }
} catch {
    // No .env file present - nothing to load (PM2/systemd env, or a
    // not-yet-configured checkout). Not an error.
}
