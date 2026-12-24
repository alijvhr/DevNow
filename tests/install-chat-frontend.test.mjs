import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../install-chat-frontend.mjs', import.meta.url));

async function release(dir, files) {
    for (const [name, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
        await writeFile(path.join(dir, name), text);
    }
}

test('activation keeps only the previous build\'s assets and the two newest releases', async (t) => {
    const project = await mkdtemp(path.join(os.tmpdir(), 'devnow-frontend-install-'));
    t.after(() => rm(project, { recursive: true, force: true }));
    await cp(installer, path.join(project, 'install-chat-frontend.mjs'));
    await release(project, { 'runtime/package.json': '{"version":"9.9.9"}' });
    const releases = path.join(project, 'frontend-releases');
    await release(path.join(releases, 'chat-older'), { 'index.html': '', 'assets/ancient-1.js': '' });
    await release(path.join(releases, 'chat-live'), {
        'index.html': '<script type="module" src="/assets/index-a.js"></script><link href="/assets/index-a.css">',
        'assets/index-a.js': 'import("./lazy-a.js"); const d = ["assets/route-a.js"];',
        'assets/lazy-a.js': '',
        'assets/route-a.js': '',
        'assets/index-a.css': '@font-face{src:url(/assets/font-a.woff2)}',
        'assets/font-a.woff2': '',
        'assets/carried-from-older.js': '',
    });
    await symlink(path.join(releases, 'chat-live'), path.join(project, 'runtime', 'dist'));
    const built = path.join(project, 'build');
    await release(built, {
        '.devnow-version': '9.9.9\n',
        'index.html': '<script type="module" src="/assets/index-b.js"></script>',
        'assets/index-b.js': '',
    });

    const staging = execFileSync(process.execPath, [path.join(project, 'install-chat-frontend.mjs'), built], { encoding: 'utf8' }).trim();
    assert.equal(await realpath(path.join(project, 'runtime', 'dist')), staging);
    assert.deepEqual((await readdir(path.join(staging, 'assets'))).sort(),
        ['font-a.woff2', 'index-a.css', 'index-a.js', 'index-b.js', 'lazy-a.js', 'route-a.js']);
    assert.deepEqual((await readdir(releases)).sort(), ['chat-live', path.basename(staging)].sort());
});
