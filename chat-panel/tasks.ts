// Contract: collect read-only task summaries for one selected CloudCLI chat.
// The caller supplies messages and live tasks for that chat only.
export type TaskDetail = { label: string; value: string };
export type TaskActivity = {
    kind: 'tool' | 'text' | 'thinking';
    timestamp?: string;
    toolName?: string;
    toolId?: string;
    toolInput?: unknown;
    toolResult?: { content?: unknown; isError?: boolean } | null;
    content?: string;
};
export type TaskItem = {
    id: string;
    kind: 'agent' | 'shell' | 'task';
    label: string;
    status: string;
    startedAt: string | number | Date | null;
    endedAt: string | number | Date | null;
    details: TaskDetail[];
    model?: string;
    agentId?: string;
    activity?: readonly TaskActivity[];
    activityCount?: number;
};
type AgentInfo = { id: string; name?: string; type?: string; description?: string; status: string; model?: string; activityCount?: number };
type Message = {
    timestamp: string | number | Date;
    toolId?: string;
    toolName?: string;
    toolInput?: unknown;
    subagent?: AgentInfo;
    subagentActivity?: readonly TaskActivity[];
    taskStatus?: {
        taskId?: string;
        status: string;
        taskType?: string;
        description?: string;
        workflowName?: string;
        summary?: string;
        startedAt?: string;
        endedAt?: string;
        usage?: { durationMs?: number };
    };
    workflow?: { runId: string; name: string; description?: string; status: string; agentCounts: { total: number; completed: number; failed: number } };
    toolResult?: { toolUseResult?: unknown; timestamp?: string | number | Date } | null;
};
type LiveTask = { taskId: string; toolUseId: string; taskType: string; description: string; workflowName?: string; startedAt: number };
export type TaskInput = {
    sessionId: string;
    provider: string;
    nativeSessionId?: string | null;
    activeTurnStartedAt?: number | null;
    runningLaunchToolIds?: ReadonlySet<string>;
    messages?: readonly Message[];
    liveTasks?: readonly LiveTask[];
    runningSessions?: readonly { sessionId: string; tasks?: readonly LiveTask[] }[];
};
export type TaskRpc = (plugin: string, method: string, path: string) => Promise<Response>;
export type TaskResult = { tasks: TaskItem[]; warnings: string[] };
type MonitorAgent = { id?: string; description?: string; agentType?: string; state?: string; model?: string; parentId?: string; startedAt?: number; endedAt?: number; activity?: { tools?: { name?: string }[] } | null };
type MonitorShell = { pid?: number; command?: string; agentId?: string; taskId?: string; background?: boolean; startedAt?: number };
type MonitorProcess = { pid?: number; sessionId?: string; agents?: MonitorAgent[]; finishedAgents?: MonitorAgent[]; shells?: MonitorShell[] };
type MonitorSnapshot = { error?: unknown; supported?: boolean; processes?: MonitorProcess[] };

const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;
const list = <T>(value: readonly T[] | null | undefined): readonly T[] => Array.isArray(value) ? value : [];
const detail = (label: string, value: unknown): TaskDetail | null => {
    const normalized = text(value);
    return normalized ? { label, value: normalized } : null;
};
const details = (...items: (TaskDetail | null)[]): TaskDetail[] => items.filter((item): item is TaskDetail => item !== null);

function title(...values: unknown[]): string {
    const label = values.map(text).find(Boolean)?.split(/[\r\n]/, 1)[0].replace(/\s+/g, ' ').trim() ?? '';
    const characters = Array.from(label);
    return characters.length > 80 ? `${characters.slice(0, 79).join('').trimEnd()}…` : label;
}

