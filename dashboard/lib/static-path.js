import fs from 'fs';
import path from 'path';

const PUBLIC_EXT = new Set(['.html', '.css', '.js', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico', '.webmanifest', '.woff', '.woff2', '.mp3', '.ogg']);
const PUBLIC_FILES = new Set(['README.md']);

export function resolvePublicPath(publicDir, urlPath) {
    let rel;
    try { rel = decodeURIComponent(String(urlPath).replace(/^\/+/, '')) || 'index.html'; } catch { return null; }
    if (rel.includes('\0') || rel.includes('\\')) return null;
    if (rel.split('/').some((part) => part.startsWith('.'))) return null;
    const resolved = path.resolve(publicDir, rel);
    if (!resolved.startsWith(publicDir + path.sep)) return null;
    if (!PUBLIC_FILES.has(rel) && !PUBLIC_EXT.has(path.extname(resolved).toLowerCase())) return null;
    try {
        if (!fs.realpathSync(resolved).startsWith(fs.realpathSync(publicDir) + path.sep)) return null;
    } catch (err) {
        if (err.code !== 'ENOENT') return null;
    }
    return resolved;
}
