import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Codex } from '@openai/codex-sdk';
import type { Thread, ThreadOptions } from '@openai/codex-sdk';

import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { sessionsDb } from '@/modules/database/index.js';
import type { ProviderRuntimeContext } from '@/shared/index.js';

// Exercise the SDK fallback explicitly; the App Server is the default.
process.env.DEVNOW_CODEX_STEERING = '0';

for (const resumed of [false, true]) {
  for (const permissionMode of [undefined, 'default', 'unknown', 'acceptEdits', 'bypassPermissions']) {
    test(`Codex ${resumed ? 'resumes' : 'starts'} with supported permissions (${permissionMode ?? 'omitted'})`, async (t) => {
      let capturedOptions: ThreadOptions | undefined;
      let capturedPrompt: unknown;
      const messages: unknown[] = [];
      const thread = {
        id: 'native-thread',
        async runStreamed(prompt: unknown) {
          capturedPrompt = prompt;
          return { events: (async function* () {
            yield { type: 'thread.started', thread_id: 'native-thread' };
            yield { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
          })() };
        },
      } as unknown as Thread;

      const start = t.mock.method(Codex.prototype, 'startThread', (options?: ThreadOptions) => {
        capturedOptions = options;
        return thread;
      });
      const resume = t.mock.method(Codex.prototype, 'resumeThread', (id: string, options?: ThreadOptions) => {
        assert.equal(id, 'native-thread');
        capturedOptions = options;
        return thread;
      });
      const context: ProviderRuntimeContext = {
        resolveProviderSessionId: () => resumed ? 'native-thread' : null,
        resolveResumeModel: async () => 'test-model',
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
        normalizeMessage: () => [],
        isProviderInstalled: async () => true,
      };

      await codexRuntime.run('hey there', {
        sessionId: resumed ? 'app-session' : undefined,
        permissionMode,
        cwd: process.cwd(),
      }, { isWebSocketWriter: true, send: (message) => messages.push(message) }, context);

      assert.equal(start.mock.callCount(), resumed ? 0 : 1);
      assert.equal(resume.mock.callCount(), resumed ? 1 : 0);
      assert.equal(capturedPrompt, 'hey there');
      assert.equal(capturedOptions?.sandboxMode, permissionMode === 'bypassPermissions' ? 'danger-full-access' : 'workspace-write');
      assert.equal(capturedOptions?.approvalPolicy, permissionMode === 'acceptEdits' || permissionMode === 'bypassPermissions' ? 'never' : 'on-request');
      assert.ok(messages.some((message: any) => message.kind === 'complete' && message.exitCode === 0));
      assert.ok(!messages.some((message: any) => message.kind === 'error'));
    });
  }
}

for (const command of ['', '  \n\t']) {
  test(`Codex supplies a prompt for an image-only turn (${JSON.stringify(command)})`, async (t) => {
    let capturedPrompt: unknown;
    const imagePath = path.join(process.cwd(), 'public', 'favicon.png');
    const thread = {
      id: 'native-thread',
      async runStreamed(prompt: unknown) {
        capturedPrompt = prompt;
        return { events: (async function* () {
          yield { type: 'thread.started', thread_id: 'native-thread' };
        yield { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })() };
      },
    } as unknown as Thread;

    t.mock.method(Codex.prototype, 'startThread', () => thread);
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'test-model',
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
    };

    await codexRuntime.run(command, {
      cwd: process.cwd(),
      images: [{ path: imagePath, mimeType: 'image/png' }],
    }, { isWebSocketWriter: true, send: () => {} }, context);

    assert.deepEqual(capturedPrompt, [
      { type: 'text', text: 'Please analyze the attached image(s).' },
      { type: 'local_image', path: imagePath },
    ]);
  });
}

test('Codex reports an incomplete turn when the SDK stream ends cleanly', async (t) => {
  t.mock.method(console, 'error', () => {});
  const thread = {
    id: 'native-thread',
    async runStreamed() {
      return { events: (async function* () {
        yield { type: 'thread.started', thread_id: 'native-thread' };
      })() };
    },
  } as unknown as Thread;
  t.mock.method(Codex.prototype, 'startThread', () => thread);
  const messages: Array<{ kind: string; content?: string; exitCode?: number }> = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };
  await codexRuntime.run('Hello', { cwd: process.cwd() }, {
    isWebSocketWriter: true,
    send: (message) => messages.push(message as typeof messages[number]),
  }, context);
  assert.match(messages.find(({ kind }) => kind === 'error')?.content ?? '', /before it confirmed/);
  assert.deepEqual(messages.filter(({ kind }) => kind === 'complete').map(({ exitCode }) => exitCode), [1]);
});

