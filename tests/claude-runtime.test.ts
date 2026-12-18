import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeRuntime } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

for (const [scenario, result, expected] of [
  ['reports premature stream closure', null, /before it confirmed/],
  ['reports a failed SDK result', { subtype: 'error_during_execution', errors: ['Provider failed'] }, /Provider failed/],
  ['reports an API error in a success-shaped SDK result', { subtype: 'success', is_error: true, result: 'Provider unavailable' }, /Provider unavailable/],
  ['keeps a successful result successful', { subtype: 'success', is_error: false, result: 'Done' }, null],
] as const) {
  test(`Claude ${scenario}`, async (t) => {
    t.mock.method(console, 'error', () => {});
    const messages: NormalizedMessage[] = [];
    const writer = { send: (message: NormalizedMessage) => messages.push(message) } as ProviderRuntimeWriter;
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => undefined,
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
      createQuery: () => Object.assign((async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'native-claude-test' };
        if (result) yield { type: 'result', session_id: 'native-claude-test', ...result };
      })(), { interrupt: async () => {} }),
    };
    await claudeRuntime.run('Hello', { sessionId: 'claude-test', cwd: process.cwd() }, writer, context);
    const errors = messages.filter(({ kind }) => kind === 'error');
    if (expected) assert.match(errors[0]?.content ?? '', expected);
    assert.equal(errors.length, expected ? 1 : 0);
    assert.deepEqual(messages.filter(({ kind }) => kind === 'complete').map(({ exitCode }) => exitCode), [expected ? 1 : 0]);
  });
}

const appSessionId = 'claude-background-test';
const nativeSessionId = 'native-claude-background-test';
const init = { type: 'system', subtype: 'init', session_id: nativeSessionId };
const result = { type: 'result', subtype: 'success', session_id: nativeSessionId, result: 'Done' };

function backgroundTask(id: string) {
  const toolUseId = `tool_${id}`;
  return [
    {
      type: 'assistant', session_id: nativeSessionId,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { run_in_background: true } }] },
    },
    { type: 'system', subtype: 'task_started', session_id: nativeSessionId, task_id: id, tool_use_id: toolUseId, task_type: 'local_bash' },
  ];
}

function taskNotification(id: string, status: 'completed' | 'stopped') {
  return { type: 'system', subtype: 'task_notification', session_id: nativeSessionId, task_id: id, tool_use_id: `tool_${id}`, status };
}

function runScript(script: (signal: AbortSignal) => AsyncGenerator<unknown>) {
  const messages: NormalizedMessage[] = [];
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: (message, sessionId) => sessions.normalizeMessage(message, sessionId),
    isProviderInstalled: async () => true,
    createQuery: ({ options }) => Object.assign(script(options.abortController.signal), { interrupt: async () => {} }),
  };
  const writer = { send: (message: NormalizedMessage) => messages.push(message) } as ProviderRuntimeWriter;
  const done = claudeRuntime.run('Hello', { sessionId: appSessionId, cwd: process.cwd() }, writer, context);
  return { done, messages };
}

test('Claude keeps the background hold through the last task notification and follow-up', async () => {
  const { done, messages } = runScript(async function* () {
    yield init;
    yield* backgroundTask('first');
    yield* backgroundTask('second');
    yield result;
    yield taskNotification('first', 'completed');
    yield taskNotification('second', 'stopped');
    assert.deepEqual(claudeRuntime.listBackgroundWork(), [{ sessionId: appSessionId, tasks: [] }]);
    yield { type: 'assistant', session_id: nativeSessionId, message: { role: 'assistant', content: [{ type: 'text', text: 'Background output' }] } };
    assert.deepEqual(claudeRuntime.listBackgroundWork(), [{ sessionId: appSessionId, tasks: [], followUp: true }]);
    yield result;
    assert.deepEqual(claudeRuntime.listBackgroundWork(), []);
  });
  await done;
  assert.equal(messages.find(({ content }) => content === 'Background output')?.kind, 'text');
  assert.equal(messages.some(({ kind }) => kind === 'error'), false);
  assert.deepEqual(messages.filter(({ kind }) => kind === 'complete').map(({ exitCode }) => exitCode), [0]);
});

test('Claude stop kills a follow-up turn whose CLI does not answer the interrupt', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let closed = false;
  let unblock: () => void = () => {};
  const messages: NormalizedMessage[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
    createQuery: () => Object.assign((async function* () {
      yield init;
      yield* backgroundTask('wedged');
      yield result;
      yield taskNotification('wedged', 'completed');
      yield { type: 'assistant', session_id: nativeSessionId, message: { role: 'assistant', content: [{ type: 'text', text: 'Following up' }] } };
      await new Promise<void>((resolve) => { unblock = resolve; });
    })(), {
      interrupt: () => new Promise(() => {}),
      close: () => { closed = true; unblock(); },
    }),
  };
  const writer = { send: (message: NormalizedMessage) => messages.push(message) } as ProviderRuntimeWriter;
  const done = claudeRuntime.run('Hello', { sessionId: appSessionId, cwd: process.cwd() }, writer, context);
  while (!claudeRuntime.listBackgroundWork().some((work) => (work as { followUp?: true }).followUp)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stopped = claudeRuntime.abort(appSessionId);
  await Promise.resolve();
  t.mock.timers.tick(5000);
  assert.equal(await stopped, true);
  assert.equal(closed, true);
  t.mock.timers.reset();
  await done;
  assert.deepEqual(claudeRuntime.listBackgroundWork(), []);
});

