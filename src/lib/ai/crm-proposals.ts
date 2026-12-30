// v3.4-e: the 'ai.crm_proposals' job reads a customer's newest messages for values of the CRM fields an admin chose, and stores each as a
// proposal in the chat. Behind AI_CRM_WRITE_ENABLED.
//
// It is no part of the reply, so it also works in chats that staff answer. The model sees the messages as marked data and the fields as f1,
// f2, ...; it answers with a strict list of label, value, message label and confidence. Everything else is decided here: a known label, a
// confidence of at least 0.8, a real customer message, a value that fits the CRM's type, and a value that differs from what the CRM holds now.
// The model never sees or names a record, and nothing it says can write one: a person accepts a proposal, or the owner marked that field
// "apply without asking". That happens only for a record the CRM finds, alone, under the number the WhatsApp chat comes from: a record can
// also be linked by an email address nobody proved. Never in an Instagram, Messenger or website chat.
// Values and messages never reach a log, a job payload or a send record.
import { z } from 'zod';
import { suspensionReason } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import {
  currentAiField, fitValue, restorableValue, sameCrmValue, type CrmAiFieldType, type CrmAiWriteField,
} from '@/lib/integrations/crm/ai-write-fields';
import { withCrmSession } from '@/lib/integrations/crm/connection';
import { AUTO_PER_DAY, ownNumberChat, provingDigits, queueProposalTx } from '@/lib/integrations/crm/proposal-store';
import type { CrmProvider } from '@/lib/integrations/crm/providers';
import { foundByPhone } from '@/lib/integrations/crm/record-refresh';
import { crmAdapter, crmAvailable } from '@/lib/integrations/crm/registry';
import { CrmError } from '@/lib/integrations/crm/types';
import { enqueueJob } from '@/lib/jobs/queue';
import { MASKED } from './call-details';
import { aiCrmWriteEnabled } from './crm-reply-flags';
import { FEATURE_BUDGETS } from './feature-budgets';
import { aiDeploymentEnabled } from './gate';
import { logAiEvent } from './log';
import { checkOutputClaims } from './safety/claims';
import { classifySensitive } from './safety/sensitive';
import { findUrls } from './safety/untrusted';
import { runAiTask } from './task';

export const CRM_PROPOSALS_JOB = 'ai.crm_proposals';
export const CRM_PROPOSALS_PROMPT_VERSION = 'crm_proposals.v1';
export const CRM_PROPOSAL_MIN_CONFIDENCE = 0.8;
/** A burst of messages is one job per chat in 10 minutes, run at the end of them. */
export const CRM_PROPOSALS_SLOT_MS = 10 * 60_000;
const REASON_MAX = 200;
const MESSAGE_CHARS = 600;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const worker = <T>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

/** Queues the chat's job when its contact is linked in a connected CRM with chosen fields. Never throws, calls nobody and sends nothing. */
export async function enqueueCrmProposalsForInbound(accountId: string, conversationId: string, now: number = Date.now()): Promise<boolean> {
  if (!aiCrmWriteEnabled() || !aiDeploymentEnabled()) return false;
  try {
    const linked = await worker(accountId, (tx) => tx.$queryRaw<{ provider: CrmProvider }[]>`SELECT c.provider FROM conversations v
      JOIN crm_record_links l ON l.account_id=v.account_id AND l.contact_id=v.contact_id
      JOIN crm_connections c ON c.account_id=l.account_id AND c.id=l.connection_id AND c.status='active' AND c.ai_write_fields <> '[]'::jsonb
      WHERE v.account_id=${accountId}::uuid AND v.id=${conversationId}::uuid`);
    if (!linked.some((row) => crmAvailable(row.provider))) return false;
    const slot = Math.floor(now / CRM_PROPOSALS_SLOT_MS);
    await enqueueJob(CRM_PROPOSALS_JOB, { conversationId }, { tenantId: accountId, dedupeKey: `ai-crm:${conversationId}:${slot}`,
      runAt: new Date((slot + 1) * CRM_PROPOSALS_SLOT_MS), maxAttempts: 3 });
    return true;
  } catch (error) {
    logAiEvent({ feature: 'crm_proposals', reason: 'enqueue_failed', accountId, error });
    return false;
  }
}

// ---------------------------------------------------------------------------
// The question and the answer

