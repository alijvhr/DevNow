import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import { sessionsDb } from '@/modules/database/index.js';
import {
  countClaudeContext, getClaudeContextUsage, type ClaudeContextUsage,
} from '../providers/list/claude/claude-runtime.provider.js';

type Rec = Record<string, any>;
type Subagent = { input: number; output: number; requests: number };
export type UsageTurn = {
  n: number; at: string | null; prompt: string;
  input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; requests: number;
  subagent: Subagent;
};
export type Estimate = Omit<ClaudeContextUsage, 'source'> & { source: 'estimate' };
export type UsageReport = {
  provider: 'claude' | 'codex'; estimated: boolean;
  totals: Omit<UsageTurn, 'n' | 'at' | 'prompt' | 'subagent'> & { turns: number; subagentInput: number; subagentOutput: number };
  turns: UsageTurn[];
  context: ClaudeContextUsage | Estimate | null;
  contextHint: string | null;
};

const num = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const newTurn = (n: number, at: string | null, prompt: string): UsageTurn => ({
  n, at, prompt: prompt.slice(0, 80), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 0,
  subagent: { input: 0, output: 0, requests: 0 },
});
const rows = (text: string) => text.split('\n').flatMap((line) => {
  try { return line.trim() ? [JSON.parse(line) as Rec] : []; } catch { return []; }
});

function totalsOf(turns: UsageTurn[]): UsageReport['totals'] {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, turns: turns.length, requests: 0, subagentInput: 0, subagentOutput: 0 };
  for (const turn of turns) {
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'requests'] as const) totals[key] += turn[key];
    totals.subagentInput += turn.subagent.input;
    totals.subagentOutput += turn.subagent.output;
  }
  return totals;
}

const promptText = (content: unknown) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.find((block) => block?.type === 'text')?.text ?? '' : '');

/**
 * A real user row opens a turn; assistant usage is counted once per `message.id` (a streamed
 * message repeats its row, the last one holds the final output). Sidechain rows are subagent
 * work. Subagent transcripts stored in separate files are not read.
 */
export function parseClaudeTurns(text: string): UsageReport {
  const turns: UsageTurn[] = [];
  const seen = new Map<string, { turn: UsageTurn; usage: Rec; side: boolean }>();
  let anonymous = 0;
  for (const row of rows(text)) {
    const content = row.message?.content;
    if (row.type === 'user' && !row.isSidechain && !row.isMeta && !row.isCompactSummary
      && !(Array.isArray(content) && content.length && content.every((block) => block?.type === 'tool_result'))) {
      turns.push(newTurn(turns.length + 1, row.timestamp ?? null, promptText(content)));
    } else if (row.type === 'assistant' && row.message?.usage) {
      const usage = row.message.usage;
      if (!num(usage.input_tokens) && !num(usage.output_tokens) && !num(usage.cache_read_input_tokens)
        && !num(usage.cache_creation_input_tokens)) continue; // <synthetic> rows
      if (!turns.length) turns.push(newTurn(1, row.timestamp ?? null, ''));
      const key = row.message.id ?? `row-${anonymous++}`;
      seen.set(key, { turn: seen.get(key)?.turn ?? turns[turns.length - 1], usage, side: row.isSidechain === true });
    }
  }
  for (const { turn, usage, side } of seen.values()) {
    if (side) {
      turn.subagent.input += num(usage.input_tokens);
      turn.subagent.output += num(usage.output_tokens);
      turn.subagent.requests += 1;
      continue;
    }
    turn.input += num(usage.input_tokens);
    turn.output += num(usage.output_tokens);
    turn.cacheRead += num(usage.cache_read_input_tokens);
    turn.cacheWrite += num(usage.cache_creation_input_tokens);
    turn.requests += 1;
  }
  return { provider: 'claude', estimated: false, totals: totalsOf(turns), turns, context: null, contextHint: null };
}