for (const failure of ['transport aborted unexpectedly', 'unexpected status 404 Not Found']) {
  test(`Codex displays provider failure: ${failure}`, async (t) => {
    t.mock.method(console, 'error', () => {});
    const thrown = new Error(failure);
    thrown.name = 'AbortError';
    const thread = {
      id: 'native-thread',
      async runStreamed() { throw thrown; },
    } as unknown as Thread;
    t.mock.method(Codex.prototype, 'startThread', () => thread);
    const messages: Array<{ kind: string; content?: string; exitCode?: number }> = [];
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'test-model',
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
    };
    await codexRuntime.run('Hello', { cwd: process.cwd() }, {
      isWebSocketWriter: true,
      send: (message) => messages.push(message as typeof messages[number]),
    }, context);
    assert.equal(messages.find(({ kind }) => kind === 'error')?.content, failure);
    assert.deepEqual(messages.filter(({ kind }) => kind === 'complete').map(({ exitCode }) => exitCode), [1]);
  });
}

test('Codex history pages exclude cache reads from session token usage', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devnow-codex-usage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rollout = path.join(directory, 'rollout.jsonl');
  await writeFile(rollout, JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: 899_990, cached_input_tokens: 800_000, output_tokens: 10, total_tokens: 900_000 },
        model_context_window: 475_000,
      },
    },
  }) + '\n');
  t.mock.method(sessionsDb, 'getSessionById', () => ({ jsonl_path: rollout }));

  const provider = new CodexSessionsProvider();
  for (const offset of [0, 1]) {
    const { tokenUsage } = await provider.fetchHistory('app-id', { limit: 1, offset });
    assert.deepEqual(tokenUsage, {
      used: 100_000,
      total: 475_000,
      inputTokens: 99_990,
      outputTokens: 10,
      cacheReadTokens: 800_000,
      breakdown: { input: 99_990, output: 10 },
    });
  }
});

