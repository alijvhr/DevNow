// Add the local plugin and its proxy credential to one CloudCLI home.
import { randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const cloudcli = path.join(homedir(), '.claude-code-ui');
const plugins = path.join(cloudcli, 'plugins');
const configPath = path.join(cloudcli, 'plugins.json');
const config = await readFile(configPath, 'utf8').then(JSON.parse, (error) => {
    if (error.code === 'ENOENT') return {};
    throw error;
});
const existing = config['ponytail-controls'] ?? {};
const key = existing.secrets?.['control-key'] ?? randomBytes(32).toString('hex');
config['ponytail-controls'] = { ...existing, secrets: { ...existing.secrets, 'control-key': key } };

await mkdir(plugins, { recursive: true, mode: 0o700 });
const staging = path.join(plugins, '.tmp-ponytail-' + randomUUID());
const destination = path.join(plugins, 'cloudcli-plugin-ponytail-controls');
const temporaryConfig = configPath + '.' + randomUUID() + '.tmp';
try {
    await cp(new URL('./ponytail/', import.meta.url), staging, { recursive: true });
    await writeFile(temporaryConfig, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await mkdir(destination, { recursive: true, mode: 0o700 });
    for (const entry of ['server.mjs', 'ui.mjs', 'manifest.json']) {
        await rename(path.join(staging, entry), path.join(destination, entry));
    }
    await rename(temporaryConfig, configPath);
} finally {
    await rm(staging, { recursive: true, force: true });
    await rm(temporaryConfig, { force: true });
}
