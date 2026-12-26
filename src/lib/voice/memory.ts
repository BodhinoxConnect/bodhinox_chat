/**
 * What an agent may remember of the caller (ca2-c): short summaries of earlier AI calls with the same contact, for `session`. Server only.
 *
 * session.ts asks only when the agent may look up the caller (`customer_facts`) and the call has a contact, so never for a caller nobody
 * has proven. Staff notes, the staff's chat summary and chat texts are never read here. A summary is model text about a caller's words:
 * it is masked, a try to instruct the model and a summary about self-harm or an emergency are dropped, and the voice service fences the rest
 * as data. Other health summaries stay, or a clinic would have no memory. A summary that postcall.ts did not mark `remember` is never read.
 *
 * The phone rings meanwhile: any failure or delay means no memory, and the call is answered. Logs hold a code only.
 */
import { logAiEvent } from '@/lib/ai/log';
import { redactForProvider } from '@/lib/ai/safety/redact';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { clip, oneLine } from './capture-fields';
import { asciiDigits } from './capture-rules';
import { voiceProvenSql } from './confirmation';
import { voiceInstructs } from './safety/instructs';
import { voiceSensitive } from './safety/sensitive';

export const MEMORY_CALLS = 2;
export const MEMORY_SUMMARY_CHARACTERS = 500;
export const MEMORY_WAIT_MS = 500;

export interface EarlierCall { date: string; outcome: string; summary: string }
export interface CallMemory { earlier_calls: EarlierCall[] }

/** The contact is read from the call's own row, so a merge or an erasure since then counts. */
const earlierCalls = (accountId: string, callId: string): Promise<EarlierCall[]> => withTenant({ accountId, role: 'owner' }, async (tx) => {
  await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(MEMORY_WAIT_MS)}, true)`;
  return tx.$queryRaw<EarlierCall[]>`SELECT to_char(c.started_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date, s.outcome, s.summary
    FROM voice_calls this JOIN voice_calls c ON c.account_id = this.account_id AND c.contact_id = this.contact_id AND c.id <> this.id
    JOIN voice_call_summaries s ON s.account_id = c.account_id AND s.call_id = c.id
    WHERE this.account_id = ${accountId}::uuid AND this.id = ${callId}::uuid AND ${voiceProvenSql('c')} AND c.channel <> 'web_test' AND s.outcome <> 'wrong_number' AND s.remember
    ORDER BY c.started_at DESC, c.id DESC LIMIT ${MEMORY_CALLS}::int`;
}, getWorkerPrisma(), { maxWaitMs: MEMORY_WAIT_MS, timeoutMs: 2 * MEMORY_WAIT_MS });

/** Digits in one form, then one line, then masked, and cut last, so no half of a number is left. A try to instruct may need its lines or lose them. */
function safeSummary(summary: string): string | null {
  const text = asciiDigits(summary), line = oneLine(text);
  return [text, line].some(voiceInstructs) || voiceSensitive(line).includes('emergency_self_harm') ? null : clip(redactForProvider(line).text, MEMORY_SUMMARY_CHARACTERS).trim() || null;
}

/** Runs in a transaction of its own, after the one of `session`: it holds no lock of the call, and its failure breaks nothing. */
export async function readCallMemory(accountId: string, callId: string): Promise<CallMemory | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), MEMORY_WAIT_MS); });
  const rows = await Promise.race([earlierCalls(accountId, callId).catch(() => 'failed' as const), late]);
  clearTimeout(timer);
  if (typeof rows === 'string') {
    logAiEvent({ feature: 'voice_memory', reason: rows, accountId });
    return null;
  }
  const earlier = rows.flatMap(({ date, outcome, summary }) => {
    const safe = safeSummary(summary);
    return safe === null ? [] : [{ date, outcome, summary: safe }];
  });
  return earlier.length ? { earlier_calls: earlier } : null;
}
