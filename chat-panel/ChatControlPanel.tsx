import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ListTree, Scissors } from 'lucide-react';

import type { BackgroundTaskSummary, ChatMessage } from '@/shared/types';
import { api } from '@/shared/api';
import { Button, Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/shared/ui';
import { useOptionalPlugins } from '@/modules/plugins';
import { SubagentPanel } from '@/modules/chat/tools/SubagentPanel';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import { getTasks, isActiveTask, taskDuration } from '@/modules/chat/composer/tasks';
import type { TaskItem, TaskResult } from '@/modules/chat/composer/tasks';
import { formatUsageReset, getUsage } from '@/modules/chat/composer/usage';
import type { UsageResult } from '@/modules/chat/composer/usage';

type Props = {
    provider: string;
    sessionId: string | null;
    messages: readonly ChatMessage[];
    liveTasks?: readonly BackgroundTaskSummary[];
    activeTurnStartedAt: number | null;
    historyIncomplete: boolean;
    loadFullTranscript: () => Promise<ChatMessage[]>;
    active: boolean;
};

type PonytailProps = {
    provider: string;
    projectPath: string;
    sessionId: string | null;
    commandsDisabled: boolean;
    active: boolean;
    onCommand: (command: string) => void;
};

const MODES = ['off', 'lite', 'full', 'ultra'] as const;
type PonytailMode = typeof MODES[number];
const USAGE_REFRESH_MS = 60_000;
const TASK_REFRESH_MS = 4_000;

function dateTime(value: string | number | Date | null) {
    if (value === null) return null;
    const date = new Date(value instanceof Date ? value.getTime() : value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : null;
}

function UsageBars({ provider, active }: { provider: 'claude' | 'codex'; active: boolean }) {
    // These are account-wide subscription windows from the selected provider.
    const [usage, setUsage] = useState<UsageResult | null>(null);
    const [now, setNow] = useState(Date.now);

    useEffect(() => {
        if (!active) return;
        let current = true;
        async function refresh() {
            setNow(Date.now());
            const next = await getUsage(provider, api.plugins.rpc);
            if (current) setUsage(next);
        }
        void refresh();
        const timer = window.setInterval(() => void refresh(), USAGE_REFRESH_MS);
        return () => {
            current = false;
            window.clearInterval(timer);
        };
    }, [provider, active]);

    const label = provider === 'claude' ? 'Claude' : 'Codex';
    return (
        <section aria-label={`${label} subscription usage`} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="font-medium">{label} usage</span>
            {!usage && <span role="status" className="text-muted-foreground">Loading…</span>}
            {usage?.windows.map((limit) => {
                const used = `${Math.round(limit.percent)}%`;
                const reset = formatUsageReset(limit.resetsAt, now);
                return (
                    <div key={limit.label} className="grid min-w-24 flex-1 gap-0.5" title={reset ?? undefined}>
                        <div className="flex justify-between gap-2">
                            <span>{limit.label}</span><span className="tabular-nums">{used}</span>
                        </div>
                        <div role="progressbar" aria-label={`${label} ${limit.label} usage`} aria-valuemin={0} aria-valuemax={100}
                            aria-valuenow={limit.percent} aria-valuetext={reset ? `${used} used. Resets in ${reset}.` : `${used} used`}
                            className="h-1.5 overflow-hidden rounded-full bg-muted">
                            <div className={`h-full rounded-full ${limit.percent >= 90 ? 'bg-destructive' : 'bg-primary'}`} style={{ width: `${limit.percent}%` }} />
                        </div>
                        {reset && <time dateTime={limit.resetsAt ?? undefined} className="text-muted-foreground">{reset}</time>}
                    </div>
                );
            })}
            {usage?.error && <span role="status" className="text-muted-foreground">{usage.stale ? 'Cached usage' : usage.error}</span>}
        </section>
    );
}

function TaskSummary({ task, now }: { task: TaskItem; now: number }) {
    const duration = taskDuration(task, now);
    return (
        <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-medium" title={task.label}>{task.label}</span>
            <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                <span className="capitalize">{task.status.replace(/[_-]/g, ' ')}</span>
                {task.kind === 'agent' && <span>{task.model ?? 'Model unavailable'}</span>}
                {duration && <span className="tabular-nums">{duration}</span>}
            </span>
        </span>
    );
}

function TaskDetails({ task, now }: { task: TaskItem; now: number }) {
    const started = dateTime(task.startedAt);
    const finished = dateTime(task.endedAt);
    return (
        <details className="group min-w-0 rounded-lg border border-border">
            <summary className="flex cursor-pointer list-none items-start gap-2 p-2.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                <ChevronDown aria-hidden="true" className="mt-0.5 size-4 shrink-0 -rotate-90 group-open:rotate-0 rtl:rotate-90" />
                <TaskSummary task={task} now={now} />
            </summary>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t border-border px-3 py-2.5 text-xs">
                {started && <><dt className="text-muted-foreground">Started</dt><dd>{started}</dd></>}
                {finished && <><dt className="text-muted-foreground">Ended</dt><dd>{finished}</dd></>}
                {task.details.map(({ label, value }, index) => (
                    <div key={`${label}-${index}`} className="contents">
                        <dt className="text-muted-foreground">{label}</dt><dd className="whitespace-pre-wrap break-words">{value}</dd>
                    </div>
                ))}
            </dl>
        </details>
    );
}

function TaskSections({ tasks, now, onSelectAgent, showDetails = false }: {
    tasks: readonly TaskItem[];
    now: number;
    onSelectAgent: (item: TaskItem) => void;
    showDetails?: boolean;
}) {
    const agents = tasks.filter((task) => task.kind === 'agent');
    const background = tasks.filter((task) => task.kind !== 'agent');
    return (
        <>
            {agents.length > 0 && (
                <section aria-label="Subagents" className="space-y-2">
                    <h3 className="text-sm font-medium">Subagents</h3>
                    {agents.map((item) => (
                        <button type="button" key={item.id} onClick={() => onSelectAgent(item)}
                            className="flex w-full rounded-lg border border-border p-2 text-start hover:bg-muted">
                            <TaskSummary task={item} now={now} />
                        </button>
                    ))}
                </section>
            )}
            {background.length > 0 && (
                <section aria-label="Background tasks" className="space-y-2">
                    <h3 className="text-sm font-medium">Background tasks</h3>
                    {background.map((task) => showDetails ? (
                        <TaskDetails key={task.id} task={task} now={now} />
                    ) : (
                        <div key={task.id} className="min-w-0 rounded-lg border border-border p-2">
                            <TaskSummary task={task} now={now} />
                        </div>
                    ))}
                </section>
            )}
        </>
    );
}

function AgentTasks({ provider, sessionId, messages, liveTasks, activeTurnStartedAt, historyIncomplete, loadFullTranscript, active }: Props) {
    const [open, setOpen] = useState(false);
    const [showHistory, setShowHistory] = useState(false);
    const [selectedAgent, setSelectedAgent] = useState<TaskItem | null>(null);
    const [now, setNow] = useState(Date.now);
    const [createDiff] = useState(createCachedDiffCalculator);
    const [result, setResult] = useState<TaskResult | null>(null);
    const [history, setHistory] = useState<'idle' | 'loading' | 'loaded' | 'failed'>('idle');
    const olderMessages = useRef<ChatMessage[]>([]);
    const snapshot = useRef({ messages, liveTasks, activeTurnStartedAt });
    const titleId = useId();
    const historyId = useId();

    useEffect(() => {
        snapshot.current = { messages, liveTasks, activeTurnStartedAt };
    }, [messages, liveTasks, activeTurnStartedAt]);

    useEffect(() => {
        if (!active || !sessionId) return;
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
                activeTurnStartedAt: snapshot.current.activeTurnStartedAt,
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
    }, [active, activeTurnStartedAt, provider, sessionId, history]);

    const tasks = result?.tasks ?? [];
    const activeTasks = tasks.filter(isActiveTask);
    const hasActiveTask = activeTasks.length > 0;
    useEffect(() => {
        if (!open || !hasActiveTask) return;
        const tick = () => setNow(Date.now());
        tick();
        const timer = window.setInterval(tick, 1_000);
        return () => window.clearInterval(timer);
    }, [open, hasActiveTask]);

    async function loadOlderTasks() {
        if (history === 'loading' || history === 'loaded') return;
        setHistory('loading');
        try {
            olderMessages.current = await loadFullTranscript();
            setHistory('loaded');
        } catch {
            setHistory('failed');
        }
    }

    function selectAgent(item: TaskItem) {
        setSelectedAgent(item);
        if (historyIncomplete && !messages.some((message) => message.subagent?.id === item.agentId)) void loadOlderTasks();
    }

    function changeOpen(next: boolean) {
        if (!next && selectedAgent) {
            setSelectedAgent(null);
            return;
        }
        if (next) setNow(Date.now());
        else setShowHistory(false);
        setOpen(next);
    }

    const agent = selectedAgent && (tasks.find((item) => item.kind === 'agent' && item.agentId === selectedAgent.agentId) ?? selectedAgent);
    const agentMessage = agent && [...messages, ...olderMessages.current].find((message) => message.subagent?.id === agent.agentId);

    return (
        <Dialog open={open} onOpenChange={changeOpen}>
            <DialogTrigger className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border px-2 text-xs font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
                <ListTree aria-hidden="true" className="size-3.5" />
                Agent tasks ({activeTasks.length})
                {hasActiveTask && <span role="img" aria-label="Active tasks" className="size-2 rounded-full bg-green-600 motion-safe:animate-pulse dark:bg-green-400" />}
            </DialogTrigger>
            {agent ? (
                <DialogContent key="agent" aria-labelledby={titleId} className="max-h-[80dvh] w-[calc(100%-2rem)] max-w-2xl overflow-auto p-4">
                    <Button type="button" variant="ghost" size="sm" onClick={() => setSelectedAgent(null)}>Back to tasks</Button>
                    <DialogTitle id={titleId} className="mt-2">{agent.label}</DialogTitle>
                    <p className="my-2 text-xs text-muted-foreground">{agent.model ?? 'Model unavailable'} · {taskDuration(agent, now) ?? agent.status}</p>
                    {agentMessage ? (
                        <SubagentPanel standalone toolInput={agentMessage.toolInput} toolResult={agentMessage.toolResult}
                            subagent={agentMessage.subagent} taskStatus={agentMessage.taskStatus} activity={agentMessage.subagentActivity}
                            createDiff={createDiff} />
                    ) : (
                        <p role="status" className="text-sm text-muted-foreground">
                            {history === 'loading' ? 'Loading transcript…' : 'This subagent has no transcript available yet.'}
                        </p>
                    )}
                </DialogContent>
            ) : (
                <DialogContent key="tasks" aria-labelledby={titleId} className="max-h-[75dvh] w-[calc(100%-2rem)] overflow-auto p-4">
                    <div className="flex items-center justify-between gap-3">
                        <DialogTitle id={titleId}>Subagents and background tasks</DialogTitle>
                        <Button type="button" variant="ghost" size="sm" onClick={() => changeOpen(false)}>Close</Button>
                    </div>
                    <div className="mt-3 space-y-3">
                        {!sessionId && <p className="text-sm text-muted-foreground">Start a chat to see its tasks.</p>}
                        {sessionId && !result && <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
                        {result && !hasActiveTask && <p className="text-sm text-muted-foreground">No active tasks.</p>}
                        <TaskSections tasks={activeTasks} now={now} onSelectAgent={selectAgent} />
                        {result?.warnings.map((message) => <p key={message} className="text-xs text-muted-foreground">{message}</p>)}
                        {sessionId && result && (
                            <>
                                <Button type="button" variant="outline" size="sm" aria-expanded={showHistory} aria-controls={historyId}
                                    onClick={() => setShowHistory((visible) => !visible)}>
                                    History
                                </Button>
                                <section id={historyId} aria-label="History" hidden={!showHistory} className="space-y-3">
                                    {showHistory && (
                                        <>
                                            {tasks.length === activeTasks.length && <p className="text-sm text-muted-foreground">No finished tasks.</p>}
                                            <TaskSections tasks={tasks.filter((task) => !isActiveTask(task))} now={now} onSelectAgent={selectAgent} showDetails />
                                            {historyIncomplete && history !== 'loaded' && (
                                                <Button type="button" variant="outline" size="sm" disabled={history === 'loading'} onClick={() => void loadOlderTasks()}>
                                                    {history === 'loading' ? 'Loading older tasks…' : history === 'failed' ? 'Retry loading older tasks' : 'Load older tasks'}
                                                </Button>
                                            )}
                                        </>
                                    )}
                                </section>
                            </>
                        )}
                    </div>
                </DialogContent>
            )}
        </Dialog>
    );
}

function PonytailControls({ provider, projectPath, active, sessionId, commandsDisabled, onCommand }: PonytailProps) {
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

/** Shows subscription quota, current-session tasks and Ponytail commands above the composer. */
export default function ChatControlPanel(props: Props & PonytailProps) {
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
