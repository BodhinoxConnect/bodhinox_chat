/**
 * What a member sees of the CRM values the AI proposed in a chat, and accept, dismiss and undo (v3.4-e). Server only.
 *
 * Who: agents and above who may see the chat (conversationVisible); the database asks for an agent again. The browser names a proposal and
 * nothing else: the record comes from the contact's own link, the field and the value from the stored row. Phone numbers inside a value or the
 * customer's words are masked for a masked member. A proposal read from a message hidden from the member is not found: its value is what the
 * message says.
 * A decision and its crm.sync job are one transaction. The write itself is in src/lib/integrations/crm/push-proposal.ts.
 */
import type { AccountRole } from '@/lib/auth/roles';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';
import { conversationVisible, messageNotHidden } from '@/lib/inbox/visibility-sql';
import { currentAiField, fitValue, parseAiWriteFields, type CrmAiFieldType } from '@/lib/integrations/crm/ai-write-fields';
import { crmWorkerTx } from '@/lib/integrations/crm/connection';
import { queueProposalTx, UNDO_DAYS, type ProposalStatus } from '@/lib/integrations/crm/proposal-store';
import type { CrmConnectionStatus, CrmProvider } from '@/lib/integrations/crm/providers';
import { crmAdapter, crmAvailable } from '@/lib/integrations/crm/registry';
import { auditTx } from '@/lib/payments/ledger';
import { isUniqueViolation } from './assess/repo';
import { aiCrmWriteEnabled } from './crm-reply-flags';

export interface CrmProposalMember { accountId: string; userId: string; role: AccountRole }

export interface CrmProposalDto {
  id: string;
  provider: CrmProvider;
  field: string;
  type: CrmAiFieldType;
  /** What the CRM held when the proposal was made, or just before it was written. Null: empty. A choice is given by its label. */
  current: string | null;
  value: string | null;
  /** The customer's own words. Null for an undo or a deleted message. */
  reason: string | null;
  message_id: string | null;
  status: ProposalStatus;
  /** Why it was not written: a code of Crm.codes, or not_listed, not_proven, record_missing, replaced. */
  code: string | null;
  auto: boolean;
  /** False: the CRM does not find this record, alone, under the customer's own WhatsApp number, so nothing proves whose record it is. */
  record_proven: boolean;
  is_undo: boolean;
  can_decide: boolean;
  /** available: "Put back the old value". manual: the field was empty (`current` null) or held a choice the CRM no longer lists: link to the record instead. */
  undo: 'available' | 'manual' | null;
  decided_by: string | null;
  created_at: string;
  applied_at: string | null;
}

interface Row {
  id: string; connection_id: string; contact_id: string; conversation_id: string; provider: CrmProvider; connection: CrmConnectionStatus; external_id: string; field: string;
  field_type: CrmAiFieldType; new_value: string | null; old_value: string | null; reason: string | null; message_id: string | null; status: ProposalStatus;
  code: string | null; auto: boolean; record_proven: boolean; undo_of: string | null; decided_by: string | null; created_at: Date; applied_at: Date | null;
  undone: boolean; undoable: boolean; lost: boolean; ai_write_fields: unknown; field_map: unknown; chat_link_field: string | null; external_object: string | null;
}
const LIST_LIMIT = 30;

