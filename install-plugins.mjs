// Install DevNow's plugin and the pinned third-party plugins (plugins.json) into one CloudCLI home.
// Third-party code is fetched at install time, never committed here. --ponytail-only works offline.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = path.dirname(fileURLToPath(import.meta.url));
const cloudcli = path.join(homedir(), '.claude-code-ui');
const plugins = path.join(cloudcli, 'plugins');
const configPath = path.join(cloudcli, 'plugins.json');
// Written into each installed folder; a matching marker means there is nothing to do.
const marker = '.devnow-pin';

const optional = (file) => readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
});

const run = (command, args, cwd) => execFileSync(command, args, {
    cwd, timeout: 300_000, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
});

// Builds beside the destination and swaps with renames, so a failure keeps the old copy.
// The `.tmp-` prefix hides both work folders from CloudCLI's plugin scan.
async function install(dir, pin, fill) {
    const destination = path.join(plugins, dir);
    if (await optional(path.join(destination, marker)) === pin) return 'unchanged';
    const work = path.join(plugins, `.tmp-${dir}-${randomUUID()}`);
    const staged = path.join(work, 'new');
    const old = path.join(work, 'old');
    try {
        await mkdir(staged, { recursive: true, mode: 0o700 });
        await fill(staged, work);
        await writeFile(path.join(staged, marker), pin);
        const replaced = await rename(destination, old).then(() => true, (error) => {
            if (error.code === 'ENOENT') return false;
            throw error;
        });
        try {
            await rename(staged, destination);
        } catch (error) {
            if (replaced) await rename(old, destination);
            throw error;
        }
    } finally {
        await rm(work, { recursive: true, force: true });
    }
    return 'installed';
}

async function installPonytail() {
    const config = JSON.parse(await optional(configPath) ?? '{}');
    const existing = config['ponytail-controls'] ?? {};
    if (!existing.secrets?.['control-key']) {
        config['ponytail-controls'] = { ...existing, secrets: { ...existing.secrets, 'control-key': randomBytes(32).toString('hex') } };
        const temporary = `${configPath}.${randomUUID()}.tmp`;
        try {
            await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
            await rename(temporary, configPath);
        } finally {
            await rm(temporary, { force: true });
        }
    }
    const files = ['server.mjs', 'ui.mjs', 'manifest.json'];
    const hash = createHash('sha256');
    for (const file of files) hash.update(await readFile(path.join(source, 'ponytail', file)));
    return install('cloudcli-plugin-ponytail-controls', hash.digest('hex'), async (staged) => {
        for (const file of files) await cp(path.join(source, 'ponytail', file), path.join(staged, file));
    });
}

function installPinned(plugin) {
    return install(plugin.dir, JSON.stringify(plugin), async (staged, work) => {
        const checkout = path.join(work, 'source');
        run('git', ['init', '--quiet', checkout]);
        run('git', ['fetch', '--quiet', '--depth', '1', '--', plugin.url, plugin.commit], checkout);
        run('git', ['checkout', '--quiet', 'FETCH_HEAD'], checkout);
        if (plugin.build) {
            run('npm', ['ci', '--ignore-scripts', '--include=dev', '--no-audit', '--no-fund'], checkout);
            run('npm', ['run', 'build', '--ignore-scripts'], checkout);
        }
        for (const file of plugin.files) {
            await cp(path.join(checkout, file), path.join(staged, file), {
                recursive: true, filter: (from) => !/\.(map|d\.ts)$|\.test\./.test(from),
            });
        }
        // shortcut: copies only the named packages; list transitive dependencies too if a plugin gains any.
        for (const name of plugin.modules ?? []) {
            await cp(path.join(checkout, 'node_modules', name), path.join(staged, 'node_modules', name), { recursive: true });
        }
    });
}

await mkdir(plugins, { recursive: true, mode: 0o700 });
const jobs = [['ponytail-controls', installPonytail]];
if (!process.argv.includes('--ponytail-only')) {
    for (const plugin of JSON.parse(await readFile(path.join(source, 'plugins.json'), 'utf8'))) {
        jobs.push([plugin.name, () => installPinned(plugin)]);
    }
}
const failed = [];
for (const [name, job] of jobs) {
    try {
        console.log(`${name}: ${await job()}`);
    } catch (error) {
        failed.push(name);
        console.error(`${name}: failed, previous copy kept\n${String(error.stderr || error.message).trim()}`);
    }
}
if (failed.length) {
    console.error(`Failed plugins: ${failed.join(', ')}`);
    process.exitCode = 1;
}