test('Codex answers an inline question and steers the existing app-server turn by default', async (t) => {
  const prior = process.env.DEVNOW_CODEX_STEERING;
  delete process.env.DEVNOW_CODEX_STEERING;
  t.after(() => {
    if (prior === undefined) delete process.env.DEVNOW_CODEX_STEERING;
    else process.env.DEVNOW_CODEX_STEERING = prior;
  });
  const fakeServer = `
    const assert = require('node:assert/strict');
    const readline = require('node:readline');
    const write = (value) => console.log(JSON.stringify(value));
    const notify = (method, value) => write({ method, params: { threadId: 'thread', ...value } });
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params, result } = JSON.parse(line);
      if (method === 'initialize') {
        assert.equal(params.capabilities.experimentalApi, true);
        write({ id, result: {} });
      }
      if (method === 'thread/start') {
        assert.equal(params.sandbox, 'workspace-write');
        assert.equal(params.config['features.default_mode_request_user_input'], true);
        write({ id, result: { thread: { id: 'thread' } } });
      }
      if (method === 'turn/start') {
        write({ id, result: { turn: { id: 'original' } } });
        notify('turn/started', { turn: { id: 'original' } });
        notify('item/completed', { item: {
          type: 'agentMessage', id: 'async-call', delivery: 'async',
          text: 'Which region? Europe or Asia?',
          questions: [{ title: 'Which region?', options: ['Europe', 'Asia'] }],
        } });
        write({ id: 'question-1', method: 'item/tool/requestUserInput', params: {
          threadId: 'thread', turnId: 'original', questions: [
            { id: 'q-1', question: 'Continue?', header: 'Choice', options: [{ label: 'Yes', description: '' }] },
            { id: 'q-2', question: 'Continue?', header: 'Text', options: null, isSecret: true },
          ],
        } });
      }
      if (!method && id === 'question-1') {
        assert.deepEqual(result, { answers: { 'q-1': { answers: ['Yes'] }, 'q-2': { answers: ['Custom'] } } });
      }
      if (method === 'turn/steer') {
        assert.equal(params.expectedTurnId, 'original');
        assert.equal(params.clientUserMessageId, 'steer-1');
        assert.equal(params.input[0].text, 'Keep working');
        write({ id, result: { turnId: 'original' } });
        notify('item/completed', { item: { type: 'userMessage', clientId: 'steer-1', content: params.input } });
        const usage = (totalTokens, cachedInputTokens) => ({ totalTokens, inputTokens: totalTokens - 10, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 });
        notify('thread/tokenUsage/updated', { tokenUsage: { total: usage(900_000, 800_000), last: usage(120_000, 100_000), modelContextWindow: 475_000 } });
        notify('turn/completed', { turn: { id: 'original', status: 'completed' } });
      }
    });`;
  t.mock.method(codexAppServer, 'resolveCommand', () => ({ command: process.execPath, args: ['-e', fakeServer, '--'], env: process.env }));
  const messages: any[] = [];
  let steer: Promise<boolean> | undefined;
  let pendingQuestions: unknown[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };
  await codexRuntime.run('Start', { sessionId: 'app-id', cwd: process.cwd() }, {
    isWebSocketWriter: true,
    send: (message: any) => {
      messages.push(message);
      if (message.kind !== 'permission_request') return;
      pendingQuestions = codexRuntime.permissions.listPending('app-id');
      codexRuntime.permissions.resolve(message.requestId, { allow: true, updatedInput: { answers: [['Yes'], ['Custom']] } });
      steer = codexRuntime.steer('app-id', 'Keep working', { messageId: 'steer-1' });
    },
  }, context);
  assert.equal(await steer, true);
  const question = messages.find(({ kind }) => kind === 'permission_request');
  assert.equal(question?.toolName, 'AskUserQuestion');
  assert.deepEqual(question?.context, { answerFormat: 'label-lists' });
  assert.equal(question?.input.questions[1].secret, true);
  assert.equal(pendingQuestions.length, 1);
  const asyncQuestion = messages.find(({ id }) => id === 'async-call');
  assert.equal(asyncQuestion?.toolName, 'AskUserQuestion');
  assert.deepEqual(asyncQuestion.toolInput, {
    itemId: 'async-call',
    questions: [{ question: 'Which region?', options: [
      { label: 'Europe', description: '' }, { label: 'Asia', description: '' },
    ], index: 0 }],
  });
  assert.ok(messages.some(({ kind }) => kind === 'permission_resolved'));
  assert.deepEqual(codexRuntime.permissions.listPending('app-id'), []);
  assert.ok(messages.some(({ id, kind, role, content }) => id === 'steer-1' && kind === 'text' && role === 'user' && content === 'Keep working'));
  assert.deepEqual(messages.filter(({ kind }) => kind === 'complete').map(({ exitCode }) => exitCode), [0]);
  // Usage leaves out cache reads: 899,990 input - 800,000 cached + 10 output.
  const budget = messages.find(({ text }) => text === 'token_budget')?.tokenBudget;
  assert.deepEqual([budget?.used, budget?.inputTokens, budget?.cacheReadTokens], [100_000, 99_990, 800_000]);
  assert.equal(await codexRuntime.steer('app-id', 'Too late', { messageId: 'steer-2' }), false);
});

test('Codex history restores unanswered async questions outside the current page', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devnow-codex-question-'));
  t.after(() => rm(directory, { recursive: true }));
  const rollout = path.join(directory, 'rollout.jsonl');
  const rows: Array<{ type: string; payload: Record<string, unknown> }> = [
    { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'question-call' } },
    { type: 'event_msg', payload: {
      type: 'item_completed',
      item: { type: 'AgentMessage', id: 'question-call', delivery: 'async', questions: [{ title: 'Type a reply', options: null }] },
    } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'question-call', output: 'accepted' } },
    { type: 'response_item', payload: {
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Other work after the question' }],
    } },
  ];
  const writeRollout = () => writeFile(rollout, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  await writeRollout();
  t.mock.method(sessionsDb, 'getSessionById', () => ({ jsonl_path: rollout }));
  const provider = new CodexSessionsProvider();
  const { messages, pendingCodexQuestions } = await provider.fetchHistory('app-id', { limit: 1 });
  assert.equal(messages[0].content, 'Other work after the question');
  assert.equal(pendingCodexQuestions?.length, 1);
  assert.equal(pendingCodexQuestions[0].toolId, 'question-call');
  assert.equal(pendingCodexQuestions[0].toolName, 'AskUserQuestion');
  assert.deepEqual(pendingCodexQuestions[0].toolInput, {
    itemId: 'question-call', questions: [{ question: 'Type a reply', options: [], index: 0 }],
  });

  const answer = JSON.stringify([{
    questionItemId: JSON.stringify(['request_user_input_async', 'question-call', 0]),
    question: 'Type a reply',
    answer: 'Done',
  }]);
  rows.push({ type: 'event_msg', payload: {
    type: 'user_message', message: `<send_user_message_question_reply>\n${answer}\n</send_user_message_question_reply>`,
  } });
  await writeRollout();
  assert.deepEqual((await provider.fetchHistory('app-id')).pendingCodexQuestions, []);
});
