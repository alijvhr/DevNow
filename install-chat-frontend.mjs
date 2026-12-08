// Publish a tested frontend atomically and keep old hashed chunks available to open tabs.
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = path.dirname(fileURLToPath(import.meta.url));
assert.ok(process.argv[2], 'Pass the validated build directory.');
const built = path.resolve(process.argv[2]);
const served = path.join(project, 'runtime', 'dist');
const { version } = JSON.parse(await readFile(path.join(project, 'runtime', 'package.json'), 'utf8'));
const builtVersion = (await readFile(path.join(built, '.devnow-version'), 'utf8')).trim();
assert.equal(builtVersion, version, 'Build the DevNow server and frontend from the same release.');
const previous = await realpath(served);
const releases = path.join(project, 'frontend-releases');
await mkdir(releases, { recursive: true });
const staging = await mkdtemp(path.join(releases, 'chat-'));
const link = path.join(project, 'runtime', '.' + path.basename(staging));
try {
    const page = await readFile(path.join(built, 'index.html'), 'utf8');
    for (const [, asset] of page.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g)) {
        await readFile(path.join(built, asset));
    }
    assert.match(page, /<script type="module"[^>]+src="\/assets\//);
    await cp(built, staging, { recursive: true });
    await cp(path.join(previous, 'assets'), path.join(staging, 'assets'), { recursive: true, force: false });
    await symlink(path.relative(path.dirname(served), staging), link, 'dir');
    await rename(link, served);
} catch (error) {
    await rm(link, { force: true });
    await rm(staging, { force: true, recursive: true });
    throw error;
}
console.log(staging);