const rowsTx = (tx: TenantTransaction, accountId: string, by: { conversationId?: string; id?: string }) => tx.$queryRaw<Row[]>`
  SELECT a.id::text AS id, a.connection_id::text AS connection_id, a.contact_id::text AS contact_id, a.conversation_id::text AS conversation_id, c.provider,
    c.status AS connection, a.external_id, a.field, a.field_type, a.new_value, a.old_value, a.reason,
    m.id::text AS message_id, a.status, a.code, a.auto, a.record_proven, a.undo_of::text AS undo_of, a.decided_by::text AS decided_by, a.created_at, a.applied_at,
    EXISTS (SELECT 1 FROM ai_crm_proposals u WHERE u.account_id=a.account_id AND u.undo_of=a.id AND u.status IN ('waiting','queued','unknown','applied')) AS undone,
    COALESCE(a.applied_at > now() - make_interval(days => ${UNDO_DAYS}::int), false) AS undoable,
    a.status='queued' AND a.updated_at < now() - interval '1 hour' AS lost, c.ai_write_fields, c.field_map, c.chat_link_field, l.external_object
  FROM ai_crm_proposals a
  JOIN conversations v ON v.account_id=a.account_id AND v.id=a.conversation_id
  JOIN crm_connections c ON c.account_id=a.account_id AND c.id=a.connection_id
  LEFT JOIN crm_record_links l ON l.account_id=a.account_id AND l.connection_id=a.connection_id AND l.contact_id=a.contact_id
  LEFT JOIN messages m ON m.account_id=a.account_id AND m.id=a.message_id${messageNotHidden('m')}
  WHERE a.account_id=${accountId}::uuid AND (${by.conversationId ?? null}::uuid IS NULL OR a.conversation_id=${by.conversationId ?? null}::uuid)
    AND (${by.id ?? null}::uuid IS NULL OR a.id=${by.id ?? null}::uuid) AND ${conversationVisible('v')}
    AND (a.message_id IS NULL OR m.id IS NOT NULL)
    AND (a.status IN ('waiting','queued','unknown') OR a.created_at > now() - make_interval(days => ${UNDO_DAYS}::int) OR a.applied_at > now() - make_interval(days => ${UNDO_DAYS}::int))
  ORDER BY (a.status IN ('waiting','queued','unknown')) DESC, a.created_at DESC, a.id LIMIT ${LIST_LIMIT}`;

/** The last hour's queued one has a job; an older one lost it and may be accepted again (its send record still stops a second write). */
const decidable = (row: Row) => row.status === 'waiting' || row.lost;
const undoOf = (row: Row): CrmProposalDto['undo'] => {
  if (row.status !== 'applied' || row.undo_of || row.undone || !row.undoable || row.old_value === row.new_value) return null;
  const field = parseAiWriteFields(row.ai_write_fields).find((entry) => entry.name === row.field);
  return row.old_value === null || (field?.type === 'choice' && fitValue(field, row.old_value) !== row.old_value) ? 'manual' : 'available';
};

/** The proposals of a chat, open ones first; null when the chat does not exist or is not this member's. */
export async function listCrmProposals(member: CrmProposalMember, conversationId: string): Promise<CrmProposalDto[] | null> {
  return withTenant(member, async (tx) => {
    const [chat] = await tx.$queryRaw<{ id: string }[]>`SELECT v.id::text AS id FROM conversations v
      WHERE v.account_id=${member.accountId}::uuid AND v.id=${conversationId}::uuid AND ${conversationVisible('v')}`;
    if (!chat) return null;
    // Dismissed, replaced and expired ones are over: nobody has to see them again.
    const rows = (await rowsTx(tx, member.accountId, { conversationId })).filter((row) => crmAvailable(row.provider) && row.status !== 'dismissed' && row.status !== 'expired');
    if (!rows.length) return [];
    const masked = await loadPhoneMask(tx, member);
    const text = (value: string | null) => (value && masked ? maskPhonesInText(value) : value);
    return rows.map((row): CrmProposalDto => {
      const field = parseAiWriteFields(row.ai_write_fields).find((entry) => entry.name === row.field);
      const shown = (value: string | null) => text((row.field_type === 'choice' && field?.options?.find((option) => option.value === value)?.label) || value);
      return {
        id: row.id, provider: row.provider, field: field?.label ?? row.field, type: row.field_type, current: shown(row.old_value), value: shown(row.new_value),
        reason: text(row.reason), message_id: row.message_id, status: row.status, code: row.code, auto: row.auto, record_proven: row.record_proven,
        is_undo: row.undo_of !== null, can_decide: decidable(row), undo: undoOf(row), decided_by: row.decided_by,
        created_at: row.created_at.toISOString(), applied_at: row.applied_at?.toISOString() ?? null,
      };
    });
  });
}

