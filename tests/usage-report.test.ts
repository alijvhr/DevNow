import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { normalizeClaudeContextUsage } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { estimateCodexContext, parseClaudeTurns, parseCodexTurns } from '@/modules/system/usage-report.routes.js';

const jsonl = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n');
const usage = (input: number, output: number, read = 0, write = 0) =>
  ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write });

test('Claude turns dedupe streamed messages and separate subagents', () => {
  const report = parseClaudeTurns(jsonl(
    { type: 'user', timestamp: 't1', message: { content: 'x'.repeat(100) } },
    { type: 'assistant', message: { id: 'm1', usage: usage(5, 1, 100, 10) } },
    { type: 'assistant', message: { id: 'm1', usage: usage(5, 40, 100, 10) } },
    { type: 'user', message: { content: [{ type: 'tool_result' }] } },
    { type: 'assistant', isSidechain: true, message: { id: 's1', usage: usage(7, 3) } },
    { type: 'assistant', message: { id: 'm2', usage: usage(0, 0) } },
    { type: 'user', isMeta: true, message: { content: 'meta' } },
    { type: 'user', timestamp: 't2', message: { content: [{ type: 'text', text: 'second' }] } },
    { type: 'assistant', message: { id: 'm3', usage: usage(2, 8, 50) } },
  ));
  assert.equal(report.turns.length, 2);
  assert.equal(report.turns[0].prompt.length, 80);
  assert.deepEqual(
    { ...report.turns[0], prompt: '' },
    { n: 1, at: 't1', prompt: '', input: 5, output: 40, cacheRead: 100, cacheWrite: 10, reasoning: 0, requests: 1, subagent: { input: 7, output: 3, requests: 1 } },
  );
  assert.equal(report.turns[1].prompt, 'second');
  assert.deepEqual(report.totals, { input: 7, output: 48, cacheRead: 150, cacheWrite: 10, reasoning: 0, turns: 2, requests: 2, subagentInput: 7, subagentOutput: 3 });
});

test('Codex turns count distinct token snapshots per request', () => {
  const count = (input: number, cached: number, output: number, reasoning: number, total: number) => ({
    type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: total }, model_context_window: 1000,
      last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning },
    } },
  });
  const parsed = parseCodexTurns(jsonl(
    { type: 'session_meta', payload: { cwd: '/work' } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'hello' } },
    count(100, 60, 30, 10, 130), count(100, 60, 30, 10, 130), count(150, 100, 20, 0, 300),
    { type: 'event_msg', payload: { type: 'task_started' } },
    count(200, 150, 5, 0, 505),
  ));
  assert.deepEqual(parsed.turns.map(({ prompt, input, cacheRead, output, reasoning, requests }) => ({ prompt, input, cacheRead, output, reasoning, requests })), [
    { prompt: 'hello', input: 90, cacheRead: 160, output: 40, reasoning: 10, requests: 2 },
    { prompt: '', input: 50, cacheRead: 150, output: 5, reasoning: 0, requests: 1 },
  ]);
  assert.equal(parsed.firstRequestInput, 100);
  assert.equal(parsed.contextWindow, 1000);
  assert.equal(parsed.cwd, '/work');
});

test('Codex context estimate reads AGENTS files and skills', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'usage-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  const nested = path.join(repo, 'pkg');
  await mkdir(path.join(repo, '.git'), { recursive: true });
  await mkdir(path.join(home, '.codex', 'skills', 'demo'), { recursive: true });
  await mkdir(nested, { recursive: true });
  await writeFile(path.join(home, '.codex', 'AGENTS.md'), 'a'.repeat(40));
  await writeFile(path.join(repo, 'AGENTS.md'), 'b'.repeat(8));
  await writeFile(path.join(repo, 'AGENTS.override.md'), 'c'.repeat(16));
  await writeFile(path.join(nested, 'AGENTS.md'), 'd'.repeat(4));
  await writeFile(path.join(home, '.codex', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: twelve char\n---\nbody ignored');
  const context = await estimateCodexContext(nested, 100, home);
  assert.deepEqual(context.memoryFiles.map(({ type, tokens }) => [type, tokens]), [['Global', 10], ['Project', 4], ['Project', 1]]);
  assert.equal(context.memoryFiles[1].path, path.join(repo, 'AGENTS.override.md'));
  assert.deepEqual(context.skills.map(({ name }) => name), ['demo']);
  const [memory, skills, prompt] = context.categories.map(({ tokens }) => tokens);
  assert.equal(memory, 15);
  assert.equal(prompt, 100 - 15 - skills);
  assert.equal(context.source, 'estimate');
});

test('Claude context normalization groups skills and agents by plugin', () => {
  const context = normalizeClaudeContextUsage({
    totalTokens: 50, rawMaxTokens: 1000, model: 'm',
    categories: [{ id: 'free_space', name: 'Free space', tokens: 950, kind: 'free' }, { name: 'Messages', tokens: 5, kind: 'used' }],
    memoryFiles: [{ path: '/a/CLAUDE.md', type: 'User', tokens: 9 }],
    mcpTools: [{ name: 'tool', serverName: 'srv', tokens: 3 }],
    agents: [{ agentType: 'rev', source: 'plugin', pluginId: 'ecc@market', tokens: 10 }, { agentType: 'own', source: 'user', tokens: 4 }],
    skills: { skillFrontmatter: [{ name: 's', source: 'plugin', pluginName: 'ecc', tokens: 20 }, { name: 't', source: 'plugin', pluginId: 'other@x', tokens: 1 }] },
  }, 'sdk-full');
  assert.deepEqual(context.plugins, [{ name: 'ecc', tokens: 30 }, { name: 'other', tokens: 1 }]);
  assert.equal(context.categories[1].id, 'Messages');
  assert.deepEqual([context.total, context.max, context.mcpTools[0].server, context.agents[1].plugin], [50, 1000, 'srv', null]);
});
