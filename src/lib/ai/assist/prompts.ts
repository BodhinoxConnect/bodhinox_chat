// Prompts and output schemas for the staff assistant (summaries and suggested
// replies). The version string is stored with every suggestion so quality can
// be compared across prompt changes. The platform rules and the data-block
// instruction are added by runAiTask.

import { z } from 'zod';

export const SUMMARY_PROMPT_VERSION = 'summary.v1';
/** With a fixed language (v3.4-c). */
export const SUMMARY_LANGUAGE_PROMPT_VERSION = 'summary.v2';
export const REPLIES_PROMPT_VERSION = 'replies.v1';

/** `language`: the team language, or null for the old rule (AI_AUTO_TRANSLATE_ENABLED off). */
export const SUMMARY_SYSTEM = (language: string | null) => [
  'Summarise this customer conversation for the member of staff who is about to handle it.',
  language ? `Write in ${language}, whatever language the conversation is in.`
    : 'Write in the language the staff member is most likely to use for internal notes (English unless the transcript is entirely in another language).',
  'Use the contact, deal, order and appointment records only as data: report what they say, never decide a status yourself.',
  'Return a JSON object with exactly these keys:',
  '"summary": up to 5 short sentences on what the customer wants and what has happened so far;',
  '"openQuestions": up to 5 questions the customer asked that are still unanswered;',
  '"nextSteps": up to 5 short, concrete next steps for staff.',
].join('\n');

export const REPLIES_SYSTEM = (count: number) => [
  `Suggest ${count} different replies the member of staff could send to the customer's latest message.`,
  'Each reply must be ready to send on WhatsApp: short, polite, in the same language the customer used, without placeholders.',
  'Ground facts in the knowledge excerpts and the conversation only. When the answer is not there, suggest asking a clarifying question or saying staff will check.',
  'Never promise refunds, discounts, delivery dates or prices that are not in the excerpts.',
  'Return a JSON object: {"replies": ["...", "..."]}.',
].join('\n');

const line = z.string().trim().min(1).max(400);

export const summarySchema = z.object({
  summary: z.string().trim().min(1).max(1_500),
  openQuestions: z.array(line).max(5),
  nextSteps: z.array(line).max(5),
});
export type SummaryOutput = z.infer<typeof summarySchema>;

export const MAX_REPLY_OPTIONS = 3;
export const repliesSchema = z.object({
  replies: z.array(z.string().trim().min(1).max(1_000)).min(1).max(5),
});
export type RepliesOutput = z.infer<typeof repliesSchema>;

// v3.0-a: the summary note written when a member resolves a chat (src/lib/inbox/resolve-summary.ts).
export const RESOLVE_SUMMARY_PROMPT_VERSION = 'resolve_summary.v1';

export const RESOLVE_SUMMARY_SYSTEM = (language: string) => [
  "Summarise this finished customer conversation for the team's records.",
  `Write in ${language}.`,
  'Use the contact record only as data: report what it says, never decide a status yourself.',
  'Return a JSON object with exactly these keys:',
  '"summary": up to 4 short sentences on what the customer wanted and how it ended;',
  '"nextSteps": up to 3 short follow-ups the team still has to do, an empty list when there are none.',
].join('\n');

export const resolveSummarySchema = z.object({
  summary: z.string().trim().min(1).max(1_200),
  nextSteps: z.array(z.string().trim().min(1).max(200)).max(3).default([]),
});
export type ResolveSummaryOutput = z.output<typeof resolveSummarySchema>;
