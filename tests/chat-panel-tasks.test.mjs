import test from 'node:test';
import assert from 'node:assert/strict';
import { getTasks, isActiveTask, taskDuration } from '../chat-panel/tasks.ts';

const ok = (body) => ({ ok: true, json: async () => body });
const noRpc = () => assert.fail('Should not query Agent Monitor');
const iso = (milliseconds) => new Date(milliseconds).toISOString();

test('shows normalized Codex subagents and deduplicates their live task', async () => {
    const result = await getTasks({
        sessionId: 'app',
        provider: 'codex',
        messages: [{
            toolId: 'tool', timestamp: 100,
            subagent: { id: 'a', description: 'Review', status: 'running' },
            subagentActivity: [{ kind: 'text', content: 'Done' }],
        }],
        liveTasks: [{ taskId: 'a', toolUseId: 'tool', taskType: 'local_agent', description: 'Review', startedAt: 200 }],
    }, noRpc);
    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].kind, 'agent');
    assert.equal(result.tasks[0].status, 'running');
    assert.equal(result.tasks[0].activity[0].content, 'Done');
});

test('limits monitor data to exact native session and keeps unrelated app tasks out', async () => {
    const result = await getTasks({
        sessionId: 'app',
        nativeSessionId: 'native',
        provider: 'claude',
        runningSessions: [{ sessionId: 'other', tasks: [{ taskId: 'other', toolUseId: 'other-tool' }] }],
    }, async () => ok({ processes: [
        { pid: 1, sessionId: 'other', agents: [{ id: 'other' }], shells: [{ pid: 4, taskId: 'wrong-session' }] },
        { pid: 2, sessionId: 'native', agents: [{ id: 'ours', state: 'running' }], shells: [{ pid: 3, taskId: 'suite', command: 'npm test', background: true }] },
    ] }));
    assert.deepEqual(result.tasks.map((item) => item.id), ['agent:2:ours', 'task:suite']);
    assert.equal(result.tasks[1].label, 'Background command');
});

test('missing native identity never queries monitor and monitor errors preserve live tasks', async () => {
    let calls = 0;
    const rpc = async () => { calls++; throw Error('offline'); };
    assert.deepEqual(await getTasks({ sessionId: 'app', provider: 'claude' }, rpc), { tasks: [], warnings: [] });
    const result = await getTasks({
        sessionId: 'app', nativeSessionId: 'native', provider: 'claude',
        liveTasks: [{ taskId: 't', toolUseId: 'tool', taskType: 'local_workflow', description: 'Work' }],
    }, rpc);
    assert.equal(calls, 1);
    assert.equal(result.tasks[0].label, 'Work');
    assert.equal(result.warnings.length, 1);
});

test('merges monitor metadata into a recorded agent and freezes its elapsed time', async () => {
    const result = await getTasks({
        sessionId: 'app',
        nativeSessionId: 'native',
        provider: 'claude',
        messages: [{
            timestamp: 1_000,
            subagent: { id: 'a', name: 'Review', status: 'running' },
            subagentActivity: [{ kind: 'text', content: 'Reviewed' }],
        }],
    }, async () => ok({ processes: [{
        sessionId: 'native',
        finishedAgents: [{ id: 'a', model: 'haiku', state: 'completed', startedAt: 2_000, endedAt: 65_000 }],
    }] }));
    assert.equal(result.tasks.length, 1);
    const [task] = result.tasks;
    assert.equal(task.model, 'haiku');
    assert.equal(task.status, 'completed');
    assert.equal(taskDuration(task, 10_000_000), '1m 3s');
    assert.equal(task.activity[0].content, 'Reviewed');
});

test('excludes ordinary tools and monitor shells without verified background work', async () => {
    const result = await getTasks({
        sessionId: 'app',
        nativeSessionId: 'native',
        provider: 'claude',
        messages: [
            { timestamp: 100, toolId: 'bash', toolName: 'Bash', toolInput: { command: 'git status' } },
            { timestamp: 200, toolId: 'read', toolName: 'Read', toolResult: { toolUseResult: { backgroundTaskId: 'unrelated' } } },
            { timestamp: 300, toolId: 'task-tool', toolName: 'TaskCreate', toolResult: { toolUseResult: { taskId: 'todo' } } },
        ],
    }, async () => ok({ processes: [{
        sessionId: 'native',
        shells: [
            { pid: 1, command: 'git status', background: false, startedAt: 100 },
            { pid: 2, command: 'sleep 3', background: true, startedAt: 200 },
            { pid: 3, command: 'uname', startedAt: 300 },
        ],
    }] }));
    assert.deepEqual(result.tasks, []);
});

