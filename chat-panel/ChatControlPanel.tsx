import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ListTree, Scissors } from 'lucide-react';

import type { BackgroundTaskSummary, ChatMessage } from '@/shared/types';
import { api } from '@/shared/api';
import { Button, Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/shared/ui';
import { useOptionalPlugins } from '@/modules/plugins';
import { getTasks } from '@/modules/chat/composer/tasks';
import type { TaskItem, TaskResult } from '@/modules/chat/composer/tasks';
import { getUsage } from '@/modules/chat/composer/usage';
import type { UsageResult } from '@/modules/chat/composer/usage';

type Props = {
    provider: string;
    projectPath: string;
    sessionId: string | null;
    messages: readonly ChatMessage[];
    liveTasks?: readonly BackgroundTaskSummary[];
    historyIncomplete: boolean;
    loadFullTranscript: () => Promise<ChatMessage[]>;
    commandsDisabled: boolean;
    active: boolean;
    onCommand: (command: string) => void;
};

const MODES = ['off', 'lite', 'full', 'ultra'] as const;
type PonytailMode = typeof MODES[number];
const USAGE_REFRESH_MS = 60_000;
const TASK_REFRESH_MS = 4_000;

function dateTime(value: string | number | Date | null, options?: Intl.DateTimeFormatOptions) {
    if (value === null) return null;
    const date = new Date(value instanceof Date ? value.getTime() : value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, options) : null;
}

function UsageBars({ provider, active }: { provider: 'claude' | 'codex'; active: boolean }) {
    // Claude shares the installed plugin's live OAuth endpoint, which is called on request.
    const [started, setStarted] = useState(provider === 'codex');
    // These are account-wide subscription windows from the selected provider.
    const [usage, setUsage] = useState<UsageResult | null>(null);

    useEffect(() => {
        if (!started || !active) return;
        let current = true;
        async function refresh() {
            const next = await getUsage(provider, api.plugins.rpc);
            if (current) setUsage(next);
        }
        void refresh();
        const timer = window.setInterval(() => void refresh(), USAGE_REFRESH_MS);
        return () => {
            current = false;
            window.clearInterval(timer);
        };
    }, [provider, started, active]);

    const label = provider === 'claude' ? 'Claude' : 'Codex';
    return (
        <section aria-label={`${label} subscription usage`} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="font-medium">{label} usage</span>
            {!started && (
                <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => setStarted(true)}>
                    Show usage
                </Button>
            )}
            {started && !usage && <span role="status" className="text-muted-foreground">Loading…</span>}
            {usage?.windows.map((limit) => {
                const used = `${Math.round(limit.percent)}%`;
                const reset = dateTime(limit.resetsAt, {
                    weekday: 'long', year: 'numeric', month: 'numeric', day: 'numeric',
                    hour: 'numeric', minute: '2-digit', second: '2-digit',
                });
                return (
                    <div key={limit.label} className="grid min-w-24 flex-1 gap-0.5" title={reset ? `Resets ${reset}` : undefined}>
                        <div className="flex justify-between gap-2">
                            <span>{limit.label}</span><span className="tabular-nums">{used}</span>
                        </div>
                        <div role="progressbar" aria-label={`${label} ${limit.label} usage`} aria-valuemin={0} aria-valuemax={100}
                            aria-valuenow={limit.percent} aria-valuetext={reset ? `${used} used. Resets ${reset}.` : `${used} used`}
                            className="h-1.5 overflow-hidden rounded-full bg-muted">
                            <div className={`h-full rounded-full ${limit.percent >= 90 ? 'bg-destructive' : 'bg-primary'}`} style={{ width: `${limit.percent}%` }} />
                        </div>
                        {reset && <time dateTime={limit.resetsAt ?? undefined} className="text-muted-foreground">Resets {reset}</time>}
                    </div>
                );
            })}
            {usage?.error && <span role="status" className="text-muted-foreground">{usage.stale ? 'Cached usage' : usage.error}</span>}
        </section>
    );
}

