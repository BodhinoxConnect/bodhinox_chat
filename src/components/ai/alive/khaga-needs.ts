// What needs the person, in the order Khaga says it: an account that lost its connection, an account nobody answers,
// then the questions Khaga could not answer. Pure, so the order can be tested on its own.

import { accountState, type AiChannelsView, type ChannelAccountView } from '@/lib/ai/agent-accounts-view';
import type { UnansweredQuestion } from '@/lib/ai/unanswered';

export type KhagaNeed =
  | { kind: 'reconnect' | 'noAgent'; id: string; account: ChannelAccountView }
  | { kind: 'question'; id: string; question: UnansweredQuestion };

/** The three asked most often; the most recent first among equals. */
export function topQuestions(questions: UnansweredQuestion[]): UnansweredQuestion[] {
  return [...questions].sort((a, b) => b.occurrences - a.occurrences || b.last_asked_at.localeCompare(a.last_asked_at)).slice(0, 3);
}

export function khagaNeeds(view: AiChannelsView, questions: UnansweredQuestion[]): KhagaNeed[] {
  // Only admins can fix an account; what the plan leaves out cannot be fixed by reconnecting.
  const accounts = view.can_edit ? view.accounts.filter((a) => (a.channel === 'instagram' ? view.instagram_available : a.channel !== 'messenger' || !!view.messenger?.available)) : [];
  return [
    ...accounts.filter((a) => a.connection === 'attention').map((account) => ({ kind: 'reconnect' as const, id: `reconnect:${account.id}`, account })),
    ...accounts.filter((a) => a.connection !== 'attention' && accountState(view, a).kind === 'no_agent')
      .map((account) => ({ kind: 'noAgent' as const, id: `noAgent:${account.id}`, account })),
    ...topQuestions(questions).map((question) => ({ kind: 'question' as const, id: question.id, question })),
  ];
}