test('uses the registered background command start even when an older shell matches', async () => {
    const command = 'cd /tmp && npm test\ncat report';
    const result = await getTasks({
        sessionId: 'app',
        nativeSessionId: 'native',
        provider: 'claude',
        messages: [{
            toolId: 'tool', toolName: 'Bash', timestamp: 500,
            toolInput: JSON.stringify({ description: 'Run test suite\nCheck the output', command }),
            toolResult: { toolUseResult: { backgroundTaskId: 'suite' } },
        }],
        liveTasks: [{ taskId: 'suite', toolUseId: 'tool', taskType: 'local_bash', description: 'Run test suite', startedAt: 98_000 }],
    }, async () => ok({ processes: [{
        sessionId: 'native',
        shells: [{ pid: 12, taskId: 'suite', command, background: true, startedAt: 1_000 }],
    }] }));
    assert.equal(result.tasks.length, 1);
    const [task] = result.tasks;
    assert.equal(task.label, 'Run test suite');
    assert.equal(task.kind, 'shell');
    assert.equal(taskDuration(task, 100_000), '2s');
    assert.ok(task.details.some(({ label, value }) => label === 'Command' && value === command));
    assert.ok(task.details.some(({ label, value }) => label === 'PID' && value === '12'));
});

test('keeps a Codex history spawn from an older turn out of the active count', async () => {
    const projectName = 'migration '.repeat(10);
    const { tasks } = await getTasks({
        sessionId: 'app',
        provider: 'codex',
        activeTurnStartedAt: 96_000,
        messages: [
            { timestamp: 1_000, subagent: { id: 'older', description: 'Old review', status: 'running' } },
            { timestamp: 97_000, subagent: { id: 'fresh', description: `Review ${projectName}\nInvestigate database`, status: 'running' } },
        ],
    }, noRpc);
    assert.deepEqual(tasks.filter(isActiveTask).map((task) => task.agentId), ['fresh']);
    assert.equal(tasks[0].status, 'unknown');
    assert.equal(taskDuration(tasks[0], 100_000), null);
    assert.equal(taskDuration(tasks[1], 100_000), '3s');
    assert.match(tasks[1].label, /^Review migration .*…$/);
    assert.ok(tasks[1].label.length <= 80);
});

test('counts Codex launches shown in the transcript header without a live task or active parent turn', async () => {
    const { tasks } = await getTasks({
        sessionId: 'app',
        provider: 'codex',
        runningLaunchToolIds: new Set(['running-tool', 'completed-tool']),
        messages: [
            { timestamp: 1000, toolId: 'running-tool', subagent: { id: 'running', status: 'running' } },
            { timestamp: 2000, toolId: 'completed-tool', subagent: { id: 'completed', status: 'completed' } },
            { timestamp: 3000, toolId: 'history-tool', subagent: { id: 'history', status: 'running' } },
        ],
    }, noRpc);
    assert.deepEqual(tasks.filter(isActiveTask).map((task) => task.agentId), ['running']);
    assert.equal(tasks.find((task) => task.agentId === 'completed').status, 'completed');
    assert.equal(tasks.find((task) => task.agentId === 'history').status, 'unknown');
});

test('requires current evidence for a Claude transcript still marked running', async () => {
    const command = 'npm run build';
    const { tasks } = await getTasks({
        sessionId: 'app',
        nativeSessionId: 'native',
        provider: 'claude',
        messages: [
            {
                timestamp: 1_000, toolId: 'old-tool', toolName: 'Bash',
                toolInput: { command, description: command },
                taskStatus: { taskId: 'older', taskType: 'local_bash', status: 'running', description: command },
            },
            { timestamp: 2_000, subagent: { id: 'current', description: 'Current agent', status: 'running' } },
        ],
    }, async () => ok({ processes: [{
        sessionId: 'native',
        agents: [{ id: 'current', state: 'running', startedAt: 97_000 }],
    }] }));
    const [agent, shell] = tasks;
    assert.equal(agent.status, 'running');
    assert.equal(taskDuration(agent, 100_000), '3s');
    assert.equal(shell.status, 'unknown');
    assert.equal(shell.label, 'Background command');
    assert.equal(taskDuration(shell, 100_000), null);
});

test('freezes duration at the provider completion time and omits unknown elapsed time', async () => {
    const { tasks } = await getTasks({
        sessionId: 'app',
        provider: 'claude',
        messages: [
            {
                timestamp: 1_000, toolId: 'workflow', subagent: { id: 'exact', status: 'completed' },
                taskStatus: { status: 'completed', startedAt: iso(96_000), endedAt: iso(99_000), usage: { durationMs: 25_000 } },
            },
            {
                timestamp: 2_000,
                subagent: { id: 'unknown-end', status: 'stopped' },
                subagentActivity: [{ kind: 'text', content: 'Last visible output', timestamp: iso(999_000) }],
                toolResult: { timestamp: iso(2_000), toolUseResult: { isAsync: true } },
            },
        ],
    }, noRpc);
    assert.equal(taskDuration(tasks[0], 100_000_000), '3s');
    assert.equal(taskDuration(tasks[1], 100_000_000), null);
    assert.equal(tasks.filter(isActiveTask).length, 0);
});

test('uses the Codex final answer timestamp instead of the incomplete activity timeline', async () => {
    const { tasks: [task] } = await getTasks({
        sessionId: 'app',
        provider: 'codex',
        messages: [{
            timestamp: iso(1_000),
            subagent: { id: 'a', status: 'completed' },
            subagentActivity: [{ kind: 'text', content: 'First visible output', timestamp: iso(2_000) }],
            toolResult: { timestamp: iso(6_000) },
        }],
    }, noRpc);
    assert.equal(taskDuration(task, 1_000_000), '5s');
    assert.equal(taskDuration({ ...task, endedAt: iso(500) }, 1_000_000), null);
});
