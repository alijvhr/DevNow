import test from 'node:test';
import assert from 'node:assert/strict';
import { getTasks } from '../chat-panel/tasks.ts';

const ok = (body) => ({ ok: true, json: async () => body });

test('shows normalized Codex subagents and deduplicates their live task', async () => {
    const result = await getTasks({ sessionId: 'app', provider: 'codex', messages: [{ toolId: 'tool', timestamp: 100, subagent: { id: 'a', description: 'Review', status: 'running' }, subagentActivity: [{ kind: 'text', content: 'Done' }] }], liveTasks: [{ taskId: 'a', toolUseId: 'tool' }] }, () => { throw Error('not used'); });
    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].activity[0].content, 'Done');
});

test('limits monitor data to exact native session and keeps unrelated app tasks out', async () => {
    const result = await getTasks({ sessionId: 'app', nativeSessionId: 'native', provider: 'claude', runningSessions: [{ sessionId: 'other', tasks: [{ taskId: 'other' }] }] }, async () => ok({ processes: [{ pid: 1, sessionId: 'other', agents: [{ id: 'other' }] }, { pid: 2, sessionId: 'native', agents: [{ id: 'ours', state: 'running' }], shells: [{ pid: 3, command: 'test' }] }] }));
    assert.deepEqual(result.tasks.map((item) => item.id), ['agent:2:ours', 'shell:2:3']);
});

test('missing native identity never queries monitor and monitor errors preserve live tasks', async () => {
    let calls = 0;
    const rpc = async () => { calls++; throw Error('offline'); };
    assert.deepEqual(await getTasks({ sessionId: 'app', provider: 'claude' }, rpc), { tasks: [], warnings: [] });
    const result = await getTasks({ sessionId: 'app', nativeSessionId: 'native', provider: 'claude', liveTasks: [{ taskId: 't', description: 'Work' }] }, rpc);
    assert.equal(calls, 1);
    assert.equal(result.tasks[0].label, 'Work');
    assert.equal(result.warnings.length, 1);
});
