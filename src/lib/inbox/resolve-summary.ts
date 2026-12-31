// v3.0-a: the AI summary written when a member resolves a chat, as a private note (job inbox.resolve_summary, queued by
// resolve-summary-queue.ts). Never sent to the customer and never logged: log lines carry a reason code only.
//
// Once per resolve: the note's id is worked out from the chat and its cycle (how often it was reopened), and the job
// looks for that id, deleted notes included, before it asks the AI. So a retry never writes a second note, and
// asks nothing once the note exists. If saving the note fails after the AI answered, a retry (at most two) does ask the AI
// again: the workspace is not charged twice (same usage key), the platform's own AI key is.
import { createHash } from 'node:crypto';
import type { AccountRole } from '@/lib/auth/roles';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { loadContext, type ContextRequest } from '@/lib/ai/context-providers';
import { loadTranscript, transcriptBlock } from '@/lib/ai/context-providers/conversation';
import { featureBudget } from '@/lib/ai/feature-budgets';
import { logAiEvent } from '@/lib/ai/log';
import { runAiTask } from '@/lib/ai/task';
import {
  RESOLVE_SUMMARY_PROMPT_VERSION, RESOLVE_SUMMARY_SYSTEM, resolveSummarySchema, type ResolveSummaryOutput,
} from '@/lib/ai/assist/prompts';
import { getLocaleT, workspaceEmailLocale } from '@/lib/i18n/email-locale';
import type { AppLocale } from '@/lib/i18n/locales';
import { hideMessagesEnabled } from './hidden-message';
import { NOTE_BODY_MAX } from './notes';
import { resolveSummaryEnabled } from './resolve-flags';
import { MIN_SUMMARY_MESSAGES } from './resolve-summary-queue';

export { MIN_SUMMARY_MESSAGES, RESOLVE_SUMMARY_JOB, queueResolveSummary } from './resolve-summary-queue';

const MAX_STEPS = 3;

/** The note's id for one resolve: always the same uuid for the same chat and cycle. */
export function summaryNoteId(accountId: string, conversationId: string, cycle: number): string {
  const hex = createHash('sha256').update(`resolve-summary:${accountId}:${conversationId}:${cycle}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The note: a heading that says the AI wrote it, the summary, then the next steps. */
export function summaryNoteBody(heading: string, output: ResolveSummaryOutput): string {
  const steps = output.nextSteps.slice(0, MAX_STEPS).map((step) => `- ${step}`);
  return [heading, output.summary, ...steps].join('\n').slice(0, NOTE_BODY_MAX);
}

/** The language's English name, for the prompt ("Portuguese"). */
export function promptLanguage(locale: AppLocale): string {
  return new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? 'English';
}

const worker = <T>(accountId: string, run: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, run, getWorkerPrisma());

interface Prepared {
  userId: string;
  role: AccountRole;
  locale: AppLocale;
}

/** What the summary needs, or the reason there is none to write. Everything the resolve checked is read again. */
async function prepare(tx: TenantTransaction, accountId: string, conversationId: string, cycle: number): Promise<Prepared | string> {
  const [row] = await tx.$queryRaw<{ current: boolean; wanted: boolean; written: boolean; user_id: string | null; role: AccountRole | null }[]>`
    SELECT (c.status='closed' AND c.reopened_count=${cycle}::integer) AS current,
      COALESCE((SELECT s.resolve_summary_enabled FROM workspace_inbox_settings s WHERE s.account_id=c.account_id), false) AS wanted,
      EXISTS (SELECT 1 FROM conversation_notes n WHERE n.account_id=c.account_id
        AND n.id=${summaryNoteId(accountId, conversationId, cycle)}::uuid) AS written,
      m.user_id::text AS user_id, m.role
    FROM conversations c
    LEFT JOIN account_memberships m ON m.account_id=c.account_id AND m.user_id=c.resolved_by AND m.role IN ('owner','admin','agent')
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid`;
  if (!row?.current) return 'resolve_summary_reopened';
  if (!row.wanted) return 'resolve_summary_setting_off';
  if (row.written) return 'resolve_summary_exists';
  if (!row.user_id || !row.role) return 'resolve_summary_no_member';
  return { userId: row.user_id, role: row.role, locale: await workspaceEmailLocale(tx, accountId) };
}

/**
 * Writes the summary note of one resolve. Anything that makes it unwanted (switch or setting off, chat reopened, the
 * member gone, a short chat, the AI off, over its limit or failing) ends the job quietly; only a database error throws,
 * so the queue tries again. The note belongs to the member who resolved the chat, and nobody is notified.
 */
export async function handleResolveSummaryJob(accountId: string, payload: { conversationId: string; cycle: number }): Promise<void> {
  if (!resolveSummaryEnabled()) return;
  const { conversationId, cycle } = payload;
  const skip = (reason: string) => logAiEvent({ feature: 'summary', reason, accountId });

  const prepared = await worker(accountId, (tx) => prepare(tx, accountId, conversationId, cycle));
  if (typeof prepared === 'string') return skip(prepared);
  const { userId, role, locale } = prepared;

  const request: ContextRequest = { accountId, userId, role, audience: 'staff', conversationId, maxMessages: featureBudget('summary').contextMessages };
  const transcript = await loadTranscript(request);
  if (!transcript) return skip('resolve_summary_not_visible');
  if (hideMessagesEnabled()) {
    // Every agent reads the note, so it never draws on a message hidden from the team, even when an admin resolved.
    const ids = transcript.messages.map((message) => message.id);
    const hidden = new Set((await worker(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM messages
      WHERE account_id=${accountId}::uuid AND id=ANY(${ids}::uuid[]) AND hidden_at IS NOT NULL`)).map((row) => row.id));
    transcript.messages = transcript.messages.filter((message) => !hidden.has(message.id));
  }
  if (transcript.messages.length < MIN_SUMMARY_MESSAGES) return skip('resolve_summary_short');

  const context = await loadContext(['contactBasics'], request);
  const result = await runAiTask<ResolveSummaryOutput>({
    // The workspace's setting asks for it, not the member who resolves: automatic work, outside their own AI limit.
    accountId, userId, role, memberId: null, feature: 'summary', promptVersion: RESOLVE_SUMMARY_PROMPT_VERSION,
    system: RESOLVE_SUMMARY_SYSTEM(promptLanguage(locale)), schema: resolveSummarySchema, audience: 'staff',
    untrusted: [transcriptBlock(transcript), ...context.blocks], conversationId,
    sourceKey: `resolve-summary:${conversationId}:${cycle}`,
  });
  // runAiTask logged why.
  if (!result.ok) return;

  const body = summaryNoteBody(getLocaleT(locale, 'InboxResolve')('summaryNote.heading'), result.value as ResolveSummaryOutput);
  await worker(accountId, (tx) => tx.$executeRaw`INSERT INTO conversation_notes(id,account_id,conversation_id,author_id,body,mentions)
    SELECT ${summaryNoteId(accountId, conversationId, cycle)}::uuid, c.account_id, c.id, ${userId}::uuid, ${body}, '{}'
    FROM conversations c WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid
      AND c.status='closed' AND c.reopened_count=${cycle}::integer
    ON CONFLICT(id) DO NOTHING`);
}
