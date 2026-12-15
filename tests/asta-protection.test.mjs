import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolvePublicPath } from '../dashboard/lib/static-path.js';

test('only public assets are reachable', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-'));
    const pub = path.join(root, 'public');
    fs.mkdirSync(pub);
    fs.writeFileSync(path.join(root, 'secret.js'), 'x');
    fs.writeFileSync(path.join(pub, 'app.js'), 'x');
    fs.symlinkSync(path.join(root, 'secret.js'), path.join(pub, 'link.js'));
    assert.equal(resolvePublicPath(pub, 'app.js'), path.join(pub, 'app.js'));
    for (const bad of ['.env', '%2eenv', '..%2fsecret.js', '%2e%2e/secret.js', 'link.js', 'data.json', 'notes.md', '%E0%A4%A', 'a%00.js', '..%5csecret.js']) {
        assert.equal(resolvePublicPath(pub, bad), null, bad);
    }
    fs.rmSync(root, { recursive: true, force: true });
});
