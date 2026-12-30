// v3.4-b: the 'ai.call_details' job reads the text of one recorded call for the contact details an admin chose (AI page, Assistant
// features). An empty field is filled; a field that has a value is never changed: a suggestion for staff is stored instead
// (src/lib/contacts/ai-suggestions.ts). Queued with a finished transcript (src/lib/calls/transcripts.ts), never by a request.
//
// The transcript has no speaker names, so the answer can name the member of staff: a value that is a member's or the workspace's own is
// dropped, and calls need a higher confidence than a typed message. It is customer text: runAiTask marks it as data and masks email
// addresses and numbers before the provider. An email is found by code, never by the model. The phone number and consent are never written.
//
// One helper action per call, under a source key of its own: a retry may ask the model again but is charged once. A retry changes
// nothing twice (a filled field is 'same', a suggestion is one per call and field). Values are never logged, thrown or put in a job.

import { z } from 'zod';

import { recordAiFieldChange } from '@/lib/contacts/ai-suggestions';
import { fieldType } from '@/lib/contacts/custom-field-types';
import { fillEmptyContactField } from '@/lib/contacts/field-write';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { databaseAdmin } from './admin-client';
import { aiContactDetailsEnabled } from './contact-details-flag';
import { FEATURE_BUDGETS } from './feature-budgets';
import { aiDeploymentEnabled } from './gate';
import { acceptExtracted, extractContactPoints, fieldInfo, typedLeadValues, type FieldInfo } from './goals';
import { logAiEvent } from './log';
import { checkOutputClaims } from './safety/claims';
import { findUrls } from './safety/untrusted';
import { readAiSettings } from './settings';
import { runAiTask } from './task';

export const CALL_DETAILS_PROMPT_VERSION = 'call_details.v1';
/** Higher than for a typed message: the text does not say who is speaking. */
export const CALL_DETAILS_MIN_CONFIDENCE = 0.9;
const VALUE_MAX = 255;
/** What redactForProvider leaves in the place of an address, a number or a code. */
export const MASKED = /\[(?:email|phone|card|id|code|upi)\]/;

const worker = <T>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

/** The model's answer. A value that holds a link, a masked part or a claim is dropped here, before the task's guards would reword it. */
export const callDetailsSchema = z.object({
  values: z.record(z.string(), z.unknown()).optional(),
  confidence: z.record(z.string(), z.unknown()).optional(),
}).transform(({ values = {}, confidence = {} }) => ({
  confidence,
  values: Object.fromEntries(Object.entries(values).map(([field, value]) => [field, typeof value === 'number' ? String(value) : value])
    .filter((e): e is [string, string] => typeof e[1] === 'string' && !MASKED.test(e[1]) && !findUrls(e[1]).length && !checkOutputClaims(e[1]).blocked)),
}));

export function callDetailsPrompt(fields: readonly string[], labels: Record<string, string>): string {
  return [
    'You read the written text of one phone call between a customer and a member of staff of a business, and pull out details of the CUSTOMER.',
    'The text has no speaker names. Work out from what is said who the customer is. Leave out everything about the member of staff or the business itself, such as the name given in a greeting on behalf of the business.',
    `Keys to extract (key: meaning): ${fields.map((f) => `${f}: ${labels[f] ?? f}`).join('; ')}.`,
    'Reply with: {"values": {key: string}, "confidence": {key: number between 0 and 1}}.',
    'Leave out keys the call does not clearly state, and lower the confidence when you are not sure that the customer said it about themselves.',
  ].join('\n');
}

const plain = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();

/** Names and addresses of the workspace's own people (full and first names), of the workspace and of the number that was called. */
export function ownIdentities(people: readonly { name: string | null; email: string | null }[], business: readonly (string | null)[]): Set<string> {
  const names = people.flatMap((p) => { const name = plain(p.name ?? ''); return [name, name.split(' ')[0]]; });
  return new Set([...names, ...people.map((p) => plain(p.email ?? '')), ...business.map((b) => plain(b ?? ''))].filter(Boolean));
}

/** Leaves out what belongs to staff or the workspace. A number, date or choice is one of the admin's own shapes, so it is not compared. */
export function customersOwn(values: Record<string, string>, own: ReadonlySet<string>, types: FieldInfo['types']): Record<string, string> {
  return Object.fromEntries(Object.entries(values).filter(([field, value]) =>
    value.length <= VALUE_MAX && ((types[field] && fieldType(types[field]) !== 'text') || !own.has(plain(value)))));
}

interface CallText { text: string; call_id: string; conversation_id: string | null; business: string | null; number_name: string | null }

/** The finished text of request `request` while its recording is there and its call has a contact, the fields to look for and the workspace's own people. */
async function loadCall(accountId: string, recordingId: string, request: number) {
  return worker(accountId, async (tx) => {
    const settings = await readAiSettings(tx, accountId);
    if (!settings.call_details_enabled || !settings.call_detail_fields.length) return null;
    const [call] = await tx.$queryRaw<CallText[]>`
      SELECT tr.text, c.id::text AS call_id, c.conversation_id::text AS conversation_id, a.name AS business, w.display_name AS number_name
      FROM whatsapp_call_transcripts tr
      JOIN whatsapp_call_recordings r ON r.account_id = tr.account_id AND r.id = tr.recording_id AND r.status = 'ready'
      JOIN whatsapp_calls c ON c.account_id = tr.account_id AND c.id = tr.call_id AND c.contact_id IS NOT NULL
      JOIN accounts a ON a.id = tr.account_id
      LEFT JOIN whatsapp_config w ON w.account_id = c.account_id AND w.id = c.whatsapp_config_id
      WHERE tr.account_id = ${accountId}::uuid AND tr.recording_id = ${recordingId}::uuid AND tr.status = 'ready' AND tr.requests = ${request}::int`;
    if (!call?.text) return null;
    const people = await tx.$queryRaw<{ name: string | null; email: string | null }[]>`
      SELECT p.full_name AS name, p.email FROM account_memberships m JOIN profiles p ON p.user_id = m.user_id WHERE m.account_id = ${accountId}::uuid`;
    return { ...call, fields: settings.call_detail_fields, own: ownIdentities(people, [call.business, call.number_name]) };
  });
}

