import { useEffect, useState } from 'react';

import { authenticatedFetch } from '@/shared/api';
import { Button } from '@/shared/ui';

type Plugin = {
  id: string;
  name: string;
  description?: string;
  installed: boolean;
  enabled: boolean;
  scope?: string;
};

export default function ProviderPlugins({ provider }: { provider: 'claude' | 'codex' }) {
  const [plugins, setPlugins] = useState<Plugin[] | null>(null);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [revision, setRevision] = useState(0);
  const endpoint = `/api/system/provider-plugins/${provider}`;

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void (async () => {
      try {
        const response = await authenticatedFetch(endpoint, { signal: controller.signal });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        if (!controller.signal.aborted) setPlugins(result.plugins);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Could not load plugins.');
      }
    })();
    return () => controller.abort();
  }, [endpoint, revision]);

  async function change(plugin: Plugin) {
    const action = plugin.installed ? plugin.enabled ? 'disable' : 'enable' : 'install';
    setBusy(plugin.id);
    setError('');
    setStatus('');
    try {
      const response = await authenticatedFetch(endpoint, {
        method: 'POST', body: JSON.stringify({ action, id: plugin.id }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setStatus(`Updated ${plugin.name}. Start a new session to load the change.`);
      setRevision((previous) => previous + 1);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not change the plugin.');
    } finally {
      setBusy(null);
    }
  }

  const filtered = plugins?.filter((plugin) =>
    `${plugin.name} ${plugin.id}`.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <section aria-label="Provider plugins" className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <input type="search" aria-label="Search plugins" placeholder="Search plugins"
          className="min-w-0 flex-1 rounded-md border border-input bg-background px-3 py-2 text-sm"
          value={search} onChange={(event) => setSearch(event.target.value)} />
        <Button type="button" size="sm" variant="outline" disabled={busy !== null}
          onClick={() => setRevision((previous) => previous + 1)}>Refresh</Button>
      </div>
      <p className="text-xs text-muted-foreground">Changes apply to this provider’s user profile and are loaded by new sessions.</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {status && <p role="status" className="text-sm">{status}</p>}
      {!plugins && !error && <p role="status" className="text-sm text-muted-foreground">Loading plugins…</p>}
      {filtered?.length === 0 && <p className="text-sm text-muted-foreground">No matching plugins.</p>}
      {[true, false].map((installed) => {
        const entries = filtered?.filter((plugin) => plugin.installed === installed) ?? [];
        if (!entries.length) return null;
        return (
          <div key={String(installed)} className="space-y-2">
            <h3 className="text-sm font-semibold">{installed ? 'Installed' : 'Available to install'}</h3>
            <ul className="divide-y divide-border rounded-md border border-border">
              {entries.map((plugin) => {
                const label = installed ? plugin.enabled ? 'Disable' : 'Enable' : 'Install';
                const managed = installed && plugin.scope && plugin.scope !== 'user';
                return (
                  <li key={plugin.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm font-medium">{plugin.name}</p>
                      <p className="break-words text-xs text-muted-foreground">
                        {plugin.id}{installed && ` · ${plugin.enabled ? 'Enabled' : 'Disabled'}`}
                        {managed && ` · ${plugin.scope} scope`}
                      </p>
                      {plugin.description && <p className="mt-1 text-xs text-muted-foreground">{plugin.description}</p>}
                    </div>
                    {!managed && <Button type="button" size="sm" variant="outline" disabled={busy !== null}
                      aria-label={`${label} ${plugin.name}`} onClick={() => void change(plugin)}>
                      {busy === plugin.id ? 'Applying…' : label}
                    </Button>}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </section>
  );
}
