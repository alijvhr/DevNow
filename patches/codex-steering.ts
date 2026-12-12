import { Readable } from 'node:stream';

import type { AnyRecord } from '@/shared/index.js';
import { withAppServer } from './codex-app-server.client.js';

function appServerInput(input: string | Array<{ type: string; text?: string; path?: string }>) {
  const items = typeof input === 'string' ? [{ type: 'text', text: input }] : input;
  return items.map((item) => item.type === 'local_image'
    ? { type: 'localImage', path: item.path }
    : { type: 'text', text: item.text, text_elements: [] });
}

const sdkItems: Record<string, string> = {
  agentMessage: 'agent_message', commandExecution: 'command_execution', fileChange: 'file_change',
  mcpToolCall: 'mcp_tool_call', webSearch: 'web_search', reasoning: 'reasoning',
};

/** Keeps one app-server connection open from thread start/resume through turn completion. */
export function startSteerableCodexTurn(threadId: string | null, options: AnyRecord, input: Parameters<typeof appServerInput>[0], signal: AbortSignal) {
  const events = new Readable({ objectMode: true, read() {} });
  let steer: ((message: Parameters<typeof appServerInput>[0], messageId: string) => Promise<boolean>) | undefined;
  const emit = (event: AnyRecord) => { events.push(event); };
  const result = withAppServer(async ({ call, onNotification, onExit, onRequest }) => {
    const launched = await call(threadId ? 'thread/resume' : 'thread/start', {
      ...(threadId ? { threadId, excludeTurns: true } : {}),
      cwd: options.workingDirectory,
      model: options.model,
      sandbox: options.sandboxMode,
      approvalPolicy: options.approvalPolicy,
      config: { 'features.default_mode_request_user_input': true },
    }) as AnyRecord;
    const id = launched.thread?.id;
    if (typeof id !== 'string') throw new Error('Codex did not return a thread ID.');
    emit({ type: 'thread.started', thread_id: id });

    let turnId: string | undefined;
    let completed = false;
    let usage: AnyRecord | undefined;
    const sent = new Set<string>();
    const commands = new Map<string, AnyRecord>();
    let complete!: () => void;
    let fail!: (error: Error) => void;
    const terminal = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
    void terminal.catch(() => {});
    const unsubscribeExit = onExit((reason) => fail(new Error(reason)));
    onRequest((method, raw, requestId, reply) => {
      const params = raw as AnyRecord | null;
      if (params?.threadId !== id || completed) return false;
      if (method !== 'item/tool/requestUserInput' && method !== 'mcpServer/elicitation/request') return false;
      emit({ type: 'interactive.request', method, requestId, params, reply });
      return true;
    });
    const unsubscribe = onNotification((method, raw) => {
      const params = raw as AnyRecord | null;
      if (!params || params.threadId !== id || completed) return;
      if (method === 'turn/started') {
        turnId = params.turn?.id;
        emit({ type: 'turn.started' });
      } else if (method === 'turn/completed') {
        completed = true;
        const turn = params.turn;
        emit(turn?.status === 'completed'
          ? { type: 'turn.completed', usage }
          : { type: 'turn.failed', error: { message: turn?.error?.message ?? 'Codex ended the turn early.' } });
        complete();
      } else if (method === 'serverRequest/resolved') {
        emit({ type: 'interactive.resolved', requestId: params.requestId });
      } else if (method === 'thread/tokenUsage/updated' && params.tokenUsage?.total) {
        const total = params.tokenUsage.total;
        usage = { input_tokens: total.inputTokens, output_tokens: total.outputTokens, total_tokens: total.totalTokens, cached_input_tokens: total.cachedInputTokens, model_context_window: params.tokenUsage.modelContextWindow };
      } else if (method === 'turn/plan/updated') {
        emit({ type: 'item.updated', item: { id: `plan-${params.turnId}`, type: 'todo_list', items: params.plan?.map((step: AnyRecord) => ({ text: step.step, completed: step.status === 'completed' })) ?? [] } });
      } else if (method === 'item/commandExecution/outputDelta') {
        const item = commands.get(params.itemId);
        if (item) {
          item.aggregated_output += params.delta;
          emit({ type: 'item.updated', item: { ...item } });
        }
      } else if (method === 'item/started' || method === 'item/completed') {
        const item = params.item;
        if (item?.type === 'userMessage' && method === 'item/completed' && sent.delete(item.clientId)) {
          emit({ type: 'steer.echo', id: item.clientId, text: item.content.filter((entry: AnyRecord) => entry.type === 'text').map((entry: AnyRecord) => entry.text).join('\n') });
        }
        if (!item || !sdkItems[item.type]) return;
        const normalized = {
          ...item, type: sdkItems[item.type], aggregated_output: item.aggregatedOutput ?? '',
          exit_code: item.exitCode, text: item.text ?? item.summary?.join('\n'),
          status: item.status === 'inProgress' ? 'in_progress' : item.status,
        };
        if (item.type === 'commandExecution') {
          if (method === 'item/started') commands.set(item.id, normalized);
          else commands.delete(item.id);
        }
        emit({ type: method.replace('/', '.'), item: normalized });
      }
    });
    steer = async (message, messageId) => {
      if (completed || !turnId || signal.aborted) return false;
      sent.add(messageId);
      try {
        await call('turn/steer', { threadId: id, expectedTurnId: turnId, clientUserMessageId: messageId, input: appServerInput(message) });
        return true;
      } catch {
        sent.delete(messageId);
        return false;
      }
    };
    try {
      const started = await call('turn/start', { threadId: id, input: appServerInput(input), effort: options.modelReasoningEffort }) as AnyRecord;
      turnId ??= started.turn?.id;
      await terminal;
    } finally {
      unsubscribeExit();
      unsubscribe();
      steer = undefined;
    }
  }, signal, true);
  void result.then(() => events.push(null), (error) => events.destroy(error));
  return { events, steer: (message: Parameters<typeof appServerInput>[0], messageId: string) => steer?.(message, messageId) ?? Promise.resolve(false) };
}
