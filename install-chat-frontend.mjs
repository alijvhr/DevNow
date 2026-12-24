// Publish a tested frontend atomically and keep old hashed chunks available to open tabs.
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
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
    // Only the previous build's own chunks: copying its whole folder would carry every
    // earlier release along too.
    for (const asset of await reachableAssets(previous)) {
        await cp(path.join(previous, 'assets', asset), path.join(staging, 'assets', asset), { force: false });
    }
    await symlink(path.relative(path.dirname(served), staging), link, 'dir');
    await rename(link, served);
} catch (error) {
    await rm(link, { force: true });
    await rm(staging, { force: true, recursive: true });
    throw error;
}
// Keep the live release and the one before it, for rollback.
for (const entry of await readdir(releases)) {
    const release = path.join(releases, entry);
    if (release !== staging && release !== previous) await rm(release, { recursive: true, force: true });
}
console.log(staging);

/** Asset file names reachable from a release's index.html through its chunk imports. */
async function reachableAssets(release) {
    const found = new Set();
    const pending = [path.join(release, 'index.html')];
    while (pending.length) {
        const text = await readFile(pending.pop(), 'utf8').catch(() => '');
        for (const [, name] of text.matchAll(/(?:assets\/|\.\/)([\w.-]+\.(?:js|css|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|webp|wasm))\b/g)) {
            if (found.has(name)) continue;
            found.add(name);
            if (/\.(?:js|css)$/.test(name)) pending.push(path.join(release, 'assets', name));
        }
    }
    return [...found].filter((name) => existsSync(path.join(release, 'assets', name)));
}