function record(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function toolInput(value: unknown): Record<string, unknown> | null {
    if (typeof value !== 'string') return record(value);
    try {
        return record(JSON.parse(value));
    } catch {
        return null;
    }
}

export function isActiveTask(task: TaskItem): boolean {
    return task.status === 'running';
}

function time(value: TaskItem['startedAt'] | undefined): number {
    if (value == null) return NaN;
    return typeof value === 'number' ? value : value instanceof Date ? value.getTime() : Date.parse(value);
}

function firstTime(...values: (TaskItem['startedAt'] | undefined)[]): TaskItem['startedAt'] {
    return values.find((value) => Number.isFinite(time(value))) ?? null;
}

export function taskDuration(task: TaskItem, now: number): string | null {
    const started = time(task.startedAt);
    const ended = isActiveTask(task) ? now : time(task.endedAt);
    if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) return null;
    const seconds = Math.floor((ended - started) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return [hours && `${hours}h`, (hours || minutes) && `${minutes}m`, `${seconds % 60}s`].filter(Boolean).join(' ');
}

function transcriptTiming(message: Message, live: LiveTask | undefined, status: string, provider: string) {
    const event = message.taskStatus;
    const startedAt = firstTime(event?.startedAt, live?.startedAt, message.timestamp);
    if (status === 'running' || status === 'unknown') return { startedAt, endedAt: null };

    // Codex attaches the subagent's final answer as its tool result. Claude's
    // background tool result can still have the launch acknowledgment's time.
    const finishedResult = message.subagent && status === 'completed'
        && (provider === 'codex' || record(message.toolResult?.toolUseResult)?.isAsync === false);
    const endedAt = firstTime(event?.endedAt, finishedResult ? message.toolResult?.timestamp : null);
    const duration = event?.status === status ? event.usage?.durationMs ?? 0 : 0;
    const estimatedEnd = time(startedAt) + duration;
    return { startedAt, endedAt: endedAt ?? (duration > 0 && Number.isFinite(estimatedEnd) ? estimatedEnd : null) };
}

function resolveTaskStatus(recorded: string | undefined, message: Message, live: LiveTask | undefined, input: TaskInput): string {
    const status = recorded && recorded !== 'running' ? recorded : message.taskStatus?.status ?? recorded;
    if (status && status !== 'running') return status;
    if (live) return 'running';
    if (message.toolId && input.runningLaunchToolIds?.has(message.toolId)) return 'running';
    // A missing completion leaves old transcript rows marked running. Only
    // a launch in the current turn or an independent live source confirms it.
    return status === 'running' && input.activeTurnStartedAt != null && time(message.timestamp) >= input.activeTurnStartedAt
        ? 'running' : 'unknown';
}

function agentTask(agent: MonitorAgent, processId: number | string): TaskItem | null {
    const id = text(agent?.id);
    if (!id) return null;
    const tools = list(agent.activity?.tools).map((tool) => text(tool?.name)).filter(Boolean).join(', ');
    return {
        id: `agent:${processId}:${id}`, kind: 'agent',
        label: title(agent.description === id ? null : agent.description, agent.agentType, 'Subagent'),
        model: text(agent.model) ?? undefined, agentId: id,
        status: text(agent.state) || 'running', startedAt: agent.startedAt ?? null, endedAt: agent.endedAt ?? null,
        details: details(detail('Type', agent.agentType), detail('Current tool', tools), detail('Parent agent', agent.parentId)),
    };
}

function shellTask(shell: MonitorShell, id: string): TaskItem {
    return {
        id: `task:${id}`, kind: 'shell', label: 'Background command', status: 'running',
        startedAt: shell.startedAt ?? null, endedAt: null,
        details: details(detail('Command', shell.command), detail('Agent', shell.agentId), detail('Task ID', id), { label: 'PID', value: String(shell.pid) }),
    };
}

function taskKind(taskType: string | undefined): TaskItem['kind'] {
    if (taskType === 'local_bash') return 'shell';
    if (taskType === 'local_agent') return 'agent';
    return 'task';
}

function trackedTask(task: LiveTask): TaskItem {
    const kind = taskKind(task.taskType);
    return {
        id: `${kind === 'agent' ? 'agent' : 'task'}:${task.taskId}`, kind,
        ...(kind === 'agent' ? { agentId: task.taskId } : {}),
        label: title(task.workflowName, task.description, kind === 'agent' ? 'Subagent' : kind === 'shell' ? 'Background command' : 'Background task'),
        status: 'running',
        startedAt: task.startedAt ?? null, endedAt: null,
        details: details(detail('Type', task.taskType), detail('Workflow', task.workflowName), detail('Task ID', task.taskId)),
    };
}

/** Monitor lookup requires an exact native session ID; project paths cannot identify a chat. */
export async function getTasks(input: TaskInput, rpc: TaskRpc): Promise<TaskResult> {
    const tasks: TaskItem[] = [];
    const warnings: string[] = [];
    const appId = text(input?.sessionId);
    if (!appId) return { tasks, warnings };
    const running = list(input.runningSessions).find((entry) => entry?.sessionId === appId);
    const liveTasks = list(input.liveTasks ?? running?.tasks).filter((task) => text(task?.taskId) && text(task.toolUseId));
    const liveById = new Map(liveTasks.map((task) => [task.taskId, task]));
    const liveByTool = new Map(liveTasks.map((task) => [task.toolUseId, task]));
    const representedTools = new Set<string>();
    const representedTasks = new Map<string, TaskItem>();
    const rememberTask = (task: TaskItem, toolId: string | undefined, ...ids: (string | null | undefined)[]) => {
        tasks.push(task);
        if (toolId) representedTools.add(toolId);
        for (const id of ids) if (id) representedTasks.set(id, task);
    };
    const matchLive = (toolId: string | undefined, ...ids: (string | null | undefined)[]) =>
        (toolId ? liveByTool.get(toolId) : undefined) ?? ids.map((id) => id ? liveById.get(id) : undefined).find(Boolean);

    for (const message of list(input.messages)) {
        const agent = message?.subagent;
        const id = text(agent?.id);
        if (!agent || !id || representedTasks.has(id)) continue;
        const acknowledgedId = text(record(message.toolResult?.toolUseResult)?.agentId);
        const event = message.taskStatus;
        const live = matchLive(message.toolId, id, event?.taskId, acknowledgedId);
        const status = resolveTaskStatus(message.workflow?.status ?? agent.status, message, live, input);
        const args = toolInput(message.toolInput);
        const activity = list(message.subagentActivity);
        const name = agent.name === id ? null : agent.name;
        rememberTask({
            id: `agent:${id}`, kind: 'agent',
            label: title(agent.description, args?.description, args?.task_name, live?.description, name, agent.type, 'Subagent'),
            status, agentId: id, model: text(agent.model) ?? undefined,
            ...transcriptTiming(message, live, status, input.provider),
            details: details(detail('Type', agent.type)), activity, activityCount: agent.activityCount,
        }, message.toolId, id, event?.taskId, acknowledgedId, live?.taskId);
    }
    for (const message of list(input.messages)) {
        if (!message || message.subagent || (message.toolId && representedTools.has(message.toolId))) continue;
        const workflow = message.workflow;
        const event = message.taskStatus;
        const acknowledgement = record(message.toolResult?.toolUseResult);
        const shellId = message.toolName === 'Bash' ? text(acknowledgement?.backgroundTaskId) : null;
        if (!event && !workflow && !shellId) continue;
        const acknowledgedId = workflow ? text(acknowledgement?.taskId) : null;
        const live = matchLive(message.toolId, event?.taskId, workflow?.runId, shellId, acknowledgedId);
        const id = text(event?.taskId) ?? text(workflow?.runId) ?? shellId ?? live?.taskId ?? text(message.toolId);
        if (!id || representedTasks.has(id)) continue;
        const type = event?.taskType ?? live?.taskType ?? (shellId ? 'local_bash' : undefined);
        const kind = taskKind(type);
        const args = toolInput(message.toolInput);
        const status = resolveTaskStatus(workflow?.status, message, live, input);
        const command = kind === 'shell' ? text(args?.command) : null;
        const descriptions = [args?.description, event?.description, live?.description].filter((value) => text(value) !== command);
        rememberTask({
            id: `${kind === 'agent' ? 'agent' : 'task'}:${id}`, kind,
            ...(kind === 'agent' ? { agentId: id } : {}),
            label: title(workflow?.name, event?.workflowName, live?.workflowName, ...descriptions,
                kind === 'agent' ? 'Subagent' : kind === 'shell' ? 'Background command' : 'Background task'),
            status,
            ...transcriptTiming(message, live, status, input.provider),
            details: details(detail('Type', type), detail('Command', command), detail('Description', workflow?.description), detail('Summary', event?.summary),
                workflow ? { label: 'Workflow agents', value: `${workflow.agentCounts.completed} completed, ${workflow.agentCounts.failed} failed, ${workflow.agentCounts.total} total` } : null),
        }, message.toolId, id, event?.taskId, workflow?.runId, shellId, acknowledgedId, live?.taskId);
    }
    for (const task of liveTasks) {
        if (representedTasks.has(task.taskId) || representedTools.has(task.toolUseId)) continue;
        rememberTask(trackedTask(task), task.toolUseId, task.taskId);
    }
    const nativeId = text(input.nativeSessionId);
    if (input.provider !== 'claude' || !nativeId) return { tasks, warnings };
    try {
        const response = await rpc('agent-monitor', 'GET', '/status?finished=1');
        if (!response.ok) throw new Error('Agent Monitor unavailable');
        const snapshot = await response.json() as MonitorSnapshot;
        if (snapshot?.error || snapshot?.supported === false || !Array.isArray(snapshot?.processes)) throw new Error('Agent Monitor unavailable');
        for (const process of snapshot.processes) {
            if (process?.sessionId !== nativeId) continue;
            const processId = Number.isInteger(process.pid) ? process.pid as number : 'unknown';
            for (const agent of [...list(process.agents), ...list(process.finishedAgents)]) {
                const id = text(agent?.id);
                if (!id) continue;
                const task = agentTask(agent, processId);
                if (!task) continue;
                const recorded = tasks.find((item) => item.agentId === id);
                if (recorded) {
                    recorded.model ??= task.model;
                    if (recorded.status === 'unknown' || (recorded.endedAt === null && task.endedAt !== null)) {
                        recorded.startedAt = firstTime(task.startedAt, recorded.startedAt);
                        recorded.endedAt ??= task.endedAt;
                    } else {
                        recorded.startedAt ??= task.startedAt;
                    }
                    if (recorded.status === 'unknown' || isActiveTask(recorded)) recorded.status = task.status;
                } else {
                    tasks.push(task);
                }
            }
            for (const shell of list(process.shells)) {
                // The monitor guesses whether a shell is backgrounded by
                // comparing commands. A task ID ties it to Claude's tracker.
                const id = text(shell?.taskId);
                if (!id || shell.background === false || !Number.isInteger(shell.pid)) continue;
                const task = shellTask(shell, id);
                const recorded = representedTasks.get(id);
                if (!recorded) {
                    rememberTask(task, undefined, id);
                } else if (recorded.kind === 'shell') {
                    if (recorded.label === title(shell.command)) recorded.label = task.label;
                    if (recorded.status === 'unknown') {
                        recorded.status = task.status;
                        recorded.startedAt = task.startedAt ?? recorded.startedAt;
                    }
                    for (const entry of task.details) {
                        if (!recorded.details.some((existing) => existing.label === entry.label)) recorded.details.push(entry);
                    }
                }
            }
        }
    } catch {
        warnings.push('Agent Monitor is unavailable.');
    }
    return { tasks, warnings };
}
