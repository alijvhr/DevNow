/**
 * OpenAI Codex SDK Integration
 * =============================
 *
 * This module provides integration with the OpenAI Codex SDK for non-interactive
 * chat sessions. It mirrors the Claude runtime adapter for consistency.
 *
 * ## Usage
 *
 * - codexRuntime.run(command, options, writer, context) - Execute a streamed prompt
 * - codexRuntime.abort(sessionId) - Cancel an active session
 */

import { randomUUID } from 'node:crypto';

import { Codex } from '@openai/codex-sdk';
import type { ModelReasoningEffort, Thread, ThreadOptions } from '@openai/codex-sdk';

import {
  appendFilesInputTag,
  buildCodexInputItems,
  normalizeImageDescriptors,
  createCompleteMessage,
  createNormalizedMessage,
} from '@/shared/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/index.js';
// Not re-exported through the `@/shared/index.js` barrel yet (same seam the
// Claude side-question provider already uses), so imported directly.
import type { ProviderPermissionDecision, SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from '@/shared/types.js';

import { codexAppServer } from './codex-app-server.client.js';
import { startSteerableCodexTurn } from './codex-steering.js';
import { readCodexAsyncQuestions } from './codex-async-questions.js';
import { createCodexProcessEnv, resolveCodexCli } from './codex-cli.js';

type ActiveCodexSession = {
  steer?: ReturnType<typeof startSteerableCodexTurn>['steer'];
  workingDirectory: string;
  status: 'running' | 'aborted' | 'completed';
  abortController: AbortController;
  startedAt: string;
};

const activeCodexSessions = new Map<string, ActiveCodexSession>();
const pendingCodexPrompts = new Map<string, {
  requestId: string;
  sessionId: string | null;
  toolName: string;
  input: AnyRecord;
  context?: AnyRecord;
  receivedAt: Date;
  answer: (decision: ProviderPermissionDecision) => void;
}>();

function codexPrompt(method: string, params: AnyRecord) {
  if (method === 'item/tool/requestUserInput') {
    const questions = Array.isArray(params.questions) ? params.questions : [];
    return {
      toolName: 'AskUserQuestion',
      input: { questions: questions.map(({ question, header, options, isSecret }: AnyRecord) => ({
        question, header, options: options ?? [], secret: isSecret === true,
      })) },
      context: { answerFormat: 'label-lists' },
      response: ({ allow, updatedInput }: ProviderPermissionDecision) => {
        const labels = (updatedInput as AnyRecord | undefined)?.answers;
        const answers = allow && Array.isArray(labels) ? questions.flatMap(({ id }: AnyRecord, index) => {
          const values = labels[index];
          return Array.isArray(values) && values.every((value) => typeof value === 'string') && values.length
            ? [[id, { answers: values }]]
            : [];
        }) : [];
        return { answers: Object.fromEntries(answers) };
      },
    };
  }
  if (params.mode !== 'form' && params.mode !== 'url') return null;
  return {
    toolName: 'McpElicitation',
    input: params,
    response: ({ allow, updatedInput }: ProviderPermissionDecision) => allow
      ? { action: 'accept', content: (updatedInput as AnyRecord | undefined)?.content ?? null }
      : { action: 'decline' },
  };
}


// Codex CLI requires non-whitespace stdin even when --image arguments are
// present, so attachment-only turns need a small text instruction.
const CODEX_IMAGE_ONLY_PROMPT = 'Please analyze the attached image(s).';

/**
 * Item types whose in-flight updates are worth showing. These are the ones a
 * user waits on — a shell command's output, an MCP call, and the running plan.
 */
const PROGRESSIVE_CODEX_ITEM_TYPES = new Set(['command_execution', 'mcp_tool_call', 'todo_list']);

function readUsageNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function extractCodexTokenBudget(event: AnyRecord) {
  const info = event?.info || event?.payload?.info || event?.usage?.info;
  const usage = info?.total_token_usage || event?.usage?.total_token_usage || event?.usage;
  if (!usage || typeof usage !== 'object') {
    return null;
  }

  // Every model call re-reads the cached context and Codex counts it as input again,
  // so usage leaves cache reads out, as Anthropic's input_tokens does for Claude.
  const cacheReadTokens = readUsageNumber(usage.cached_input_tokens);
  const inputTokens = Math.max(0, readUsageNumber(usage.input_tokens) - cacheReadTokens);
  const outputTokens = readUsageNumber(usage.output_tokens);

  return {
    used: inputTokens + outputTokens,
    total: readUsageNumber(info?.model_context_window || event?.usage?.model_context_window) || 200000,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * Transform Codex SDK event to WebSocket message format
 * @param {object} event - SDK event
 * @returns {object} - Transformed event for WebSocket
 */
function transformCodexEvent(event: AnyRecord): AnyRecord {
  // Map SDK event types to a consistent format
  switch (event.type) {
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      const item = event.item;
      if (!item) {
        return { type: event.type, item: null };
      }

      // `itemId` is the SDK's stable per-item id. Carrying it through means an
      // in-progress row and its later completion normalize to the same message
      // id, so the client updates one transcript entry instead of appending a
      // new one for every progress tick.
      switch (item.type) {
        case 'agent_message':
          return {
            type: 'item',
            itemType: 'agent_message',
            itemId: item.id,
            message: {
              role: 'assistant',
              content: item.text
            }
          };

        case 'reasoning':
          return {
            type: 'item',
            itemType: 'reasoning',
            itemId: item.id,
            message: {
              role: 'assistant',
              content: item.text,
              isReasoning: true
            }
          };

        case 'command_execution':
          return {
            type: 'item',
            itemType: 'command_execution',
            itemId: item.id,
            command: item.command,
            output: item.aggregated_output,
            exitCode: item.exit_code,
            status: item.status
          };

        case 'file_change':
          return {
            type: 'item',
            itemType: 'file_change',
            itemId: item.id,
            changes: item.changes,
            status: item.status
          };

        case 'mcp_tool_call':
          return {
            type: 'item',
            itemType: 'mcp_tool_call',
            itemId: item.id,
            server: item.server,
            tool: item.tool,
            arguments: item.arguments,
            result: item.result,
            error: item.error,
            status: item.status
          };

        case 'web_search':
          return {
            type: 'item',
            itemType: 'web_search',
            itemId: item.id,
            query: item.query
          };

        case 'todo_list':
          return {
            type: 'item',
            itemType: 'todo_list',
            itemId: item.id,
            items: item.items
          };

        case 'error':
          return {
            type: 'item',
            itemType: 'error',
            itemId: item.id,
            message: {
              role: 'error',
              content: item.message
            }
          };

        default:
          return {
            type: 'item',
            itemType: item.type,
            itemId: item.id,
            item: item
          };
      }

    case 'turn.started':
      return {
        type: 'turn_started'
      };

    case 'turn.completed':
      return {
        type: 'turn_complete',
        usage: event.usage
      };

    case 'turn.failed':
      return {
        type: 'turn_failed',
        error: event.error
      };

    case 'thread.started':
      return {
        type: 'thread_started',
        threadId: event.thread_id || event.id
      };

    case 'error':
      return {
        type: 'error',
        message: event.message
      };

    default:
      return {
        type: event.type,
        data: event
      };
  }
}

/**
 * Map permission mode to Codex SDK options
 * @param {string} permissionMode - 'default', 'acceptEdits', or 'bypassPermissions'
 * @returns {object} - { sandboxMode, approvalPolicy }
 */
function mapPermissionModeToCodexOptions(permissionMode: string): Pick<ThreadOptions, 'sandboxMode' | 'approvalPolicy'> {
  switch (permissionMode) {
    case 'acceptEdits':
      return {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'never'
      };
    case 'bypassPermissions':
      return {
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never'
      };
    case 'default':
    default:
      return {
        sandboxMode: 'workspace-write',
        // Current Codex CLI versions reject the retired `untrusted` policy.
        // Keep sandboxing enabled; exec cannot grant interactive approval requests.
        approvalPolicy: 'on-request'
      };
  }
}

/**
 * Execute a Codex query with streaming
 * @param {string} command - The prompt to send
 * @param {object} options - Options including cwd, sessionId, model, permissionMode
 * @param {WebSocket|object} ws - WebSocket connection or response writer
 */
async function queryCodex(
  command: string,
  options: AnyRecord = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
) {
  const {
    sessionId,
    sessionSummary,
    cwd,
    projectPath,
    model,
    effort,
    images,
    files,
    permissionMode = 'default'
  } = options;

  // Callers pass the stable app session id; the SDK resumes threads with the
  // provider-native id recorded on the session row.
  const providerSessionId = context.resolveProviderSessionId(sessionId);

  const resolvedModel = await context.resolveResumeModel(sessionId, model);

  const workingDirectory = cwd || projectPath || process.cwd();
  const { sandboxMode, approvalPolicy } = mapPermissionModeToCodexOptions(permissionMode);
  const catalog = await context.getProviderModels();
  const selectedModel = catalog.OPTIONS.find((option) => option.value === resolvedModel) || null;
  const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
  const resolvedEffort = typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort as ModelReasoningEffort
    : undefined;

  let thread: Thread | undefined;
  let nativeTurn: ReturnType<typeof startSteerableCodexTurn> | undefined;
  // Provider-native thread id (starts as the resume id, or is captured from
  // the stream for brand-new sessions).
  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = false;
  // A user abort ends the run on one of two paths (the loop breaks, or the SDK
  // throws its AbortError); either way it is reported as a cancellation.
  const notifyCodexRunAborted = () => {
    notifyRunStopped({
      userId: ws?.userId || null,
      provider: 'codex',
      sessionId: sessionId || capturedSessionId || null,
      sessionName: sessionSummary,
      stopReason: 'aborted'
    });
  };
  let terminalFailure: { message: string } | null = null;
  let turnCompleted = false;
  // Codex surfaces API failures as streamed error items/turn.failed events, and
  // then the SDK also throws "Codex Exec exited with code N: <stderr>" once the
  // process dies. Showing both means the rendered error is followed by a raw
  // stderr dump of unrelated CLI log lines, so the thrown wrapper is dropped
  // when the stream already reported the failure.
  let errorSurfaced = false;
  const abortController = new AbortController();
  // Session-map key: the app session id when the caller supplied one, else
  // the provider-native thread id once captured (legacy/direct API callers).
  const sessionKey = () => sessionId || capturedSessionId || null;
  const interactiveRequests = new Map<number | string, (reason?: string) => void>();

  const showCodexPrompt = (event: AnyRecord) => {
    const { method, params, reply, requestId: rpcId } = event;
    const prompt = codexPrompt(method, params);
    if (!prompt) {
      reply({ action: 'decline' });
      return;
    }
    const requestId = randomUUID();
    const settle = (reason?: string) => {
      clearTimeout(timer);
      interactiveRequests.delete(rpcId);
      pendingCodexPrompts.delete(requestId);
      sendMessage(ws, createNormalizedMessage({
        kind: reason ? 'permission_cancelled' : 'permission_resolved',
        requestId, sessionId: sessionKey(), provider: 'codex', ...(reason ? { reason } : {}),
      }));
    };
    const timer = setTimeout(() => {
      settle('timeout');
      reply(prompt.response({ allow: false }));
    }, 5 * 60_000);
    timer.unref();
    interactiveRequests.set(rpcId, settle);
    const { toolName, input, context } = prompt;
    pendingCodexPrompts.set(requestId, {
      requestId, sessionId: sessionKey(), toolName, input, context, receivedAt: new Date(),
      answer: (decision) => {
        settle();
        reply(prompt.response(decision));
      },
    });
    sendMessage(ws, createNormalizedMessage({ kind: 'permission_request', requestId, toolName, input, context, sessionId: sessionKey(), provider: 'codex' }));
  };

  try {
    const threadOptions: ThreadOptions = {
      workingDirectory, skipGitRepoCheck: true, sandboxMode, approvalPolicy,
      model: resolvedModel, modelReasoningEffort: resolvedEffort,
    };
    if (process.env.DEVNOW_CODEX_STEERING === '0') {
      const cli = resolveCodexCli();
      const codex = cli?.source === 'user'
        ? new Codex({ codexPathOverride: cli.executablePath, env: createCodexProcessEnv(cli) })
        : new Codex();
      thread = providerSessionId
        ? codex.resumeThread(providerSessionId, threadOptions)
        : codex.startThread(threadOptions);
    }

    const registerSession = (id: string | null) => {
      if (!id) {
        return;
      }
      activeCodexSessions.set(id, {
        steer: nativeTurn?.steer,
        workingDirectory,
        status: 'running',
        abortController,
        startedAt: new Date().toISOString()
      });
    };

    // Execute with streaming. Turns with image attachments send structured
    // input items so Codex reads the images from their local asset paths.
    const promptWithFiles = appendFilesInputTag(command, files);
    const normalizedImages = normalizeImageDescriptors(images);
    const promptWithImageFallback = !promptWithFiles.trim() && normalizedImages.length > 0
      ? CODEX_IMAGE_ONLY_PROMPT
      : promptWithFiles;
    const turnInput = normalizedImages.length > 0
      ? buildCodexInputItems(promptWithImageFallback, normalizedImages, workingDirectory)
      : promptWithFiles;
    if (!thread) nativeTurn = startSteerableCodexTurn(providerSessionId, threadOptions, turnInput, abortController.signal);
    registerSession(sessionKey());
    const streamedTurn = nativeTurn ?? await thread!.runStreamed(turnInput, { signal: abortController.signal });

    for await (const event of streamedTurn.events) {
      // Capture thread/session id lazily from the stream (Codex emits this asynchronously).
      if (event.type === 'thread.started') {
        const discoveredSessionId = event.thread_id || null;
        if (discoveredSessionId && !capturedSessionId) {
          capturedSessionId = discoveredSessionId;
          registerSession(sessionKey());

          if (ws.setSessionId && typeof ws.setSessionId === 'function') {
            ws.setSessionId(capturedSessionId);
          }

          if (!providerSessionId && !sessionCreatedSent) {
            sessionCreatedSent = true;
            sendMessage(ws, createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: 'codex' }));
          }
        }
      }

      // Check if session was aborted
      if (abortController.signal.aborted) {
        break;
      }
      if (sessionKey()) {
        const session = activeCodexSessions.get(sessionKey() || '');
        if (session?.status === 'aborted') {
          break;
        }
      }

      // Progress events used to be dropped, so a long shell command or a
      // growing plan showed nothing until it finished. They are forwarded now;
      // every item carries a stable id, so the client replaces the row it
      // already has rather than stacking a new one per tick. Text items are
      // still skipped mid-flight because assistant prose arrives through the
      // separate streaming path.
      if (
        (event.type === 'item.started' || event.type === 'item.updated')
        && !PROGRESSIVE_CODEX_ITEM_TYPES.has(event.item?.type)
      ) {
        continue;
      }

      if (event.type === 'interactive.request') {
        showCodexPrompt(event);
        continue;
      }
      if (event.type === 'interactive.resolved') {
        interactiveRequests.get(event.requestId)?.('resolved');
        continue;
      }
      if (event.type === 'steer.echo') {
        sendMessage(ws, createNormalizedMessage({ id: event.id, kind: 'text', role: 'user', content: event.text, sessionId: capturedSessionId || sessionId || null, provider: 'codex' }));
        continue;
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
        const input = readCodexAsyncQuestions(event.item);
        if (input) {
          sendMessage(ws, createNormalizedMessage({
            id: input.itemId, sessionId: sessionKey(), provider: 'codex', kind: 'tool_use',
            toolId: input.itemId, toolName: 'AskUserQuestion', toolInput: input, status: 'completed',
          }));
          continue;
        }
      }
      const transformed = transformCodexEvent(event);
      // Normalize the transformed event into NormalizedMessage(s) via adapter
      const normalizedMsgs = event.type === 'turn.completed' ? [] : context.normalizeMessage(transformed, capturedSessionId || sessionId || null);
      for (const msg of normalizedMsgs) {
        sendMessage(ws, msg);
      }
      errorSurfaced ||= normalizedMsgs.some((message) => message.kind === 'error');

      if (event.type === 'turn.failed' && !terminalFailure) {
        terminalFailure = event.error || new Error('Turn failed');
        if (!errorSurfaced) {
          sendMessage(ws, createNormalizedMessage({ kind: 'error', content: terminalFailure.message, sessionId: capturedSessionId || sessionId || null, provider: 'codex' }));
          errorSurfaced = true;
        }
        // Notifications are app-facing, so they carry the app session id.
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          error: terminalFailure
        });
      }

      // Extract and send token usage if available (normalized to match Claude format)
      if (event.type === 'turn.completed') {
        turnCompleted = true;
        const tokenBudget = extractCodexTokenBudget(event);
        if (tokenBudget) {
          sendMessage(ws, createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget, sessionId: capturedSessionId || sessionId || null, provider: 'codex' }));
        }
      }
    }

    // Send the terminal completion event — skipped for aborted runs, whose
    // terminal `complete` (aborted: true) was already sent by abort-session.
    const runSession = activeCodexSessions.get(sessionKey() || '');
    const runAborted = runSession?.status === 'aborted' || abortController.signal.aborted;
    if (!runAborted) {
      if (!turnCompleted && !terminalFailure) {
        throw new Error('The Codex stream ended before it confirmed that the turn completed.');
      }
      sendMessage(ws, createCompleteMessage({
        provider: 'codex',
        sessionId: capturedSessionId || sessionId || null,
        actualSessionId: capturedSessionId || thread?.id || sessionId || null,
        exitCode: terminalFailure ? 1 : 0,
      }));
      if (!terminalFailure) {
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: 'completed'
        });
      }
    } else if (!terminalFailure) {
      notifyCodexRunAborted();
    }

  } catch (error) {
    const session = activeCodexSessions.get(sessionKey() || '');
    const runError = error instanceof Error ? error : new Error(String(error));
    const wasAborted = session?.status === 'aborted' || abortController.signal.aborted;

    if (!wasAborted) {
      console.error('[Codex] Error:', error);

      if (!errorSurfaced) {
        // Check if Codex SDK is available for a clearer error message
        const installed = await context.isProviderInstalled();
        const errorContent = !installed
          ? 'Codex CLI is not configured. Please set up authentication first.'
          : runError.message;

        sendMessage(ws, createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: capturedSessionId || sessionId || null, provider: 'codex' }));
      }
      sendMessage(ws, createCompleteMessage({
        provider: 'codex',
        sessionId: capturedSessionId || sessionId || null,
        exitCode: 1,
      }));
      if (!terminalFailure) {
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          error
        });
      }
    } else if (!terminalFailure) {
      notifyCodexRunAborted();
    }

  } finally {
    for (const settle of interactiveRequests.values()) settle('turn_ended');
    // Update session status
    if (sessionKey()) {
      const session = activeCodexSessions.get(sessionKey() || '');
      if (session) {
        session.status = session.status === 'aborted' ? 'aborted' : 'completed';
      }
    }
  }
}

