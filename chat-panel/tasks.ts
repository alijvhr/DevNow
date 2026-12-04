// Contract: collect read-only task summaries for one selected CloudCLI chat.
// The caller supplies messages and live tasks for that chat only.
export type TaskDetail = { label: string; value: string };
export type TaskActivity = { kind: string; timestamp: string | null; toolName: string | null; content: string | null };
export type TaskItem = {
    id: string;
    kind: 'agent' | 'shell' | 'task';
    label: string;
    status: string;
    startedAt: string | number | Date | null;
    endedAt: string | number | null;
    details: TaskDetail[];
    activity?: TaskActivity[];
};
type AgentInfo = { id: string; name?: string; type?: string; description?: string; status: string; model?: string };
type Message = {
    timestamp: string | number | Date;
    toolId?: string;
    subagent?: AgentInfo;
    subagentActivity?: { kind: string; timestamp?: string; toolName?: string; content?: string }[];
    taskStatus?: { taskId?: string; status: string; taskType?: string; description?: string; workflowName?: string; summary?: string };
    workflow?: { runId: string; name: string; description?: string; status: string; agentCounts: { total: number; completed: number; failed: number } };
    toolResult?: { toolUseResult?: unknown } | null;
};
type LiveTask = { taskId: string; toolUseId: string; taskType: string; description: string; workflowName?: string; startedAt: number };
export type TaskInput = {
    sessionId: string;
    provider: string;
    nativeSessionId?: string | null;
    messages?: readonly Message[];
    liveTasks?: readonly LiveTask[];
    runningSessions?: readonly { sessionId: string; tasks?: readonly LiveTask[] }[];
};
export type TaskRpc = (plugin: string, method: string, path: string) => Promise<Response>;
export type TaskResult = { tasks: TaskItem[]; warnings: string[] };
type MonitorAgent = { id?: string; description?: string; agentType?: string; state?: string; model?: string; parentId?: string; startedAt?: number; endedAt?: number; activity?: { tools?: { name?: string }[] } | null };
type MonitorShell = { pid?: number; command?: string; agentId?: string; taskId?: string; startedAt?: number };
type MonitorProcess = { pid?: number; sessionId?: string; agents?: MonitorAgent[]; finishedAgents?: MonitorAgent[]; shells?: MonitorShell[] };
type MonitorSnapshot = { error?: unknown; supported?: boolean; processes?: MonitorProcess[] };

const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;
const list = <T>(value: readonly T[] | null | undefined): readonly T[] => Array.isArray(value) ? value : [];
const detail = (label: string, value: unknown): TaskDetail | null => {
    const normalized = text(value);
    return normalized ? { label, value: normalized } : null;
};
const details = (...items: (TaskDetail | null)[]): TaskDetail[] => items.filter((item): item is TaskDetail => item !== null);

function agentTask(agent: MonitorAgent, processId: number | string): TaskItem | null {
    const id = text(agent?.id);
    if (!id) return null;
    const tools = list(agent.activity?.tools).map((tool) => text(tool?.name)).filter(Boolean).join(', ');
    return {
        id: `agent:${processId}:${id}`, kind: 'agent',
        label: text(agent.description) || text(agent.agentType) || 'Subagent',
        status: text(agent.state) || 'running', startedAt: agent.startedAt ?? null, endedAt: agent.endedAt ?? null,
        details: details(detail('Type', agent.agentType), detail('Model', agent.model), detail('Current tool', tools), detail('Parent agent', agent.parentId)),
    };
}

function shellTask(shell: MonitorShell, processId: number | string): TaskItem | null {
    if (!Number.isInteger(shell?.pid)) return null;
    return {
        id: `shell:${processId}:${shell.pid}`, kind: 'shell', label: text(shell.command) || 'Shell', status: 'running',
        startedAt: shell.startedAt ?? null, endedAt: null,
        details: details(detail('Command', shell.command), detail('Agent', shell.agentId), detail('Task', shell.taskId), { label: 'PID', value: String(shell.pid) }),
    };
}

