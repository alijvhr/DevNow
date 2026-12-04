import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeRuntime } from '@/modules/providers/list/claude/claude-runtime.provider.js';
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
