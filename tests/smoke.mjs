import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '/root/node_modules/playwright/index.mjs';

const home = await mkdtemp('/var/tmp/cloudcli-native-smoke-');
const portProbe = createServer().listen(0, '127.0.0.1');
await new Promise((resolve, reject) => portProbe.once('listening', resolve).once('error', reject));
const { port } = portProbe.address();
await new Promise((resolve) => portProbe.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const upstream = '/usr/lib/node_modules/@cloudcli-ai/cloudcli';
const patchedRoot = fileURLToPath(new URL('../runtime/', import.meta.url));
const roots = [
  ['upstream', upstream],
  ['patched', patchedRoot],
];
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });

async function shellProbe(cwd, token, command, expected) {
  const socket = new WebSocket(origin.replace(/^http/, 'ws') + '/shell?token=' + encodeURIComponent(token));
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for shell output')), 6000);
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({
          type: 'init', projectPath: cwd, isPlainShell: true, initialCommand: command,
        }));
      });
      socket.addEventListener('message', ({ data }) => {
        const message = JSON.parse(data);
        if (message.type === 'error') {
          clearTimeout(timer);
          reject(new Error(message.message));
        }
        if (message.type === 'output' && expected.some((value) => message.data.includes(value))) {
          clearTimeout(timer);
          resolve(message.data);
        }
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('Shell websocket failed'));
      });
    });
  } finally {
    socket.close();
  }
}

