import type { AnyRecord } from '@/shared/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

export function readCodexAsyncQuestions(item: AnyRecord | undefined) {
  if (item?.delivery !== 'async' || typeof item.id !== 'string' || !Array.isArray(item.questions)) return null;
  const questions = item.questions.flatMap((question: AnyRecord, index: number) => {
    if (typeof question?.title !== 'string' || !question.title.trim()) return [];
    const options = Array.isArray(question.options)
      ? question.options.filter((option: unknown) => typeof option === 'string').map((label: string) => ({ label, description: '' }))
      : [];
    return [{ question: question.title, options, index }];
  });
  return questions.length ? { itemId: item.id, questions } : null;
}

/** Find unanswered questions across the transcript before it is paginated. */
export function findPendingCodexQuestions(transcript: NormalizedMessage[]) {
  const answered = new Set<string>();
  for (const row of transcript) {
    if (row.kind !== 'text' || row.role !== 'user' || !row.content) continue;
    for (const [, body] of row.content.matchAll(/<send_user_message_question_reply>\s*(\[[^\n]*\])\s*<\/send_user_message_question_reply>/g)) {
      try {
        const replies: unknown = JSON.parse(body);
        if (!Array.isArray(replies)) continue;
        for (const reply of replies) {
          if (typeof reply?.questionItemId === 'string') answered.add(reply.questionItemId);
        }
      } catch {
        continue;
      }
    }
  }

  return transcript.flatMap((row) => {
    if (row.kind !== 'tool_use' || row.toolName !== 'AskUserQuestion') return [];
    const input = row.toolInput as ReturnType<typeof readCodexAsyncQuestions>;
    if (typeof input?.itemId !== 'string' || !Array.isArray(input.questions)) return [];
    const questions = input.questions.filter(({ index }) => !answered.has(JSON.stringify([
      'request_user_input_async', input.itemId, index,
    ])));
    return questions.length ? [{ ...row, toolInput: { ...input, questions } }] : [];
  });
}