/** `task_started` opens a turn; each distinct `token_count` snapshot's `last_token_usage` is one request. */
export function parseCodexTurns(text: string) {
  const turns: UsageTurn[] = [];
  let firstRequestInput = 0;
  let contextWindow = 0;
  let model: string | null = null;
  let cwd: string | null = null;
  let previous = '';
  const current = (at: string | null) => turns[turns.length - 1] ?? (turns.push(newTurn(1, at, '')), turns[0]);
  for (const row of rows(text)) {
    const payload = row.payload ?? {};
    if (row.type === 'session_meta') cwd ??= payload.cwd ?? null;
    else if (row.type === 'turn_context') model = payload.model ?? model;
    else if (row.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      // Rollouts without user_message events keep the prompt only here; skip injected <context> blocks.
      const prompt = String(payload.content?.find((block: Rec) => block?.type === 'input_text' && !/^(<|# AGENTS.md)/.test(block.text.trimStart()))?.text ?? '');
      const turn = current(row.timestamp ?? null);
      if (prompt && !turn.prompt) turn.prompt = prompt.slice(0, 80);
    } else if (row.type !== 'event_msg') continue;
    else if (payload.type === 'task_started') turns.push(newTurn(turns.length + 1, row.timestamp ?? null, ''));
    else if (payload.type === 'user_message') {
      const turn = current(row.timestamp ?? null);
      if (!turn.prompt) turn.prompt = String(payload.message ?? '').slice(0, 80);
    } else if (payload.type === 'token_count' && payload.info?.last_token_usage) {
      const snapshot = JSON.stringify(payload.info.total_token_usage);
      if (snapshot === previous) continue; // repeated snapshot, not a new request
      previous = snapshot;
      const last = payload.info.last_token_usage;
      const turn = current(row.timestamp ?? null);
      const cached = num(last.cached_input_tokens);
      const reasoning = num(last.reasoning_output_tokens);
      firstRequestInput ||= num(last.input_tokens);
      contextWindow ||= num(payload.info.model_context_window);
      turn.input += Math.max(0, num(last.input_tokens) - cached);
      turn.cacheRead += cached;
      turn.reasoning += reasoning;
      turn.output += Math.max(0, num(last.output_tokens) - reasoning); // Codex output_tokens includes reasoning
      turn.requests += 1;
    }
  }
  return { turns, firstRequestInput, contextWindow, model, cwd };
}

const tokens = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);
const readIfFile = (file: string) => fs.readFile(file, 'utf8').catch(() => null);

async function firstInstruction(dir: string) {
  for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
    const file = path.join(dir, name);
    const text = await readIfFile(file);
    if (text?.trim()) return { path: file, text };
  }
  return null;
}

/** name + description of every SKILL.md under `dir` (what Codex puts in the prompt). */
async function skillsUnder(dir: string, source: string, plugin: string | null, depth = 4): Promise<ClaudeContextUsage['skills']> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const found: ClaudeContextUsage['skills'] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && depth > 0) found.push(...await skillsUnder(full, source, plugin, depth - 1));
    else if (entry.name === 'SKILL.md') {
      const front = (await readIfFile(full))?.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
      const name = front?.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '');
      const description = front?.match(/^description:\s*([\s\S]*?)(?=^\S|$(?![\r\n]))/m)?.[1] ?? '';
      if (name) found.push({ name, source, plugin, tokens: tokens(name + description) });
    }
  }
  return found;
}

/**
 * Codex records no breakdown, so the startup prompt is estimated from files at ~4 bytes per token:
 * AGENTS files, skill frontmatter and enabled plugin skills; the rest of the first request is system prompt.
 */