export const CRM_PROPOSAL_ACTIONS = ['accept', 'dismiss', 'undo'] as const;
export type CrmProposalAction = (typeof CRM_PROPOSAL_ACTIONS)[number];
/**
 * 'decided': somebody was first. 'not_listed': an admin took the field off the list. 'reconnect_needed': the CRM connection needs a new sign-in.
 * 'not_undoable': nothing to put back (empty before, older than 30 days, put back already). 'open': another value for this field is waiting or
 * being written in this chat.
 */
export type CrmProposalResult = 'ok' | 'not_found' | 'decided' | 'not_listed' | 'reconnect_needed' | 'not_undoable' | 'open';

export async function decideCrmProposal(member: CrmProposalMember, id: string, action: CrmProposalAction): Promise<CrmProposalResult> {
  if (!aiCrmWriteEnabled()) return 'not_found';
  const { accountId, userId } = member;
  const usable = (row: Row): CrmProposalResult => row.connection !== 'active' ? 'reconnect_needed'
    : currentAiField(row.provider, crmAdapter(row.provider).coreFields, row.field, row)?.type === row.field_type ? 'ok' : 'not_listed';
  const audit = (tx: TenantTransaction, row: Row) => auditTx(tx, accountId, userId, `ai.crm_proposal_${action}`, row.id, { provider: row.provider, field: row.field });
  const seen = await withTenant(member, async (tx): Promise<{ result: CrmProposalResult; undo?: Row }> => {
    const [row] = await rowsTx(tx, accountId, { id });
    if (!row || !crmAvailable(row.provider)) return { result: 'not_found' };
    if (action === 'undo') {
      if (undoOf(row) !== 'available') return { result: 'not_undoable' };
      const result = usable(row);
      return result === 'ok' ? { result, undo: row } : { result };
    }
    if (action === 'dismiss' ? row.status !== 'waiting' : !decidable(row)) return { result: 'decided' };
    if (action === 'accept') {
      const result = usable(row);
      if (result !== 'ok') return { result };
    }
    // The second of two members waits here and then finds it decided.
    const [taken] = await tx.$queryRaw<{ decided_at: Date }[]>`UPDATE ai_crm_proposals
      SET status=${action === 'accept' ? 'queued' : 'dismissed'}, code=NULL, decided_by=${userId}::uuid, decided_at=now(), updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND (status='waiting' OR (${action === 'accept'}::boolean AND status='queued' AND updated_at < now() - interval '1 hour'))
      RETURNING decided_at`;
    if (!taken) return { result: 'decided' };
    if (action === 'accept') await queueProposalTx(tx, accountId, row.connection_id, id, taken.decided_at);
    await audit(tx, row);
    return { result: 'ok' };
  });
  const old = seen.undo;
  if (!old) return seen.result;
  // Members may not insert proposals, so the undo is made by the worker role, after the checks above on the member's own.
  try {
    return await crmWorkerTx(accountId, async (tx): Promise<CrmProposalResult> => {
      const [first] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM ai_crm_proposals
        WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='applied' FOR UPDATE`;
      if (!first) return 'not_undoable';
      const [made] = await tx.$queryRaw<{ id: string; decided_at: Date }[]>`
        INSERT INTO ai_crm_proposals(account_id, connection_id, contact_id, conversation_id, external_id, field, field_type, new_value, old_value, status,
          record_proven, undo_of, decided_by, decided_at)
        SELECT account_id, connection_id, contact_id, conversation_id, external_id, field, field_type, old_value, new_value, 'queued', record_proven, id, ${userId}::uuid, now()
        FROM ai_crm_proposals a WHERE a.account_id=${accountId}::uuid AND a.id=${id}::uuid AND NOT EXISTS (SELECT 1 FROM ai_crm_proposals u
          WHERE u.account_id=a.account_id AND u.undo_of=a.id AND u.status IN ('waiting','queued','unknown','applied'))
        RETURNING id::text AS id, decided_at`;
      if (!made) return 'not_undoable';
      await queueProposalTx(tx, accountId, old.connection_id, made.id, made.decided_at);
      await audit(tx, old);
      return 'ok';
    });
  } catch (error) {
    if (isUniqueViolation(error)) return 'open';
    throw error;
  }
}
