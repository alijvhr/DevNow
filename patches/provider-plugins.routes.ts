import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import express from 'express';

import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import { withAppServer } from '../providers/list/codex/codex-app-server.client.js';

type Plugin = { id: string; name: string; description?: string; installed: boolean; enabled: boolean; scope?: string };
type Action = 'install' | 'enable' | 'disable';
const pluginId = /^[a-z0-9][a-z0-9._-]{0,127}@[a-z0-9][a-z0-9._-]{0,127}$/i;
const scopes = new Set(['user', 'project', 'local']);

async function claude(args: string[]) {
  const executable = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH) ?? 'claude';
  const { stdout } = await promisify(execFile)(executable, ['plugin', ...args, '--json'], {
    cwd: homedir(), timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

function uniquePlugins(plugins: Plugin[]) {
  return [...new Map(plugins.filter(({ id }) => typeof id === 'string' && pluginId.test(id))
    .map((plugin) => [plugin.id, plugin])).values()];
}

async function claudePlugins(): Promise<Plugin[]> {
  const { installed, available } = await claude(['list', '--available']);
  const current: Plugin[] = installed.map(({ id, enabled, scope }: { id: string; enabled: boolean; scope: string }) => ({
    id, name: id?.split('@')[0], installed: true, enabled, scope,
  }));
  return uniquePlugins([
    ...available.map(({ pluginId: id, name, description }: { pluginId: string; name: string; description?: string }) =>
      ({ id, name, description, installed: false, enabled: false })),
    ...current.filter(({ scope }) => scopes.has(scope) && scope !== 'user'),
    ...current.filter(({ scope }) => scope === 'user'),
  ]);
}

type Call = (method: string, params: unknown) => Promise<unknown>;
type CodexMarketplace = { name: string; path: string | null; plugins: (Plugin & { interface?: { displayName?: string; shortDescription?: string } })[] };

async function codexCatalog(call: Call) {
  const { marketplaces } = await call('plugin/list', { marketplaceKinds: ['local'] }) as { marketplaces: CodexMarketplace[] };
  return marketplaces;
}

function codexPlugins(marketplaces: CodexMarketplace[]): Plugin[] {
  return uniquePlugins(marketplaces.flatMap(({ plugins }) => plugins.map(({ id, name, installed, enabled, interface: info }) => ({
    id, name: info?.displayName || name, installed, enabled, description: info?.shortDescription,
  }))));
}

async function changeClaude(action: Action, id: string) {
  const entry = (await claudePlugins()).find((plugin) => plugin.id === id);
  if (!entry || (action === 'install' ? entry.installed : !entry.installed || entry.scope !== 'user')) return false;
  if (action === 'install' || entry.enabled !== (action === 'enable')) {
    const result = await claude([action, id, '--scope', 'user']);
    if (result?.success === false) throw new Error('Claude Code refused the plugin change.');
  }
  return true;
}

async function changeCodex(action: Action, id: string) {
  return withAppServer(async ({ call }) => {
    const marketplaces = await codexCatalog(call);
    const marketplace = marketplaces.find(({ plugins }) => plugins.some((plugin) => plugin.id === id));
    const plugin = marketplace?.plugins.find((entry) => entry.id === id);
    if (!plugin || !marketplace || (action === 'install' ? plugin.installed : !plugin.installed)) return false;
    if (action === 'install') {
      await call('plugin/install', { pluginName: plugin.name, marketplacePath: marketplace.path,
        remoteMarketplaceName: marketplace.path ? undefined : marketplace.name });
    } else if (plugin.enabled !== (action === 'enable')) {
      await call('config/batchWrite', { edits: [{
        keyPath: `plugins.${JSON.stringify(id)}.enabled`,
        value: action === 'enable',
        mergeStrategy: 'upsert',
      }] });
    }
    return true;
  });
}

// Provider plugins share the CLI user's configuration, even across browser sessions.
export function createProviderPluginsRouter(): express.Router {
  const router = express.Router();
  const pending = new Set<string>();
  router.get('/:provider', async (request, response) => {
    const { provider } = request.params;
    if (provider !== 'claude' && provider !== 'codex') {
      response.status(404).json({ error: 'Unknown plugin provider.' });
      return;
    }
    try {
      const plugins = provider === 'claude' ? await claudePlugins()
        : await withAppServer(async ({ call }) => codexPlugins(await codexCatalog(call)));
      response.json({ plugins });
    } catch {
      response.status(502).json({ error: 'Could not load plugins. Check the provider CLI and its configured marketplaces.' });
    }
  });
  router.post('/:provider', async (request, response) => {
    const { provider } = request.params;
    const { action, id } = request.body ?? {};
    if ((provider !== 'claude' && provider !== 'codex') ||
      (action !== 'install' && action !== 'enable' && action !== 'disable') ||
      typeof id !== 'string' || !pluginId.test(id)) {
      response.status(400).json({ error: 'Choose a supported provider, plugin, and action.' });
      return;
    }
    if (pending.has(provider)) {
      response.status(409).json({ error: 'A plugin change is already in progress.' });
      return;
    }
    pending.add(provider);
    try {
      const changed = await (provider === 'claude' ? changeClaude(action, id) : changeCodex(action, id));
      if (changed) response.json({ success: true });
      else response.status(409).json({ error: 'The plugin no longer supports this action. Refresh the list.' });
    } catch {
      response.status(502).json({ error: 'The provider could not apply the plugin change. Check its marketplace and configuration.' });
    } finally {
      pending.delete(provider);
    }
  });
  return router;
}