/**
 * Abort an active Codex session
 * @param {string} sessionId - Session ID to abort
 * @returns {boolean} - Whether abort was successful
 */
function abortCodexSession(sessionId: string) {
  const session = activeCodexSessions.get(sessionId);

  if (!session) {
    return false;
  }

  session.status = 'aborted';
  try {
    session.abortController?.abort();
  } catch (error) {
    console.warn(`[Codex] Failed to abort session ${sessionId}:`, error);
  }

  return true;
}

/**
 * Answers one side question on `request.providerSessionId` through
 * `codexAppServer.askSideQuestion` (an ephemeral, read-only fork — see its
 * doc comment), without touching the parent thread or `activeCodexSessions`.
 *
 * Never throws: a missing provider session (no prior turn to fork from, or a
 * resume id not yet captured) and any rejection from the app-server both
 * resolve as an error outcome, as `SideQuestionRuntime` requires.
 */
async function askCodexSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  _context: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  if (!request.providerSessionId) {
    return { status: 'error', error: 'This Codex session has no provider thread to ask a side question on yet.', answer: '' };
  }

  let answer = '';
  try {
    const text = await codexAppServer.askSideQuestion({
      threadId: request.providerSessionId,
      cwd: request.projectPath || '',
      model: request.model || '',
      question: request.question,
      signal: request.signal,
    }, (delta) => {
      answer += delta;
      sink.delta(delta);
    });
    return { status: 'done', answer: text };
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error), answer };
  }
}