try {
  for (const [label, root] of roots) {
    const cwd = path.join(home, label);
    await mkdir(cwd);
    await writeFile(path.join(cwd, 'auth.db'), '', { mode: 0o600 });
    if (label === 'patched') {
      execFileSync(process.execPath, [fileURLToPath(new URL('../install-plugins.mjs', import.meta.url)), '--ponytail-only'], {
        env: { ...process.env, HOME: cwd },
      });
      const preferences = path.join(cwd, '.config', 'ponytail');
      await mkdir(preferences, { recursive: true });
      await writeFile(path.join(preferences, 'config.json'), '{"quietStartup":true}');
    }
    const child = spawn(process.execPath, [path.join(root, 'dist-server/server/modules/cli/cli.js'), 'start'], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        SERVER_PORT: String(port),
        CODEX_HOME: path.join(cwd, '.codex'),
        IS_SANDBOX: '1',
        DATABASE_PATH: path.join(cwd, 'auth.db'),
      },
      stdio: 'ignore',
    });
    let page;
    try {
      const startedAt = performance.now();
      let health;
      for (let attempt = 0; attempt < 300 && !health?.ok; attempt += 1) {
        if (child.exitCode !== null) throw new Error(`${label} server exited before health check`);
        health = await fetch(origin + '/health').catch(() => null);
        if (!health?.ok) await delay(50);
      }
      assert.ok(health?.ok, `${label} health endpoint did not become ready`);
      const startupMs = Math.round(performance.now() - startedAt);
      page = await browser.newPage();
      await page.goto(origin);
      await page.getByRole('textbox').first().waitFor();
      const account = await page.request.post(origin + '/api/auth/register', {
        data: { username: 'integration-user', password: randomUUID() },
      });
      assert.ok(account.ok(), `${label} registration returned ${account.status()}`);
      const { token } = await account.json();
      assert.ok(token, 'Registration returned no authentication token');
      const start = performance.now();
      const models = await page.request.get(origin + '/api/providers/codex/models', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      assert.ok(models.ok(), `${label} model request returned ${models.status()}`);
      const catalogMs = Math.round(performance.now() - start);
      const payload = await models.json();
      const options = (payload.data ?? payload).OPTIONS ?? payload.data?.models?.OPTIONS;
      assert.ok(Array.isArray(options), `${label} returned no catalog options`);
      assert.equal(options.some(({ value }) => value === 'gpt-6.2-sol'), label === 'patched');
      assert.equal((await fetch(origin + '/api/providers/codex/models')).status, 401);
      const firstShell = 'printf "%s\\n" FIRST_SHELL; sleep 5';
      const secondShell = 'printf "%s\\n" SECOND_SHELL; sleep 5';
      const reconnect = 'Reconnected to existing session';
      assert.match(await shellProbe(cwd, token, firstShell, ['FIRST_SHELL']), /FIRST_SHELL/);
      assert.match(await shellProbe(cwd, token, firstShell, [reconnect]), /Reconnected/);
      const secondOutput = await shellProbe(cwd, token, secondShell, [reconnect, 'SECOND_SHELL']);
      assert.match(secondOutput, label === 'patched' ? /SECOND_SHELL/ : /Reconnected/);
      if (label === 'patched') {
        const nodeEnv = await shellProbe(cwd, token, 'printf "NODE_ENV=[%s]\\n" "$NODE_ENV"; sleep 1', ['NODE_ENV=[']);
        assert.match(nodeEnv, /NODE_ENV=\[\]/, 'Terminals inherited the server NODE_ENV');
        const ponytail = origin + '/api/plugins/ponytail-controls/rpc';
        assert.equal((await fetch(ponytail + '/settings')).status, 401);
        const auth = { Authorization: `Bearer ${token}` };
        const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
        assert.equal(metadata.name, 'devnow');
        assert.equal((await health.json()).version, metadata.version);
        const update = await fetch(origin + '/api/system/update', { method: 'POST', headers: auth });
        assert.equal(update.status, 403);
        assert.match((await update.json()).error, /github\.com\/alijvhr\/DevNow\/releases/);
        const providerPlugins = origin + '/api/system/provider-plugins';
        assert.equal((await fetch(providerPlugins + '/claude')).status, 401);
        assert.equal((await fetch(providerPlugins + '/unknown', { headers: auth })).status, 404);
        assert.equal((await fetch(providerPlugins + '/codex', {
          method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'install', id: '../sample@fixture' }),
        })).status, 400);
        assert.equal((await fetch(ponytail + '/mode?value=invalid', { method: 'POST', headers: auth })).status, 400);
        const pluginList = await fetch(origin + '/api/plugins', { headers: auth }).then((response) => response.json());
        assert.ok(pluginList.plugins.some(({ name, enabled }) => name === 'ponytail-controls' && enabled));
        await page.evaluate(async (credential) => {
          const base = '/api/plugins/ponytail-controls/';
          const headers = { Authorization: `Bearer ${credential}` };
          const asset = await fetch(base + 'assets/ui.mjs', { headers });
          if (!asset.ok) throw new Error('Unable to load the registered Ponytail module');
          const moduleUrl = URL.createObjectURL(new Blob([await asset.text()], { type: 'text/javascript' }));
          const plugin = await import(moduleUrl);
          URL.revokeObjectURL(moduleUrl);
          const target = document.createElement('main');
          document.body.replaceChildren(target);
          await plugin.mount(target, {
            async rpc(method, route) {
              const response = await fetch(base + 'rpc' + route, { method, headers });
              if (!response.ok) throw new Error('Ponytail RPC failed');
              return response.json();
            },
          });
        }, token);
        const mode = page.getByLabel('Default mode for new sessions');
        await mode.selectOption('lite');
        await page.getByRole('button', { name: 'Save default mode' }).click();
        await page.getByText('Default mode saved.').waitFor();
        await page.getByRole('checkbox', { name: /Show the Ponytail band/ }).uncheck();
        await page.getByText('Band visibility saved.').waitFor();
        const settings = await fetch(ponytail + '/settings', { headers: auth }).then((response) => response.json());
        assert.deepEqual(settings, { mode: 'lite', showBand: false });
        const config = await readFile(path.join(cwd, '.config', 'ponytail', 'config.json'), 'utf8');
        assert.deepEqual(JSON.parse(config), { quietStartup: true, defaultMode: 'lite' });
      }
      console.log(`${label}: startup ${startupMs} ms, first authenticated catalog request ${catalogMs} ms`);
    } finally {
      await page?.close();
      if (child.exitCode === null && child.signalCode === null) {
        const closed = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        await closed;
      }
    }
  }
} finally {
  await browser.close();
  await rm(home, { recursive: true, force: true });
}