function TaskDetails({ task }: { task: TaskItem }) {
    const started = dateTime(task.startedAt);
    const finished = dateTime(task.endedAt);
    const activity = task.activity?.filter((entry) => entry.kind !== 'thinking') ?? [];
    return (
        <details className="group min-w-0 rounded-lg border border-border">
            <summary className="flex cursor-pointer list-none items-start gap-2 p-2.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                <ChevronDown aria-hidden="true" className="mt-0.5 size-4 shrink-0 -rotate-90 group-open:rotate-0 rtl:rotate-90" />
                <span className="min-w-0 flex-1 break-words font-medium">{task.label}</span>
                <span className="max-w-28 shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs capitalize text-muted-foreground">{task.status.replace(/[_-]/g, ' ')}</span>
            </summary>
            <div className="space-y-2 border-t border-border px-3 py-2.5 text-xs">
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
                    <dt className="text-muted-foreground">Kind</dt><dd>{task.kind === 'agent' ? 'Subagent' : task.kind === 'shell' ? 'Background shell' : 'Background task'}</dd>
                    {started && <><dt className="text-muted-foreground">Started</dt><dd>{started}</dd></>}
                    {finished && <><dt className="text-muted-foreground">Ended</dt><dd>{finished}</dd></>}
                    {task.details.map(({ label, value }, index) => (
                        <div key={`${label}-${index}`} className="contents">
                            <dt className="text-muted-foreground">{label}</dt><dd className="whitespace-pre-wrap break-words">{value}</dd>
                        </div>
                    ))}
                </dl>
                {activity.length > 0 && (
                    <ol aria-label="Recorded subagent activity" className="max-h-48 space-y-1.5 overflow-y-auto border-t border-border pt-2">
                        {activity.map((entry, index) => (
                            <li key={`${entry.timestamp}-${index}`} className="whitespace-pre-wrap break-words">
                                <span className="font-medium capitalize">{entry.toolName || entry.kind}</span>
                                {entry.content && ` · ${entry.content}`}
                            </li>
                        ))}
                    </ol>
                )}
            </div>
        </details>
    );
}

