/** Adapt authenticated CloudCLI plugin RPC responses to chat quota windows. */
export type UsageProvider = 'claude' | 'codex';
export type UsageWindow = { label: '5h' | 'Weekly'; percent: number; resetsAt: string | null };
export type UsageResult = { provider: UsageProvider; windows: UsageWindow[]; stale: boolean; error: string | null };
export type UsageRpc = (pluginName: string, method: string, path: string) => Promise<Response>;

type CacheEntry = { rpc: UsageRpc; expires: number; result: UsageResult | null; pending: Promise<UsageResult> | null };
type Limit = { kind?: string; percent?: unknown; resetsAt?: unknown; id?: string; windows?: Limit[]; windowDurationMins?: number; usedPercent?: unknown };
type Payload = { limits?: Limit[]; stale?: boolean };
const cache = new Map<UsageProvider, CacheEntry>();
const TTL: Record<UsageProvider, number> = { claude: 300_000, codex: 60_000 };
const ERROR_TTL = 30_000;

const resetTime = new Intl.DateTimeFormat('en-US', {
    weekday: 'long', hour: 'numeric', minute: '2-digit', hour12: true,
});

export function formatUsageReset(resetsAt: string | null, now: number): string | null {
    if (!resetsAt) return null;
    const reset = Date.parse(resetsAt);
    if (!Number.isFinite(reset)) return null;

    const minutes = Math.max(0, Math.ceil((reset - now) / 60_000));
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes / 60) % 24;
    const duration = days
        ? [`${days}d`, hours && `${hours}h`].filter(Boolean).join(' ')
        : [hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(' ');
    const parts = resetTime.formatToParts(reset);
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? '';
    const localTime = `${part('weekday')} ${part('hour')}:${part('minute')}${part('dayPeriod').toLowerCase()}`;
    return `${duration || 'now'}, ${localTime}`;
}

const windowData = (label: UsageWindow['label'], percent: unknown, resetsAt: unknown): UsageWindow | null => {
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) return null;
    return { label, percent: Math.min(percent, 100), resetsAt: typeof resetsAt === 'string' && Number.isFinite(Date.parse(resetsAt)) ? resetsAt : null };
};

const normalize = (provider: UsageProvider, data: Payload): UsageResult => {
    let windows: (UsageWindow | null)[];
    const limits = Array.isArray(data?.limits) ? data.limits.filter((limit): limit is Limit => !!limit && typeof limit === 'object') : [];
    if (provider === 'claude') {
        const session = limits.find((limit) => limit.kind === 'session');
        const weekly = limits.find((limit) => limit.kind === 'weekly_all');
        windows = [windowData('5h', session?.percent, session?.resetsAt), windowData('Weekly', weekly?.percent, weekly?.resetsAt)];
    } else {
        const account = limits.find((limit) => limit.id === 'codex') ?? (limits.length === 1 ? limits[0] : null);
        const entries = Array.isArray(account?.windows) ? account.windows.filter((entry): entry is Limit => !!entry && typeof entry === 'object') : [];
        const session = entries.find((entry) => entry.windowDurationMins === 300);
        const weekly = entries.find((entry) => entry.windowDurationMins === 10080);
        windows = [windowData('5h', session?.usedPercent, session?.resetsAt), windowData('Weekly', weekly?.usedPercent, weekly?.resetsAt)];
    }
    const available = windows.filter((window): window is UsageWindow => window !== null);
    if (!available.length) throw new Error('Usage limits unavailable.');
    return { provider, windows: available, stale: data?.stale === true, error: data?.stale === true ? 'Usage may be out of date.' : null };
};

/** rpc is CloudCLI's api.plugins.rpc; unsupported providers return null. */
export async function getUsage(provider: string, rpc: UsageRpc): Promise<UsageResult | null> {
    if (provider !== 'claude' && provider !== 'codex') return null;
    const previous = cache.get(provider);
    if (previous && previous.rpc === rpc && (previous.pending || Date.now() < previous.expires)) {
        return previous.pending ?? previous.result;
    }
    const entry: CacheEntry = { rpc, expires: 0, result: null, pending: null };
    entry.pending = (async () => {
        try {
            const response = await rpc(`${provider}-usage`, 'GET', provider === 'claude' ? 'live' : 'rate-limits');
            if (!response.ok) throw new Error(`Usage unavailable (HTTP ${response.status}).`);
            const result = normalize(provider, await response.json() as Payload);
            entry.result = result;
            entry.expires = Date.now() + TTL[provider];
            return result;
        } catch (error) {
            entry.expires = Date.now() + ERROR_TTL;
            entry.result = { provider, windows: [], stale: false, error: error instanceof Error && error.message.startsWith('Usage ') ? error.message : 'Usage unavailable.' };
            return entry.result;
        } finally {
            entry.pending = null;
        }
    })();
    cache.set(provider, entry);
    return entry.pending;
}
