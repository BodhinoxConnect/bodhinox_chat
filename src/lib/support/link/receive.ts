// Inbound support-link events (SOP -> chat): POST /api/support-link/v1/events after the signature check.
// The receipt (support_link_receipts, dedupe on event_id), the change to the member's thread
// (crm_support_link_apply: projection columns, a system status line or a staff reply), the requester's
// notification and the audit row all commit in one transaction as the worker role, scoped to the
// event's workspace. A repeated event_id changes nothing. 409 unknown_conversation and 422 invalid roll
// the receipt back so a later redelivery is applied. Logs carry a code and the event id, never content.

import { withTenant } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { createNotification } from '@/lib/inbox/notify';
import { getT } from '@/lib/i18n/translate';

export const SOP_KINDS = ['ticket.queued', 'ticket.assigned', 'staff.message.created', 'ticket.status', 'csat.requested',
  'ticket.viewed', 'ping'] as const;
export type SopKind = (typeof SOP_KINDS)[number];

export class LinkError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = 'LinkError';
  }
}
const invalid = () => new LinkError(422, 'invalid');

export interface LinkEnvelope {
  event_id: string; kind: SopKind; occurred_at: string; account_id: string | null; conversation_id: string | null;
  seq: number | null; data: Record<string, unknown>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The envelope of a support -> chat event, or LinkError 422. */
export function parseEnvelope(value: unknown): LinkEnvelope {
  if (!isObj(value) || !isObj(value.data)) throw invalid();
  if (!(SOP_KINDS as readonly unknown[]).includes(value.kind)) throw invalid();
  const id = (v: unknown, optional: boolean) => {
    if ((v === undefined || v === null) && optional) return null;
    if (typeof v !== 'string' || !UUID.test(v)) throw invalid();
    return v.toLowerCase();
  };
  const occurred = typeof value.occurred_at === 'string' && value.occurred_at.length <= 40 ? new Date(value.occurred_at) : new Date(NaN);
  if (Number.isNaN(occurred.getTime())) throw invalid();
  const seq = value.seq === undefined || value.seq === null ? null : value.seq;
  if (seq !== null && (!Number.isSafeInteger(seq) || (seq as number) < 0)) throw invalid();
  const env: LinkEnvelope = {
    event_id: id(value.event_id, false)!, kind: value.kind as SopKind, occurred_at: occurred.toISOString(),
    account_id: id(value.account_id, true), conversation_id: id(value.conversation_id, true), seq: seq as number | null,
    data: value.data,
  };
  if (env.kind !== 'ping' && (!env.account_id || !env.conversation_id)) throw invalid();
  return env;
}

/** Where a support notification opens the member's thread (the Support panel reads ?support=<id>). */
export const supportThreadLink = (conversationId: string) => `/dashboard?support=${conversationId}`;

const t = getT('SupportLink.notifications');

interface ApplyResult { requester: string; ticket_key: string | null; event: string | null; notify: string | null; changed: boolean }

const AUDIT: Partial<Record<SopKind, string>> = {
  'staff.message.created': 'support.replied', 'ticket.status': 'support.status', 'ticket.viewed': 'support.viewed',
};

function codeOf(error: unknown): string | null {
  const message = error instanceof Error ? error.message : '';
  return /\bunknown_conversation\b/.test(message) ? 'unknown_conversation' : /\binvalid\b/.test(message) ? 'invalid' : null;
}

/** Applies one verified envelope. Returns { duplicate }; throws LinkError 409/422 (nothing kept). */
export async function receiveEnvelope(env: LinkEnvelope): Promise<{ duplicate: boolean }> {
  const db = getWorkerPrisma();
  if (env.kind === 'ping') {
    const inserted = await db.$executeRaw`INSERT INTO support_link_receipts(event_id) VALUES (${env.event_id}::uuid) ON CONFLICT DO NOTHING`;
    return { duplicate: inserted === 0 };
  }
  const accountId = env.account_id!;
  const conversationId = env.conversation_id!;
  try {
    return await withTenant({ accountId }, async (tx) => {
      const inserted = await tx.$executeRaw`INSERT INTO support_link_receipts(event_id) VALUES (${env.event_id}::uuid) ON CONFLICT DO NOTHING`;
      if (!inserted) return { duplicate: true };
      const [row] = await tx.$queryRaw<{ r: ApplyResult }[]>`SELECT crm_support_link_apply(${accountId}::uuid,
        ${conversationId}::uuid, ${env.kind}, ${JSON.stringify(env.data)}::jsonb) AS r`;
      const r = row.r;
      const key = r.ticket_key ?? '';
      if (r.notify) {
        const name = typeof env.data.display_name === 'string' ? env.data.display_name.trim().split(/\s+/)[0].slice(0, 80) : '';
        // The requester only (never teammates who can read the thread); no message text.
        await createNotification(tx, {
          accountId, userIds: [r.requester], event: 'support_update', title: t(r.notify, { key, name }),
          link: supportThreadLink(conversationId), dedupeKey: `support-link:${env.event_id}`,
        });
      }
      const action = AUDIT[env.kind];
      if (action && (r.changed || env.kind === 'ticket.viewed')) {
        const message = isObj(env.data.message) ? env.data.message : null;
        const metadata: Record<string, unknown> = {
          agent_ref: typeof env.data.agent_ref === 'string' ? env.data.agent_ref.slice(0, 100) : null, ticket_key: key || null,
          ...(env.kind === 'staff.message.created' ? { chars: typeof message?.body === 'string' ? message.body.length : 0 } : {}),
          ...(env.kind === 'ticket.status' ? { status: env.data.status } : {}),
        };
        await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
          VALUES (${accountId}::uuid, NULL, ${action}, ${conversationId}, ${JSON.stringify(metadata)}::jsonb)`;
      }
      return { duplicate: false };
    }, db);
  } catch (error) {
    const code = codeOf(error);
    if (code === 'unknown_conversation') throw new LinkError(409, code);
    if (code === 'invalid') throw new LinkError(422, code);
    throw error;
  }
}
