// What the three writers of ai_crm_proposals share (v3.4-e): the job that makes them, the decision of a member and the write to the CRM.
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { CrmLogCode } from './providers';
import { queueCrmSyncTx } from './sync-queue';

export const PROPOSAL_STATUSES = ['waiting', 'dismissed', 'expired', 'queued', 'applied', 'changed_meanwhile', 'failed', 'unknown'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
/** ai_crm_proposals.code: a code of the CRM log, or one only a proposal has. */
export type ProposalCode = CrmLogCode | 'not_listed' | 'not_proven' | 'record_missing' | 'replaced';
export const UNDO_DAYS = 30;
/** Values written without asking in 24 hours, for the whole workspace. */
export const AUTO_PER_DAY = 20;

/** Queues the write. A proposal can be accepted again after it went back to waiting, so its key carries the time of the decision. */
export const queueProposalTx = (tx: TenantTransaction, accountId: string, connectionId: string, proposalId: string, decidedAt: Date): Promise<boolean> =>
  queueCrmSyncTx(tx, { accountId, connectionId, kind: 'ai_update', subjectId: proposalId,
    dedupeKey: `crm:${connectionId}:ai_update:${proposalId}:${decidedAt.getTime()}` });

/** SQL: the contact `p` writes from their own number in the WhatsApp chat `v`; a username contact and every other channel have only a typed number. */
export const ownNumberChat = Prisma.sql`(p.wa_username IS NULL AND COALESCE(v.channel, 'whatsapp')='whatsapp')`;
/** SQL: the digits that can prove the record of link `l`; none for a record that may hold them only because we wrote them there (as record-refresh.ts). */
export const provingDigits = Prisma.sql`CASE WHEN l.origin='found' AND l.push_seq > 0 THEN '' ELSE COALESCE(p.phone_normalized, '') END`;