export async function estimateCodexContext(cwd: string | null, firstRequestInput: number, home = os.homedir()): Promise<Estimate> {
  let root = cwd;
  while (root && !existsSync(path.join(root, '.git')) && path.dirname(root) !== root) root = path.dirname(root);
  if (root && !existsSync(path.join(root, '.git'))) root = null;
  const dirs: string[] = [];
  for (let dir = cwd; dir && root; dir = path.dirname(dir)) {
    dirs.unshift(dir);
    if (dir === root) break;
  }
  if (!root && cwd) dirs.push(cwd);
  const memory = [{ type: 'Global', file: await firstInstruction(path.join(home, '.codex')) },
    ...await Promise.all(dirs.map(async (dir) => ({ type: 'Project', file: await firstInstruction(dir) })))]
    .flatMap(({ type, file }) => (file ? [{ path: file.path, type, tokens: tokens(file.text) }] : []));

  const skills = [
    ...await skillsUnder(path.join(home, '.codex', 'skills'), 'user', null),
    ...await skillsUnder(path.join(home, '.agents', 'skills'), 'user', null),
    ...(root ? [...await skillsUnder(path.join(root, '.codex', 'skills'), 'project', null),
      ...await skillsUnder(path.join(root, '.agents', 'skills'), 'project', null)] : []),
  ];
  const config = await readIfFile(path.join(home, '.codex', 'config.toml')) ?? '';
  const enabled = [...config.matchAll(/^\[plugins\."([^"@]+)@([^"]+)"\]\s*\n(?:[^\[]*?\n)?enabled\s*=\s*true/gm)];
  const plugins: Estimate['plugins'] = [];
  for (const [, name, market] of enabled) {
    const base = path.join(home, '.codex', 'plugins', 'cache', market, name);
    const version = (await fs.readdir(base).catch(() => [] as string[])).sort().pop();
    const own = version ? await skillsUnder(path.join(base, version, 'skills'), 'plugin', name) : [];
    skills.push(...own);
    plugins.push({ name, tokens: own.reduce((sum, skill) => sum + skill.tokens, 0) });
  }
  const sum = (list: { tokens: number }[]) => list.reduce((total, item) => total + item.tokens, 0);
  const memoryTokens = sum(memory);
  const skillTokens = sum(skills);
  return {
    source: 'estimate', model: null, total: firstRequestInput, max: 0,
    categories: [
      { id: 'memory_files', name: 'Memory files', tokens: memoryTokens, kind: 'used' },
      { id: 'skills', name: 'Skills', tokens: skillTokens, kind: 'used' },
      { id: 'system_prompt', name: 'System prompt', tokens: Math.max(0, firstRequestInput - memoryTokens - skillTokens), kind: 'used' },
    ],
    memoryFiles: memory, skills, agents: [], mcpTools: [], plugins,
  };
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function findCodexFile(dir: string, id: string): Promise<string | null> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await findCodexFile(full, id);
      if (nested) return nested;
    } else if (entry.name.includes(id) && entry.name.endsWith('.jsonl')) return full;
  }
  return null;
}

function lookup(sessionId: string) {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session) throw new HttpError(404, 'Session not found.');
  if (session.provider !== 'claude' && session.provider !== 'codex') {
    throw new HttpError(400, 'Usage reports support Claude and Codex sessions only.');
  }
  return { session, providerSessionId: session.provider_session_id || sessionId };
}

async function transcript({ session, providerSessionId }: ReturnType<typeof lookup>) {
  const home = os.homedir();
  let file = session.jsonl_path && existsSync(session.jsonl_path) ? session.jsonl_path : null;
  if (session.provider === 'codex') file ??= await findCodexFile(path.join(home, '.codex', 'sessions'), providerSessionId);
  else if (!file && session.project_path) {
    file = path.join(home, '.claude', 'projects', session.project_path.replace(/[^a-zA-Z0-9-]/g, '-'), `${providerSessionId}.jsonl`);
  }
  const text = file ? await readIfFile(file) : null;
  if (text === null) throw new HttpError(404, 'Session transcript not found.');
  return text;
}

async function buildReport(sessionId: string): Promise<UsageReport> {
  const found = lookup(sessionId);
  const text = await transcript(found);
  if (found.session.provider === 'claude') {
    const report = parseClaudeTurns(text);
    report.context = getClaudeContextUsage(found.providerSessionId);
    report.contextHint = report.context ? null : 'Send a message or recount to see the startup breakdown.';
    return report;
  }
  const { turns, firstRequestInput, contextWindow, model, cwd } = parseCodexTurns(text);
  const context = await estimateCodexContext(found.session.project_path || cwd, firstRequestInput);
  context.max = contextWindow;
  context.model = model;
  return { provider: 'codex', estimated: true, totals: totalsOf(turns), turns, context: firstRequestInput ? context : null, contextHint: null };
}

/** Per-session token report, under /api/system/usage-report. */
export function createUsageReportRouter(): express.Router {
  const router = express.Router();
  const fail = (response: express.Response, error: unknown) => {
    if (error instanceof HttpError) response.status(error.status).json({ error: error.message });
    else response.status(500).json({ error: error instanceof Error ? error.message : 'Could not build the usage report.' });
  };
  router.get('/:sessionId', async (request, response) => {
    try {
      response.json(await buildReport(request.params.sessionId));
    } catch (error) {
      fail(response, error);
    }
  });
  router.post('/:sessionId/recount', async (request, response) => {
    try {
      const found = lookup(request.params.sessionId);
      if (found.session.provider !== 'claude') throw new HttpError(400, 'Only Claude sessions can be recounted.');
      try {
        await countClaudeContext(found.providerSessionId, request.params.sessionId);
      } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : 'Recount failed.');
      }
      response.json(await buildReport(request.params.sessionId));
    } catch (error) {
      fail(response, error);
    }
  });
  return router;
}
