/**
 * What AI calls told us, for staff (ca2-a): the summary and captured fields of one call, the proposals that wait, a person's
 * decision on one of them, and what an agent's calls are searched for.
 *
 * The route has checked switch, session, role, permission and rate limit; here the member must also see the call
 * (voiceCallVisibleSql). A hidden call, one of another workspace and one that does not exist are all not_found. Quotes are a
 * caller's words: they leave only after an audit row names who asked, as the transcript does.
 *
 * The routes belong to calls, the values to contacts (custom roles): fields are read with View on contacts, and approved,
 * rejected and undone with Use. Without View a call gives its summary only. Who lets an agent write by itself needs Use too.
 *
 * A decision runs as the worker, in one transaction with the contact locked first: the value, the state and the audit row are
 * saved together. Audit rows name the call, the contact and the field, never a value. Nothing is logged.
 */
import { Prisma } from '@prisma/client';
import { areaRole, requireAreaRole, type RoleHolder } from '@/lib/auth/custom-roles';
import { can } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import { fieldType, type CustomFieldType } from '@/lib/contacts/custom-field-types';
import { CAPTURABLE_CONTACT_FIELDS, lockContactField, writeContactFieldTx } from '@/lib/contacts/field-write';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { loadPhoneMask, maskCallRow } from '@/lib/inbox/masking-apply';
import { voiceCallVisibleSql } from './call-list';
import type { VoiceOutcome, VoiceSentiment } from './capture-rules';
import { auditVoiceReview } from './review';
import { voiceSensitive } from './safety/sensitive';
import type { SettingsMember } from './settings';
import { requireVersion, settingsVersion } from './settings-version';

export type CaptureErrorCode = 'not_found' | 'already_decided' | 'no_contact' | 'value_changed' | 'field_gone' | 'not_undoable' | 'invalid_field';

/** A refusal the route may show: a code only. */
export class VoiceCaptureError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(readonly code: CaptureErrorCode) {
    super(code);
    this.name = 'VoiceCaptureError';
    this.status = code === 'not_found' ? 404 : code === 'invalid_field' ? 400 : 409;
  }
}

export type CaptureState = 'proposed' | 'written' | 'approved' | 'rejected' | 'undone';
export type CaptureReason = 'auto_off' | 'different' | 'low_confidence' | 'not_read_back' | 'no_contact';

export interface CapturedField {
  id: string;
  call_id: string;
  /** 'name' | 'email' | 'company' | 'city' | 'custom:<id>' */
  field: string;
  /** The custom field's name. Null for a built-in field, which the screen names, and for a custom field that was deleted. */
  label: string | null;
  type: CustomFieldType;
  /** What the caller said. Plain text a caller controls. */
  value: string;
  /** The contact's value now. Send it back as `seen_value` with an approval. */
  current_value: string | null;
  /** The value when this was heard; after a write, the one it replaced (what an undo restores). */
  old_value: string | null;
  confidence: number;
  turns: number[];
  /** The caller's words, as plain text. */
  quote: string;
  state: CaptureState;
  /** Why it waits, or waited, for a person. */
  reason: CaptureReason | null;
  contact: { id: string; name: string | null } | null;
  /** Null with a decided_at: written automatically. */
  decided_by: { id: string; name: string | null } | null;
  decided_at: string | null;
  created_at: string;
  /** Someone can still approve or reject it. can_approve and can_undo also ask what this member may do. */
  open: boolean;
  can_approve: boolean;
  can_undo: boolean;
}

export interface VoiceCallSummary { summary: string; outcome: VoiceOutcome; sentiment: VoiceSentiment; callback_at: string | null; created_at: string }
/**
 * `summary` is null while the call was not read (yet), `fields` for a member who may not view contacts. `health_topic`: the caller spoke
 * of health or safety. It is found when the page is read, and neither stored nor logged.
 */
export interface CallCapture { summary: VoiceCallSummary | null; fields: CapturedField[] | null; health_topic: boolean }
export interface WaitingCaptures { items: CapturedField[]; total: number; page: number; page_size: number }
export const CAPTURE_PAGE_SIZE = 25;

