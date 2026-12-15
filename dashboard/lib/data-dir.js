
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolveDataDir() {
    const override = process.env.DASHBOARD_DATA_DIR;
    if (override && override.trim()) return path.resolve(override.trim());
    return path.join(__dirname, '..', 'data');
}

export default { resolveDataDir };