function trackedTask(task: LiveTask): TaskItem | null {
    const id = text(task?.taskId);
    if (!id) return null;
    return {
        id: `task:${id}`, kind: 'task', label: text(task.description) || text(task.taskType) || 'Background task', status: 'running',
        startedAt: task.startedAt ?? null, endedAt: null,
        details: details(detail('Type', task.taskType), detail('Workflow', task.workflowName), detail('Task ID', id)),
    };
}

/** Monitor lookup requires an exact native session ID; project paths cannot identify a chat. */
export async function getTasks(input: TaskInput, rpc: TaskRpc): Promise<TaskResult> {
    const tasks: TaskItem[] = [];
    const warnings: string[] = [];
    const appId = text(input?.sessionId);
    if (!appId) return { tasks, warnings };
    const seenAgents = new Set<string>();
    const representedTools = new Set<string>();
    const representedTasks = new Set<string>();
    for (const message of list(input.messages)) {
        const agent = message?.subagent;
        const id = text(agent?.id);
        if (!agent || !id || seenAgents.has(id)) continue;
        seenAgents.add(id);
        if (message.toolId) representedTools.add(message.toolId);
        if (message.taskStatus?.taskId) representedTasks.add(message.taskStatus.taskId);
        const acknowledgement = message.toolResult?.toolUseResult;
        if (acknowledgement && typeof acknowledgement === 'object' && 'agentId' in acknowledgement) {
            const acknowledgedId = text(acknowledgement.agentId);
            if (acknowledgedId) representedTasks.add(acknowledgedId);
        }
        const activity = list(message.subagentActivity).map((entry) => ({
            kind: entry.kind, timestamp: entry.timestamp ?? null, toolName: text(entry.toolName), content: text(entry.content),
        }));
        tasks.push({
            id: `agent:${id}`, kind: 'agent', label: text(agent.description) || text(agent.name) || text(agent.type) || 'Subagent',
            status: agent.status !== 'running' ? agent.status : (message.taskStatus?.status || agent.status),
            startedAt: message.timestamp ?? null, endedAt: null,
            details: details(detail('Type', agent.type), detail('Model', agent.model)), activity,
        });
    }
    for (const message of list(input.messages)) {
        const workflow = message.workflow;
        const live = message.taskStatus;
        const id = text(workflow?.runId) ?? text(live?.taskId);
        if (!id || message.subagent || representedTasks.has(id)) continue;
        if (live?.taskId) representedTasks.add(live.taskId);
        if (message.toolId) representedTools.add(message.toolId);
        representedTasks.add(id);
        tasks.push({
            id: `task:${id}`,
            kind: live?.taskType === 'local_bash' ? 'shell' : 'task',
            label: text(workflow?.name) || text(live?.description) || text(live?.workflowName) || 'Background task',
            status: live?.status || workflow?.status || 'running',
            startedAt: message.timestamp,
            endedAt: null,
            details: details(detail('Type', live?.taskType), detail('Description', workflow?.description), detail('Summary', live?.summary),
                workflow ? { label: 'Workflow agents', value: `${workflow.agentCounts.completed} completed, ${workflow.agentCounts.failed} failed, ${workflow.agentCounts.total} total` } : null),
        });
    }
    const running = list(input.runningSessions).find((entry) => entry?.sessionId === appId);
    for (const task of list(input.liveTasks ?? running?.tasks)) {
        if (representedTasks.has(task?.taskId) || representedTools.has(task?.toolUseId)) continue;
        const item = trackedTask(task);
        if (item) { tasks.push(item); representedTasks.add(task.taskId); representedTools.add(task.toolUseId); }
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
                if (!id || seenAgents.has(id)) continue;
                const task = agentTask(agent, processId);
                if (task) { tasks.push(task); seenAgents.add(id); }
            }
            for (const shell of list(process.shells)) {
                const task = shellTask(shell, processId);
                if (task) tasks.push(task);
            }
        }
    } catch {
        warnings.push('Agent Monitor is unavailable.');
    }
    return { tasks, warnings };
}