/** `role` is the member's level of calls; their level of contacts comes from the custom role. */
type CaptureMember = SettingsMember & Pick<RoleHolder, 'customRole'>;

type FieldRow = Omit<CapturedField, 'type' | 'contact' | 'decided_by' | 'decided_at' | 'created_at' | 'open' | 'can_approve' | 'can_undo'> & {
  field_type: string | null; contact_id: string | null; contact_name: string | null; written_contact_id: string | null;
  decided_by: string | null; decided_by_name: string | null; decided_at: Date | null; created_at: Date; total: number;
};

const VISIBLE = Prisma.raw(voiceCallVisibleSql('c'));
const FROM = Prisma.sql`FROM voice_captured_fields f
  JOIN voice_calls c ON c.account_id = f.account_id AND c.id = f.call_id
  LEFT JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
  LEFT JOIN custom_fields cf ON cf.account_id = f.account_id AND 'custom:' || cf.id::text = f.field
  LEFT JOIN contact_custom_values v ON v.account_id = f.account_id AND v.contact_id = c.contact_id AND v.custom_field_id = cf.id`;
/** Waits for a person who can still act on it. */
const WAITING = Prisma.sql`f.state = 'proposed' AND ct.id IS NOT NULL AND (cf.id IS NOT NULL OR f.field NOT LIKE 'custom:%')`;

async function fieldRows(tx: TenantTransaction, ctx: CaptureMember, where: Prisma.Sql, tail: Prisma.Sql): Promise<{ items: CapturedField[]; total: number }> {
  const rows = await tx.$queryRaw<FieldRow[]>(Prisma.sql`SELECT f.id::text AS id, f.call_id::text AS call_id, f.field, cf.field_name AS label, cf.field_type,
      f.proposed_value AS value, f.old_value, f.confidence::float8 AS confidence, f.turns, f.quote, f.state, f.reason,
      CASE f.field WHEN 'name' THEN ct.name WHEN 'email' THEN ct.email WHEN 'company' THEN ct.company WHEN 'city' THEN ct.city ELSE v.value END AS current_value,
      ct.id::text AS contact_id, ct.name AS contact_name, f.written_contact_id::text AS written_contact_id, f.decided_by::text AS decided_by,
      (SELECT p.full_name FROM profiles p WHERE p.user_id = f.decided_by LIMIT 1) AS decided_by_name, f.decided_at, f.created_at,
      count(*) OVER ()::int AS total
    ${FROM} WHERE f.account_id = ${ctx.accountId}::uuid AND ${VISIBLE} AND ${where} ${tail}`);
  const mask = await loadPhoneMask(tx, ctx);
  const contacts = areaRole(ctx, 'contacts');
  const mayWrite = contacts !== null && hasMinRole(contacts, 'agent');
  let total = 0;
  const items = rows.map(({ field_type, contact_id, contact_name, written_contact_id, decided_by, decided_by_name, decided_at, created_at, total: all, ...row }) => {
    total = all;
    const usable = contact_id !== null && (row.label !== null || !row.field.startsWith('custom:'));
    return {
      ...row, type: fieldType({ field_type: field_type ?? 'text' }),
      contact: maskCallRow({ contact: contact_id ? { id: contact_id, name: contact_name?.trim() || null } : null, remote_phone: null }, mask).contact,
      decided_by: decided_by ? { id: decided_by, name: decided_by_name?.trim() || null } : null,
      decided_at: decided_at?.toISOString() ?? null, created_at: created_at.toISOString(),
      open: usable && row.state === 'proposed',
      can_approve: mayWrite && usable && row.state === 'proposed',
      can_undo: mayWrite && usable && ['written', 'approved'].includes(row.state) && written_contact_id === contact_id && row.current_value === row.value,
    };
  });
  return { items, total };
}