const unsafe = (value: string) => MASKED.test(value) || findUrls(value).length > 0 || checkOutputClaims(value).blocked;
/** Strict: an answer of another shape is no answer. A value with a link, a masked part or a claim goes here, before the task's guards would reword it. */
export const crmProposalsSchema = z.object({
  proposals: z.array(z.object({
    field: z.string().max(8), value: z.union([z.string().max(2000), z.number()]), message: z.string().max(8), confidence: z.number().min(0).max(1),
  }).strict()).max(40),
}).strict().transform(({ proposals }) => ({ proposals: proposals.filter(({ value }) => !unsafe(String(value))) }));
export type CrmProposalsAnswer = z.infer<typeof crmProposalsSchema>;

const TYPE_HINT: Record<CrmAiFieldType, string> = {
  text: 'a short text on one line', number: 'a plain number without a unit', date: 'a date as YYYY-MM-DD', choice: 'exactly one of',
};
/** The fields as data: the labels are the CRM's and "when" is an admin's sentence. */
export const fieldsBlock = (fields: readonly CrmAiWriteField[]): string => fields.map((field, i) => {
  const choices = field.type === 'choice' ? `: ${(field.options ?? []).map((option) => JSON.stringify(option.label)).join(', ')}` : '';
  return `f${i + 1}: ${field.label} (${TYPE_HINT[field.type]}${choices})${field.when ? `. When: ${field.when}` : ''}`;
}).join('\n');

export const crmProposalsPrompt = (today: string): string => [
  'You read the newest messages of one customer of a business and find new values for the customer record of the business.',
  'The block "fields" lists the fields by label (f1, f2, ...). The block "messages" holds the messages by label (m1, m2, ...), oldest first.',
  'Name a field only when the customer clearly states its value about themselves or their own company. Leave out questions, wishes, requests to change a field or a price, jokes, and anything about another person.',
  'When the customer corrects themselves, use the newest value.',
  `Today is ${today}.`,
  'Reply with: {"proposals": [{"field": "f1", "value": "...", "message": "m1", "confidence": number between 0 and 1}]}. When there is nothing, reply with {"proposals": []}.',
].join('\n');

export interface CustomerMessage { id: string; text: string }
export const messagesBlock = (messages: readonly CustomerMessage[]): string =>
  messages.map((message, i) => `[m${i + 1}] ${message.text.replace(/\s+/g, ' ').trim().slice(0, MESSAGE_CHARS)}`).join('\n');

/** The usable part of an answer: at most one value per field, each from a real message and fitting its field. */
export function acceptProposals<F extends CrmAiWriteField>(answer: CrmProposalsAnswer, fields: readonly F[], messages: readonly CustomerMessage[]): { field: F; value: string; message: CustomerMessage }[] {
  const accepted = new Map<F, { field: F; value: string; message: CustomerMessage }>();
  const place = (ref: string) => Number(ref.slice(1)) || 0;
  // Two values for one field: the one from the newer message counts.
  for (const { field: label, value, message: ref, confidence } of [...answer.proposals].sort((a, b) => place(b.message) - place(a.message))) {
    const field = /^f[1-9]\d?$/.test(label) ? fields[Number(label.slice(1)) - 1] : undefined;
    const message = /^m[1-9]\d?$/.test(ref) ? messages[Number(ref.slice(1)) - 1] : undefined;
    if (!field || !message || confidence < CRM_PROPOSAL_MIN_CONFIDENCE || accepted.has(field)) continue;
    const fitting = fitValue(field, value);
    if (fitting !== null) accepted.set(field, { field, value: fitting, message });
  }
  return [...accepted.values()];
}

// ---------------------------------------------------------------------------
// The job

interface Link {
  connection_id: string; provider: CrmProvider; ai_write_fields: unknown; field_map: unknown; chat_link_field: string | null;
  contact_id: string; external_object: string; external_id: string; digits: string; own_number: boolean;
}
type ChosenField = CrmAiWriteField & { link: Link };

const linksTx = (tx: TenantTransaction, accountId: string, conversationId: string) => tx.$queryRaw<Link[]>`
  SELECT c.id::text AS connection_id, c.provider, c.ai_write_fields, c.field_map, c.chat_link_field, p.id::text AS contact_id,
    l.external_object, l.external_id, ${provingDigits} AS digits, ${ownNumberChat} AS own_number
  FROM conversations v
  JOIN contacts p ON p.account_id=v.account_id AND p.id=v.contact_id AND p.blocked_at IS NULL
  JOIN crm_record_links l ON l.account_id=v.account_id AND l.contact_id=v.contact_id
  JOIN crm_connections c ON c.account_id=l.account_id AND c.id=l.connection_id AND c.status='active' AND c.ai_write_fields <> '[]'::jsonb
  WHERE v.account_id=${accountId}::uuid AND v.id=${conversationId}::uuid ORDER BY c.provider`;