async function steerCodex(sessionId: string, command: string, options: AnyRecord = {}) {
  const session = activeCodexSessions.get(sessionId);
  if (!session?.steer || session.status !== 'running' || typeof options.messageId !== 'string') return false;
  const filesPrompt = appendFilesInputTag(command, options.files);
  const images = normalizeImageDescriptors(options.images);
  const input = images.length
    ? buildCodexInputItems(filesPrompt.trim() ? filesPrompt : CODEX_IMAGE_ONLY_PROMPT, images, session.workingDirectory)
    : filesPrompt;
  return session.steer(input, options.messageId);
}

/** Used by the providers module's CodexProvider to run and abort SDK turns. */
export const codexRuntime = {
  run: queryCodex,
  abort: abortCodexSession,
  steer: steerCodex,
  permissions: {
    resolve(requestId: string, decision: ProviderPermissionDecision) {
      pendingCodexPrompts.get(requestId)?.answer(decision);
    },
    listPending(sessionId: string) {
      return Array.from(pendingCodexPrompts.values())
        .filter((prompt) => prompt.sessionId === sessionId)
        .map(({ requestId, toolName, input, context, receivedAt }) => ({ requestId, toolName, input, context, receivedAt }));
    },
  },
  askSideQuestion: askCodexSideQuestion,
};

/**
 * Helper to send message via WebSocket or writer
 * @param {WebSocket|object} ws - WebSocket or response writer
 * @param {object} data - Data to send
 */
function sendMessage(ws: ProviderRuntimeWriter, data: unknown) {
  try {
    if (ws.isWebSocketWriter) {
      // The gateway writer handles stringification
      ws.send(data);
    } else if (typeof ws.send === 'function') {
      // Raw WebSocket - stringify here
      ws.send(JSON.stringify(data));
    }
  } catch (error) {
    console.error('[Codex] Error sending message:', error);
  }
}

// Clean up old completed sessions periodically
const completedSessionCleanupTimer = setInterval(() => {
  const now = Date.now();
  const maxAge = 30 * 60 * 1000; // 30 minutes

  for (const [id, session] of activeCodexSessions.entries()) {
    if (session.status !== 'running') {
      const startedAt = new Date(session.startedAt).getTime();
      if (now - startedAt > maxAge) {
        activeCodexSessions.delete(id);
      }
    }
  }
}, 5 * 60 * 1000); // Every 5 minutes

// Runtime cleanup should not keep focused tests or one-off scripts alive after
// their provider work has completed.
completedSessionCleanupTimer.unref?.();