export async function readCallCapture(ctx: CaptureMember, callId: string): Promise<CallCapture> {
  const found = await withTenant(ctx, async (tx) => {
    const [call] = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT 1 FROM voice_calls c WHERE c.account_id = ${ctx.accountId}::uuid AND c.id = ${callId}::uuid AND ${VISIBLE}`);
    if (!call) throw new VoiceCaptureError('not_found');
    const [summary] = await tx.$queryRaw<(Omit<VoiceCallSummary, 'callback_at' | 'created_at'> & { callback_at: Date | null; created_at: Date })[]>`
      SELECT summary, outcome, sentiment, callback_at, created_at FROM voice_call_summaries WHERE account_id = ${ctx.accountId}::uuid AND call_id = ${callId}::uuid`;
    const fields = areaRole(ctx, 'contacts')
      ? (await fieldRows(tx, ctx, Prisma.sql`f.call_id = ${callId}::uuid`, Prisma.sql`ORDER BY f.created_at, f.field`)).items : null;
    const said = await tx.$queryRaw<{ content: string }[]>`SELECT content FROM voice_call_turns
      WHERE account_id = ${ctx.accountId}::uuid AND call_id = ${callId}::uuid AND speaker = 'caller' ORDER BY seq`;
    return {
      health_topic: said.some(({ content }) => voiceSensitive(content).length > 0),
      summary: summary ? { ...summary, callback_at: summary.callback_at?.toISOString() ?? null, created_at: summary.created_at.toISOString() } : null,
      fields,
    };
  });
  if (found.summary || found.fields?.length || found.health_topic) await auditVoiceReview(ctx, callId, 'voice.capture.viewed');
  return found;
}

/** What waits, of all contacts or of one. */
const waiting = (contactId?: string) => (contactId ? Prisma.sql`${WAITING} AND c.contact_id = ${contactId}::uuid` : WAITING);

async function waitingTotal(tx: TenantTransaction, ctx: CaptureMember, contactId?: string): Promise<number> {
  const [{ n }] = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS n ${FROM}
    WHERE f.account_id = ${ctx.accountId}::uuid AND ${VISIBLE} AND ${waiting(contactId)}`);
  return n;
}

/** How many of them wait, and nothing else: no value leaves, so there is no audit row. 403 without View on contacts. */
export async function countWaitingCaptures(ctx: CaptureMember, contactId?: string): Promise<{ total: number }> {
  requireAreaRole(ctx, 'contacts', 'viewer');
  return { total: await withTenant(ctx, (tx) => waitingTotal(tx, ctx, contactId)) };
}

/** The proposals that wait, newest first, of the calls this member may see; with `contactId` those of one contact. 403 without View on contacts. */
export async function listWaitingCaptures(ctx: CaptureMember, page: number, contactId?: string): Promise<WaitingCaptures> {
  requireAreaRole(ctx, 'contacts', 'viewer');
  const { items, total } = await withTenant(ctx, async (tx) => {
    const found = await fieldRows(tx, ctx, waiting(contactId), Prisma.sql`ORDER BY f.created_at DESC, f.id DESC LIMIT ${CAPTURE_PAGE_SIZE} OFFSET ${page * CAPTURE_PAGE_SIZE}`);
    if (found.items.length || page === 0) return found;
    // A page past the end has no row to carry the total.
    return { items: [], total: await waitingTotal(tx, ctx, contactId) };
  });
  if (items.length) await auditVoiceReview(ctx, 'waiting', 'voice.capture.viewed');
  return { items, total, page, page_size: CAPTURE_PAGE_SIZE };
}

// ---- a person's decision --------------------------------------------------------------------------------------------

export type CaptureDecision = { action: 'approve'; seen_value: string | null } | { action: 'reject' } | { action: 'undo' };

const AUDIT = { approve: 'voice.field.approved', reject: 'voice.field.rejected', undo: 'voice.field.undone' } as const;
/** An empty field is empty however it is stored. */
const filled = (value: string | null): string | null => (value?.trim() ? value : null);

/**
 * approve: writes the value, but only while the contact still shows what the member saw (`seen_value`); else 409 value_changed.
 * Every decision is about what the contact holds, so all three need Use on contacts. 403 otherwise.
 * reject: the contact stays as it is. undo: puts the replaced value back, but only while the field holds what we wrote there.
 */
export async function decideCapture(ctx: CaptureMember, id: string, decision: CaptureDecision): Promise<CapturedField> {
  requireAreaRole(ctx, 'contacts', 'agent');
  const { accountId, userId } = ctx;
  const one = () => withTenant(ctx, async (tx) => (await fieldRows(tx, ctx, Prisma.sql`f.id = ${id}::uuid`, Prisma.empty)).items[0]);
  const seen = await one();
  if (!seen) throw new VoiceCaptureError('not_found');
  const contactId = seen.contact?.id ?? null;
  // As the member, not only as the workspace: the audit row then holds the member's address (withTenant reads it from the request).
  await withTenant(ctx, async (tx) => {
    // The contact before our own row, as everywhere: the second of two members waits here and then finds the row decided.
    const current = contactId ? await lockContactField(tx, accountId, contactId, seen.field) : null;
    const [row] = await tx.$queryRaw<{ state: CaptureState; proposed_value: string; old_value: string | null; written_contact_id: string | null; contact_id: string | null; call_id: string }[]>`
      SELECT f.state, f.proposed_value, f.old_value, f.written_contact_id::text AS written_contact_id, c.contact_id::text AS contact_id, f.call_id::text AS call_id
      FROM voice_captured_fields f JOIN voice_calls c ON c.account_id = f.account_id AND c.id = f.call_id
      WHERE f.account_id = ${accountId}::uuid AND f.id = ${id}::uuid FOR UPDATE OF f`;
    if (!row) throw new VoiceCaptureError('not_found');
    const undo = decision.action === 'undo';
    if (undo ? !['written', 'approved'].includes(row.state) : row.state !== 'proposed') throw new VoiceCaptureError(undo ? 'not_undoable' : 'already_decided');
    if (decision.action === 'reject') {
      await tx.$executeRaw`UPDATE voice_captured_fields SET state = 'rejected', decided_by = ${userId}::uuid, decided_at = now()
        WHERE account_id = ${accountId}::uuid AND id = ${id}::uuid`;
    } else {
      if (!current || !contactId) throw new VoiceCaptureError('no_contact');
      // Merged into another contact since: what the member saw was another contact's value.
      if (row.contact_id !== contactId) throw new VoiceCaptureError('value_changed');
      if (undo && (row.written_contact_id !== contactId || current.value !== row.proposed_value)) throw new VoiceCaptureError('value_changed');
      if (decision.action === 'approve' && filled(current.value) !== filled(decision.seen_value)) throw new VoiceCaptureError('value_changed');
      const stored = undo ? await writeContactFieldTx(tx, accountId, contactId, seen.field, row.old_value, { restore: true })
        : await writeContactFieldTx(tx, accountId, contactId, seen.field, row.proposed_value);
      if (stored !== 'written') throw new VoiceCaptureError('field_gone');
      if (undo) await tx.$executeRaw`UPDATE voice_captured_fields SET state = 'undone', decided_by = ${userId}::uuid, decided_at = now()
        WHERE account_id = ${accountId}::uuid AND id = ${id}::uuid`;
      else await tx.$executeRaw`UPDATE voice_captured_fields SET state = 'approved', old_value = ${current.value}, written_contact_id = ${contactId}::uuid,
          decided_by = ${userId}::uuid, decided_at = now()
        WHERE account_id = ${accountId}::uuid AND id = ${id}::uuid`;
    }
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${accountId}::uuid, ${userId}::uuid, ${AUDIT[decision.action]}, ${id},
        ${JSON.stringify({ call_id: row.call_id, contact_id: row.contact_id, field: seen.field })}::jsonb)`;
  }, getWorkerPrisma());
  const after = await one();
  // Erased a moment later.
  if (!after) throw new VoiceCaptureError('not_found');
  return after;
}

// ---- what an agent's calls are searched for -------------------------------------------------------------------------

export const MAX_CAPTURE_FIELDS = 20;
export interface CaptureSettings {
  fields: string[];
  /** Off: staff approve every value. */
  auto_write: boolean;
}
export interface CaptureSettingsPage {
  capture: CaptureSettings;
  can_edit: boolean;
  /** Everything that may be chosen. `label` is null for a built-in field. */
  options: { field: string; label: string | null; type: CustomFieldType }[];
  /** Of both stored values. A save sends it back. */
  version: string;
}

async function capturePage(tx: TenantTransaction, ctx: SettingsMember, agentId: string): Promise<CaptureSettingsPage> {
  const [row] = await tx.$queryRaw<CaptureSettings[]>`SELECT capture_fields AS fields, capture_auto_write AS auto_write FROM voice_agent_profiles
    WHERE account_id = ${ctx.accountId}::uuid AND agent_id = ${agentId}::uuid`;
  const custom = await tx.$queryRaw<{ id: string; name: string; field_type: string }[]>`SELECT id::text AS id, field_name AS name, field_type FROM custom_fields
    WHERE account_id = ${ctx.accountId}::uuid ORDER BY field_name, id`;
  const options = [
    ...CAPTURABLE_CONTACT_FIELDS.map((field) => ({ field: field as string, label: null, type: 'text' as const })),
    ...custom.map((field) => ({ field: `custom:${field.id}`, label: field.name, type: fieldType(field) })),
  ];
  // A custom field deleted since is left out.
  const fields = (row?.fields ?? []).filter((field) => options.some((option) => option.field === field));
  return {
    capture: { fields, auto_write: row?.auto_write ?? false }, can_edit: await can(tx, ctx, 'voice.settings'), options,
    version: settingsVersion([row?.fields ?? [], row?.auto_write ?? false]),
  };
}

/** `not_found` for an agent of another workspace, as for one that does not exist. */
export const getCaptureSettings = (ctx: SettingsMember, agentId: string): Promise<CaptureSettingsPage> => withTenant(ctx, async (tx) => {
  const [agent] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ai_agents WHERE account_id = ${ctx.accountId}::uuid AND id = ${agentId}::uuid`;
  if (!agent) throw new VoiceCaptureError('not_found');
  return capturePage(tx, ctx, agentId);
});

/**
 * Needs the plan feature, as the voice profile does. An agent without a profile gets one that is off. Two saves wait for each other at
 * the agent's row, also the first two, and the one with an older `version` gets 409 changed_elsewhere.
 */
export const saveCaptureSettings = (ctx: CaptureMember, agentId: string, input: CaptureSettings, version: string): Promise<CaptureSettingsPage> => withTenant(ctx, async (tx) => {
  const { accountId, userId } = ctx;
  const [agent] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ai_agents
    WHERE account_id = ${accountId}::uuid AND id = ${agentId}::uuid FOR NO KEY UPDATE`;
  if (!agent) throw new VoiceCaptureError('not_found');
  await requireFeature(tx, accountId, 'voice_agent');
  const { options, capture: before, version: current } = await capturePage(tx, ctx, agentId);
  requireVersion(current, version);
  if (input.fields.some((field) => !options.some((option) => option.field === field))) throw new VoiceCaptureError('invalid_field');
  if (input.auto_write && !before.auto_write) requireAreaRole(ctx, 'contacts', 'agent');
  await tx.$executeRaw`INSERT INTO voice_agent_profiles(account_id, agent_id, capture_fields, capture_auto_write, updated_by)
    VALUES(${accountId}::uuid, ${agentId}::uuid, ${input.fields}::text[], ${input.auto_write}, ${userId}::uuid)
    ON CONFLICT (account_id, agent_id) DO UPDATE SET capture_fields = EXCLUDED.capture_fields, capture_auto_write = EXCLUDED.capture_auto_write,
      updated_by = EXCLUDED.updated_by`;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES(${accountId}::uuid, ${userId}::uuid, 'voice.capture.updated', ${agentId},
      ${JSON.stringify({ fields: input.fields, auto_write: input.auto_write, auto_write_before: before.auto_write })}::jsonb)`;
  return capturePage(tx, ctx, agentId);
});