/** Fills one empty field, or stores a suggestion when the contact has something else. */
async function storeDetail(accountId: string, recordingId: string, contactId: string, callId: string, field: string, value: string): Promise<'filled' | 'suggested' | null> {
  const outcome = await fillEmptyContactField(databaseAdmin({ accountId, role: 'owner' }), accountId, contactId, field, value,
    { onWrite: (tx) => recordAiFieldChange(tx, { accountId, role: 'owner' }, contactId, field) });
  if (outcome === 'written') return 'filled';
  if (outcome !== 'different') return null;
  // A contact or recording that is being deleted has no row left to lock, and nothing is stored. What staff dismissed, or still
  // have to decide, is not asked again after the next call.
  const stored = await worker(accountId, (tx) => tx.$executeRaw`
    INSERT INTO ai_contact_suggestions(account_id, contact_id, call_id, recording_id, field, value)
    SELECT k.account_id, k.id, ${callId}::uuid, r.id, ${field}, ${value}
    FROM contacts k JOIN whatsapp_call_recordings r ON r.account_id = k.account_id AND r.id = ${recordingId}::uuid AND r.status = 'ready'
    WHERE k.account_id = ${accountId}::uuid AND k.id = ${contactId}::uuid AND NOT EXISTS (SELECT 1 FROM ai_contact_suggestions s
      WHERE s.account_id = k.account_id AND s.contact_id = k.id AND s.field = ${field} AND lower(s.value) = lower(${value}) AND s.status IN ('waiting', 'dismissed'))
    FOR KEY SHARE OF k, r
    ON CONFLICT DO NOTHING`);
  return stored ? 'suggested' : null;
}

/** The provider did not answer: the job runs again. */
class NotRead extends Error {
  constructor(reason: string) { super(`Call details not read: ${reason}`); }
}

/** 'ai.call_details': ends quietly when the switch, the setting, the text, the recording or the contact is gone, or the AI budget is used up. */
export async function handleCallDetailsJob(accountId: string, payload: { recordingId: string; request: unknown },
  meta: { attempts: number; maxAttempts: number }): Promise<void> {
  const { recordingId } = payload;
  const request = Number(payload.request);
  if (!Number.isInteger(request) || request < 1) return logAiEvent({ feature: 'call_details', reason: 'invalid_payload', accountId });
  if (!aiContactDetailsEnabled() || !aiDeploymentEnabled()) return;
  try {
    const call = await loadCall(accountId, recordingId, request);
    if (!call) return;
    const { labels, types } = await fieldInfo(accountId, call.fields);
    // A custom field that was deleted has no type, and is not looked for.
    const fields = call.fields.filter((field) => !field.startsWith('custom:') || types[field]);
    const modelFields = fields.filter((field) => field !== 'email');

    let heard: Record<string, string> = {};
    if (modelFields.length) {
      const result = await runAiTask({
        accountId, userId: null, role: 'owner', feature: 'call_details', promptVersion: CALL_DETAILS_PROMPT_VERSION,
        system: callDetailsPrompt(modelFields, labels), schema: callDetailsSchema, audience: 'staff', conversationId: call.conversation_id,
        // The start of a long call: that is where people say who they are.
        untrusted: [{ source: 'customer', label: 'call transcript', text: call.text.slice(0, FEATURE_BUDGETS.call_details.maxInputChars) }],
        sourceKey: `task:call-details:${recordingId}:${request}`,
      });
      if (result.ok) heard = typedLeadValues((await acceptExtracted(result.value, modelFields, CALL_DETAILS_MIN_CONFIDENCE)).values, types);
      else if ((result.reason === 'timeout' || result.reason === 'provider_error') && meta.attempts < meta.maxAttempts) throw new NotRead(result.reason);
    }
    const values = { ...customersOwn(heard, call.own, types),
      ...await extractContactPoints(call.text, fields.filter((field) => field === 'email'), (value) => value.length > VALUE_MAX || call.own.has(value)) };
    if (!Object.keys(values).length) return;

    // Read again: the model takes seconds, and a merge moves the call to the contact that stays.
    const [now] = await worker(accountId, (tx) => tx.$queryRaw<{ contact_id: string | null }[]>`
      SELECT contact_id::text AS contact_id FROM whatsapp_calls WHERE account_id = ${accountId}::uuid AND id = ${call.call_id}::uuid`);
    if (!now?.contact_id) return;
    const done: string[] = [];
    for (const [field, value] of Object.entries(values)) {
      const outcome = await storeDetail(accountId, recordingId, now.contact_id, call.call_id, field, value);
      if (outcome) done.push(`${outcome}:${field}`);
    }
    logAiEvent({ feature: 'call_details', reason: 'stored', accountId, flags: done });
  } catch (error) {
    if (error instanceof NotRead) throw error;
    // The queue stores a thrown message, and a database error can carry the row it was writing.
    logAiEvent({ feature: 'call_details', reason: 'store_failed', accountId, error });
    throw new Error('Call details not stored');
  }
}
