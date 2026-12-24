import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CLAUDE_PREDEFINED_MODELS,
  ClaudeProviderModels,
  buildClaudeModelsDefinition,
} from '../runtime/dist-server/server/modules/providers/list/claude/claude-models.provider.js';

const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
const catalog = [
  { value: 'default', displayName: 'Default (recommended)', description: 'Recommended', supportedEffortLevels: levels },
  { value: 'claude-nova-6', displayName: 'Nova 6', description: 'Released after this build', supportedEffortLevels: levels },
  { value: 'haiku', displayName: 'Haiku 5.5', description: 'Fast', resolvedModel: 'claude-haiku-5-5', supportedEffortLevels: levels },
  { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'No effort' },
];

test('Claude models come from the installed CLI and keep the unlisted aliases', () => {
  const definition = buildClaudeModelsDefinition(catalog);
  const values = definition.OPTIONS.map(({ value }) => value);
  assert.deepEqual(values.slice(0, 4), ['default', 'claude-nova-6', 'haiku', 'claude-haiku-4-5-20251001']);
  for (const alias of ['best', 'opusplan', 'opus[1m]', 'sonnet[1m]']) assert.ok(values.includes(alias), alias);
  assert.ok(!values.includes('claude-sonnet-4-6'), 'pinned versions the CLI no longer lists are dropped');
  assert.equal(definition.DEFAULT, 'default');

  const effort = (value) => definition.OPTIONS.find((option) => option.value === value).effort;
  assert.ok(effort('claude-nova-6').values.some(({ value }) => value === 'ultracode'));
  assert.equal(effort('claude-nova-6').default, 'high');
  assert.ok(!effort('haiku').values.some(({ value }) => value === 'ultracode'));
  assert.equal(effort('haiku').default, 'medium', 'a known model keeps its Claude Code default');
  assert.equal(effort('claude-haiku-4-5-20251001'), undefined);
  assert.equal(buildClaudeModelsDefinition([]), CLAUDE_PREDEFINED_MODELS);
});

test('Claude model discovery is shared, cached, and retried after a failure', async () => {
  let calls = 0;
  const provider = new ClaudeProviderModels(async () => {
    calls += 1;
    if (calls === 1) throw new Error('offline');
    return buildClaudeModelsDefinition(catalog);
  });
  const [first, concurrent] = await Promise.all([provider.getSupportedModels(), provider.getSupportedModels()]);
  assert.equal(calls, 1);
  assert.strictEqual(concurrent, first);
  assert.equal(first, CLAUDE_PREDEFINED_MODELS);
  const second = await provider.getSupportedModels();
  assert.equal(calls, 2);
  assert.ok(second.OPTIONS.some(({ value }) => value === 'claude-nova-6'));
  assert.strictEqual(await provider.getSupportedModels(), second);
  assert.equal(calls, 2);
});

test('a stale Claude catalog is served while the refresh runs', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  let release;
  let calls = 0;
  const provider = new ClaudeProviderModels(() => {
    calls += 1;
    return calls === 1 ? Promise.resolve(buildClaudeModelsDefinition(catalog)) : new Promise((resolve) => { release = resolve; });
  });
  const first = await provider.getSupportedModels();
  t.mock.timers.tick(61_000);
  assert.strictEqual(await provider.getSupportedModels(), first, 'the expired catalog answers at once');
  assert.equal(calls, 2);
  const fresh = buildClaudeModelsDefinition(catalog.slice(0, 1));
  release(fresh);
  assert.strictEqual(await provider.getSupportedModels(), fresh);
});