for (const throws of [false, true]) {
  test(`Claude reports background interruption after a ${throws ? 'stream failure' : 'clean EOF'}`, async (t) => {
    t.mock.method(console, 'error', () => {});
    const { done, messages } = runScript(async function* () {
      yield init;
      yield* backgroundTask('shell');
      yield result;
      if (throws) throw new Error('Connection lost');
    });
    await done;
    assert.ok(messages.some(({ kind, taskId, status }) => kind === 'task_status' && taskId === 'shell' && status === 'stopped'));
    assert.deepEqual(messages.filter(({ kind }) => kind === 'error').map(({ content }) => content), [throws
      ? 'Claude Code stopped while waiting for background work. Connection lost'
      : 'The Claude Code stream ended before background work reported back.']);
    assert.deepEqual(messages.filter(({ kind }) => kind === 'complete').map(({ exitCode }) => exitCode), [0]);
    assert.deepEqual(claudeRuntime.listBackgroundWork(), []);
  });
}

test('Claude reports the background timeout and aborts the held query', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = Promise.withResolvers<void>();
  const { done, messages } = runScript(async function* (signal) {
    yield init;
    yield* backgroundTask('shell');
    yield result;
    waiting.resolve();
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  });
  await waiting.promise;
  t.mock.timers.tick(30 * 60 * 1000);
  await done;
  assert.equal(messages.filter(({ kind }) => kind === 'error').length, 1);
  assert.match(messages.find(({ kind }) => kind === 'error')?.content ?? '', /30 minutes without activity/);
  assert.deepEqual(claudeRuntime.listBackgroundWork(), []);
});

test('Claude does not wait for background work after creating a checklist task', async () => {
  const { done, messages } = runScript(async function* () {
    yield init;
    yield {
      type: 'assistant', session_id: nativeSessionId,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'todo', name: 'TaskCreate', input: { subject: 'Check output' } }] },
    };
    yield result;
    assert.deepEqual(claudeRuntime.listBackgroundWork(), []);
  });
  await done;
  assert.equal(messages.some(({ kind }) => kind === 'error'), false);
});

test('Claude does not hold for a foreground Agent confirmed by its tool result', async () => {
  const { done, messages } = runScript(async function* () {
    yield init;
    yield {
      type: 'assistant', session_id: nativeSessionId,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'agent', name: 'Agent', input: {} }] },
    };
    yield {
      type: 'user', session_id: nativeSessionId, tool_use_result: { status: 'completed' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'agent', content: 'Done' }] },
    };
    yield result;
    assert.deepEqual(claudeRuntime.listBackgroundWork(), []);
  });
  await done;
  assert.equal(messages.some(({ kind }) => kind === 'error'), false);
});

test('Claude releases the background hold when the last task reports killed', async () => {
  const { done, messages } = runScript(async function* () {
    yield init;
    yield* backgroundTask('shell');
    yield result;
    yield { type: 'system', subtype: 'task_updated', session_id: nativeSessionId, task_id: 'shell', patch: { status: 'killed' } };
    assert.deepEqual(claudeRuntime.listBackgroundWork(), []);
  });
  await done;
  assert.equal(messages.some(({ kind }) => kind === 'error'), false);
});

test('Claude runs a message steered into a held process as a turn on that process', async () => {
  const { done, messages } = runScript(async function* () {
    yield init;
    yield {
      type: 'assistant', session_id: nativeSessionId,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool_wakeup', name: 'ScheduleWakeup', input: { delaySeconds: 1500 } }] },
    };
    yield result;
    assert.deepEqual(claudeRuntime.listBackgroundWork(), [{ sessionId: appSessionId, tasks: [] }]);
    assert.equal(await claudeRuntime.steer(appSessionId, 'Next request', { messageId: 'steer-1' }), true);
    assert.deepEqual(claudeRuntime.listBackgroundWork(), [{ sessionId: appSessionId, tasks: [], followUp: true }]);
    yield { type: 'user', isReplay: true, uuid: 'steer-1', session_id: nativeSessionId, message: { role: 'user', content: 'Next request' } };
    yield { type: 'assistant', session_id: nativeSessionId, message: { role: 'assistant', content: [{ type: 'text', text: 'Steered reply' }] } };
    yield result;
    assert.deepEqual(claudeRuntime.listBackgroundWork(), []);
    assert.equal(await claudeRuntime.steer(appSessionId, 'Too late', { messageId: 'steer-2' }), false);
  });
  await done;
  assert.equal(messages.find(({ content }) => content === 'Steered reply')?.kind, 'text');
  assert.equal(messages.some(({ kind }) => kind === 'error'), false);
  assert.deepEqual(messages.filter(({ kind }) => kind === 'complete').map(({ exitCode }) => exitCode), [0, 0]);
});