function AgentTasks({ provider, sessionId, messages, liveTasks, historyIncomplete, loadFullTranscript }: Pick<Props, 'provider' | 'sessionId' | 'messages' | 'liveTasks' | 'historyIncomplete' | 'loadFullTranscript'>) {
    // Poll the optional monitor only while its popup is visible.
    const [open, setOpen] = useState(false);
    // The current session's merged transcript, live task, and monitor data.
    const [result, setResult] = useState<TaskResult | null>(null);
    // Only fetch older transcript pages on request, which keeps opening the popup fast.
    const [history, setHistory] = useState<'idle' | 'loading' | 'loaded' | 'failed'>('idle');
    const olderMessages = useRef<ChatMessage[]>([]);
    const snapshot = useRef({ messages, liveTasks });
    const titleId = useId();

    useEffect(() => {
        snapshot.current = { messages, liveTasks };
    }, [messages, liveTasks]);

    useEffect(() => {
        if (!open || !sessionId) return;
        let current = true;
        let timer: number | undefined;
        let nativeSessionId: string | undefined;
        async function refresh() {
            if (provider === 'claude' && !nativeSessionId && sessionId) {
                try {
                    const response = await api.providerSessionId(sessionId);
                    if (response.ok) {
                        const json = await response.json();
                        nativeSessionId = json.data?.sessionId ?? undefined;
                    }
                } catch {
                    // The transcript and live task data are still available.
                }
            }
            if (!current || !sessionId) return;
            const next = await getTasks({
                provider, sessionId, nativeSessionId, liveTasks: snapshot.current.liveTasks,
                messages: [...snapshot.current.messages, ...olderMessages.current],
            }, api.plugins.rpc);
            if (!current) return;
            setResult(next);
            timer = window.setTimeout(() => void refresh(), TASK_REFRESH_MS);
        }
        void refresh();
        return () => {
            current = false;
            window.clearTimeout(timer);
        };
    }, [open, provider, sessionId, history]);

    async function loadOlderTasks() {
        setHistory('loading');
        try {
            olderMessages.current = await loadFullTranscript();
            setHistory('loaded');
        } catch {
            setHistory('failed');
        }
    }

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border px-2 text-xs font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
                <ListTree aria-hidden="true" className="size-3.5" /> Agent tasks{liveTasks?.length ? ` (${liveTasks.length})` : ''}
            </DialogTrigger>
            <DialogContent aria-labelledby={titleId} className="max-h-[75dvh] w-[calc(100%-2rem)] overflow-auto p-4">
                <div className="flex items-center justify-between gap-3">
                    <DialogTitle id={titleId}>Subagents and background tasks</DialogTitle>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>Close</Button>
                </div>
                <div className="mt-3 space-y-2">
                    {!sessionId && <p className="text-sm text-muted-foreground">Start a chat to see its tasks.</p>}
                    {sessionId && !result && <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
                    {result && !result.tasks.length && <p className="text-sm text-muted-foreground">No tasks reported for this chat.</p>}
                    {result?.tasks.map((task) => <TaskDetails key={task.id} task={task} />)}
                    {result?.warnings.map((message) => <p key={message} className="text-xs text-muted-foreground">{message}</p>)}
                    {sessionId && historyIncomplete && history !== 'loaded' && (
                        <Button type="button" variant="outline" size="sm" disabled={history === 'loading'} onClick={() => void loadOlderTasks()}>
                            {history === 'loading' ? 'Loading older tasks…' : history === 'failed' ? 'Retry loading older tasks' : 'Load older tasks'}
                        </Button>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}

function PonytailControls({ provider, projectPath, active, sessionId, commandsDisabled, onCommand }: Props) {
    const [mode, setMode] = useState<PonytailMode | null>();
    const modeCommand = provider === 'claude' ? '/ponytail:ponytail' : '$ponytail:ponytail';
    const actionCommand = provider === 'claude' ? '/ponytail:ponytail-' : '$ponytail-';
    const controlsClass = 'h-6 px-2 text-xs capitalize';

    useEffect(() => {
        if (!active) return;
        let current = true;
        let pending = false;
        const query = new URLSearchParams({ provider, project: projectPath, new: String(!sessionId) });
        async function refresh() {
            if (pending) return;
            pending = true;
            try {
                const response = await api.plugins.rpc('ponytail-controls', 'GET', `live?${query}`);
                if (!response.ok) throw new Error('Ponytail status unavailable');
                const data = await response.json();
                if (current) setMode(MODES.includes(data?.mode) ? data.mode : null);
            } catch {
                if (current) setMode(null);
            } finally {
                pending = false;
            }
        }
        void refresh();
        const timer = window.setInterval(() => void refresh(), TASK_REFRESH_MS);
        return () => {
            current = false;
            window.clearInterval(timer);
        };
    }, [active, provider, projectPath, sessionId, commandsDisabled]);

    return (
        <details open className="group min-w-0">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 py-0.5 text-xs font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                <Scissors aria-hidden="true" className="size-3.5" /> Ponytail
                <span className="text-muted-foreground" role="status">
                    {mode ? `${sessionId ? 'Active' : 'Default'}: ${mode}` : mode === null ? 'Status unavailable' : 'Loading…'}
                </span>
                <ChevronDown aria-hidden="true" className="size-3.5 group-open:rotate-180" />
            </summary>
            <div className="mt-0.5 flex flex-wrap items-center gap-1" role="group" aria-label="Ponytail actions">
                {MODES.map((choice) => (
                    <Button key={choice} type="button" size="sm" variant={choice === mode ? 'default' : 'ghost'}
                        aria-pressed={choice === mode} className={controlsClass} disabled={commandsDisabled}
                        onClick={() => onCommand(`${modeCommand} ${choice}`)}>{choice}</Button>
                ))}
                <span aria-hidden="true" className="mx-1 h-3.5 border-s border-border" />
                <Button type="button" size="sm" variant="outline" className={controlsClass} disabled={commandsDisabled}
                    onClick={() => onCommand(`${actionCommand}review`)}>Review</Button>
                <Button type="button" size="sm" variant="outline" className={controlsClass} disabled={commandsDisabled}
                    onClick={() => onCommand(`${actionCommand}audit`)}>Audit</Button>
                {commandsDisabled && <span className="ms-1 text-xs text-muted-foreground">Available when chat is idle</span>}
            </div>
        </details>
    );
}

/** Used by the chat composer to show provider quota, Ponytail actions, and current-session tasks. */
export default function ChatControlPanel(props: Props) {
    const { provider, active, sessionId, projectPath } = props;
    const plugins = useOptionalPlugins();
    const hasSubscription = provider === 'claude' || provider === 'codex';
    const showPonytail = hasSubscription && plugins.some((plugin) => plugin.name === 'ponytail-controls' && plugin.enabled);

    return (
        <div className="grid min-w-0 gap-1.5 border-b border-border/50 bg-muted/20 px-3 py-2 sm:px-4">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
                {hasSubscription && <UsageBars key={provider} provider={provider} active={active} />}
                <AgentTasks key={`${provider}:${sessionId ?? ''}`} {...props} />
            </div>
            {showPonytail && <PonytailControls key={`${provider}:${projectPath}:${sessionId ?? ''}`} {...props} />}
        </div>
    );
}