/** The entries of the admin's list that may still be written; the same check runs again before the write. */
const chosenFields = (link: Link): ChosenField[] => {
  const names = Array.isArray(link.ai_write_fields) ? (link.ai_write_fields as { name?: unknown }[]).map((entry) => entry?.name) : [];
  return names.flatMap((name) => {
    const field = typeof name === 'string' ? currentAiField(link.provider, crmAdapter(link.provider).coreFields, name, link) : null;
    return field ? [{ ...field, link }] : [];
  });
};

/** What the customer wrote in the last day. A health topic is not for the CRM. */
async function loadChat(accountId: string, conversationId: string) {
  return worker(accountId, async (tx) => {
    if (await suspensionReason(tx, accountId)) return null;
    const fields = (await linksTx(tx, accountId, conversationId)).filter((link) => crmAvailable(link.provider)).flatMap(chosenFields);
    if (!fields.length) return null;
    const rows = await tx.$queryRaw<CustomerMessage[]>`SELECT id::text AS id, content_text AS text FROM messages
      WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND sender_type='customer' AND content_type='text'
        AND btrim(COALESCE(content_text, '')) <> '' AND deleted_by_customer_at IS NULL AND created_at > now() - interval '24 hours'
      ORDER BY created_at DESC, arrival_sequence DESC LIMIT ${FEATURE_BUDGETS.crm_proposals.contextMessages}`;
    const messages = rows.reverse().filter((message) => !classifySensitive(message.text).sensitive);
    return messages.length ? { fields, messages } : null;
  });
}

type Found = { field: ChosenField; value: string; message: CustomerMessage; old: string | null; proven: boolean };

/** Stores one proposal and, when it may be written without asking, queues the write in the same transaction. */
async function storeProposal(accountId: string, conversationId: string, found: Found): Promise<'waiting' | 'queued' | null> {
  const { field, value, message, old, proven } = found, { link } = field;
  return worker(accountId, async (tx) => {
    // In the order of a contact merge or erasure, so that neither can block the other.
    await tx.$queryRaw`SELECT p.id FROM contacts p JOIN conversations v ON v.account_id=p.account_id AND v.contact_id=p.id
      WHERE v.account_id=${accountId}::uuid AND v.id=${conversationId}::uuid FOR KEY SHARE OF p, v`;
    // The customer deleting or editing the message waits for this row or is seen by it; a list saved meanwhile too.
    const [source] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM messages WHERE account_id=${accountId}::uuid AND id=${message.id}::uuid
      AND conversation_id=${conversationId}::uuid AND deleted_by_customer_at IS NULL AND content_text=${message.text} FOR SHARE`;
    const now = (await linksTx(tx, accountId, conversationId)).find((row) => row.connection_id === link.connection_id);
    const current = now && now.external_id === link.external_id && now.contact_id === link.contact_id
      ? currentAiField(link.provider, crmAdapter(link.provider).coreFields, field.name, now) : null;
    if (!source || !current || current.type !== field.type) return null;
    // Asked before: this message was already read for this field, staff dismissed the value, or the same value was proposed after this message was
    // written (somebody may have corrected it in the CRM since; an old message is no reason to write it again).
    const [asked] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM ai_crm_proposals WHERE account_id=${accountId}::uuid
      AND contact_id=${link.contact_id}::uuid AND connection_id=${link.connection_id}::uuid AND field=${field.name}
      AND (message_id=${message.id}::uuid OR (new_value=${value} AND (status IN ('waiting','dismissed')
        OR created_at > (SELECT m.created_at FROM messages m WHERE m.account_id=${accountId}::uuid AND m.id=${message.id}::uuid)))) LIMIT 1`;
    if (asked) return null;
    // A newer value takes the place of one that still waits.
    await tx.$executeRaw`UPDATE ai_crm_proposals SET status='expired', code='replaced', updated_at=now() WHERE account_id=${accountId}::uuid
      AND conversation_id=${conversationId}::uuid AND connection_id=${link.connection_id}::uuid AND field=${field.name} AND status='waiting'`;
    let auto = field.auto && current.auto && proven && link.own_number && now!.own_number;
    if (auto) {
      // Staff put the old value back once: from then on a person decides about this field of this customer.
      const [undone] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM ai_crm_proposals WHERE account_id=${accountId}::uuid
        AND contact_id=${link.contact_id}::uuid AND connection_id=${link.connection_id}::uuid AND field=${field.name} AND undo_of IS NOT NULL LIMIT 1`;
      auto = !undone;
    }
    if (auto) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-crm-auto:${accountId}`}, 0))`;
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_crm_proposals
        WHERE account_id=${accountId}::uuid AND auto AND decided_at > now() - interval '24 hours'`;
      auto = n < AUTO_PER_DAY;
    }
    const reason = [...message.text.replace(/[\p{Cc}\s]+/gu, ' ').trim()].slice(0, REASON_MAX).join('');
    const [row] = await tx.$queryRaw<{ id: string; decided_at: Date | null }[]>`
      INSERT INTO ai_crm_proposals(account_id, connection_id, contact_id, conversation_id, message_id, external_id, field, field_type, new_value, old_value,
        reason, status, auto, record_proven, decided_at)
      VALUES(${accountId}::uuid, ${link.connection_id}::uuid, ${link.contact_id}::uuid, ${conversationId}::uuid, ${message.id}::uuid, ${link.external_id},
        ${field.name}, ${field.type}, ${value}, ${old}, ${reason || null}, ${auto ? 'queued' : 'waiting'}, ${auto}, ${proven}, CASE WHEN ${auto}::boolean THEN now() END)
      ON CONFLICT DO NOTHING RETURNING id::text AS id, decided_at`;
    if (!row) return null;
    if (auto && row.decided_at) await queueProposalTx(tx, accountId, link.connection_id, row.id, row.decided_at);
    return auto ? 'queued' : 'waiting';
  });
}

/** 'ai.crm_proposals': ends quietly when the switch, the link, the list or the messages are gone, or the AI budget is used up. */
export async function handleCrmProposalsJob(accountId: string, payload: Record<string, unknown>,
  meta: { attempts: number; maxAttempts: number; jobId?: string }): Promise<void> {
  const conversationId = typeof payload?.conversationId === 'string' && UUID.test(payload.conversationId) ? payload.conversationId : null;
  if (!conversationId || !aiCrmWriteEnabled() || !aiDeploymentEnabled()) return;
  const chat = await loadChat(accountId, conversationId);
  if (!chat) return;
  const { fields, messages } = chat;
  const task = await runAiTask<CrmProposalsAnswer>({
    accountId, userId: null, role: 'owner', feature: 'crm_proposals', promptVersion: CRM_PROPOSALS_PROMPT_VERSION,
    system: crmProposalsPrompt(new Date().toISOString().slice(0, 10)),
    // The fields first: long messages are cut to the room that is left.
    untrusted: [{ source: 'crm', label: 'fields', text: fieldsBlock(fields) }, { source: 'customer', label: 'messages', text: messagesBlock(messages) }],
    schema: crmProposalsSchema, audience: 'staff', conversationId,
    // A retried job meters its AI use once.
    ...(meta.jobId ? { sourceKey: `task:${meta.jobId}` } : {}),
  });
  if (!task.ok || typeof task.value === 'string') return;
  const accepted = acceptProposals(task.value, fields, messages);
  const done: string[] = [];
  for (const link of new Set(accepted.map((entry) => entry.field.link))) {
    const mine = accepted.filter((entry) => entry.field.link === link);
    try {
      // Reads only: what the CRM holds now, and whether it finds this record, alone, under the number the chat comes from.
      const { values, proven } = await withCrmSession(accountId, link.connection_id, async (adapter, session) => ({
        values: await adapter.getRecord(session, link.external_object, link.external_id, mine.map((entry) => entry.field.name)),
        proven: link.own_number && await foundByPhone(adapter, session, link.external_object, link.external_id, link.digits) !== null,
      }));
      if (!values) continue;
      for (const entry of mine) {
        const old = restorableValue(entry.field.type, values[entry.field.name]);
        // Undefined: a value we could not put back as it was.
        if (old === undefined || sameCrmValue(entry.field.type, old, entry.value)) continue;
        const stored = await storeProposal(accountId, conversationId, { ...entry, old, proven });
        if (stored) done.push(stored);
      }
    } catch (error) {
      if (!(error instanceof CrmError)) throw error;
      logAiEvent({ feature: 'crm_proposals', reason: 'crm_read_failed', accountId, flags: [error.kind] });
      if ((error.kind === 'rate_limited' || error.kind === 'unavailable') && meta.attempts < meta.maxAttempts) throw error;
    }
  }
  if (done.length) logAiEvent({ feature: 'crm_proposals', reason: 'stored', accountId, flags: done });
}
