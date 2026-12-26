/**
 * A03 (236): email and push for "a chat was assigned to you", behind INBOX_TEAM_TOOLS_ENABLED and each member's own choice
 * (conversation_assigned, both off until they turn them on). The in-app alert is made by the trigger on_conversation_assigned
 * and is not touched here.
 *
 * One inbox.assignment_alert job is queued in the transaction that assigns, due 30 seconds later: by the trigger
 * queue_assignment_alert (20270413220400) for one chat, by bulk-actions.ts for several. The job, as the member, counts the
 * open chats that are still theirs by that very assignment and that they may see, so a quick reassignment tells only the last
 * member, once. A repeated job adds nothing (dedupe keys). Fixed text in the member's language: no customer name, number or
 * message is stored, sent or logged.
 */
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { getLocaleT, staffEmailLocale } from '@/lib/i18n/email-locale';
import { createNotification } from '@/lib/inbox/notify';
import { teamToolsEnabled } from '@/lib/inbox/team-tools';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { conversationLink } from './emit';

export const ASSIGNMENT_ALERT_JOB = 'inbox.assignment_alert';
export const ASSIGNMENT_ALERT_DELAY_SECONDS = 30;
/** Every part of a bulk action but the last: a slow one is then told by its last part, with the whole number. It counts only when that part gave this member nothing. */
export const BULK_PART_DELAY_SECONDS = 300;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Far above MAX_BULK_CONVERSATIONS / BULK_CHUNK. */
const MAX_PARTS = 100;

interface Assignment {
  agentId: string;
  conversationIds: string[];
  /** created_at of the assignment in conversation_handling_events, with its microseconds. */
  at: string;
  /** One bulk action writes in several transactions, each with its own job. */
  bulk: { id: string; part: number; parts: number } | null;
}

const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const isPart = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_PARTS;

function parse(payload: Record<string, unknown>): Assignment {
  const { agentId, conversationIds, at, bulkId, part, parts } = payload;
  if (!isUuid(agentId) || !Array.isArray(conversationIds) || !conversationIds.length || !conversationIds.every(isUuid)
    || typeof at !== 'string' || at.length > 40 || !Number.isFinite(Date.parse(at))) throw new Error('Invalid assignment alert job');
  if (bulkId === undefined) return { agentId, conversationIds, at, bulk: null };
  if (!isUuid(bulkId) || !isPart(part) || !isPart(parts) || part >= parts) throw new Error('Invalid assignment alert job');
  return { agentId, conversationIds, at, bulk: { id: bulkId, part, parts } };
}

const bulkKey = (bulkId: string, part: number) => `assignment-alert-bulk:${bulkId}:${part}`;

/** Queues the one alert of a bulk assignment, in the transaction of each chunk; nothing for the member's own action or without their choice. */
export async function queueBulkAssignmentAlert(tx: TenantTransaction, input: {
  accountId: string; actorUserId: string; agentId: string; conversationIds: string[]; bulkId: string; part: number; parts: number;
}): Promise<void> {
  const { accountId, agentId, conversationIds, bulkId, part, parts } = input;
  if (!teamToolsEnabled() || !conversationIds.length || agentId.toLowerCase() === input.actorUserId.toLowerCase()) return;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
    SELECT ${ASSIGNMENT_ALERT_JOB},${accountId}::uuid,${JSON.stringify({ agentId, conversationIds, bulkId, part, parts })}::jsonb || jsonb_build_object('at', now()),
      ${bulkKey(bulkId, part)},clock_timestamp() + make_interval(secs => ${part === parts - 1 ? ASSIGNMENT_ALERT_DELAY_SECONDS : BULK_PART_DELAY_SECONDS}::integer),5
    WHERE EXISTS (SELECT 1 FROM notification_preferences p WHERE p.account_id=${accountId}::uuid AND p.user_id=${agentId}::uuid
      AND p.event='conversation_assigned' AND (p.email OR p.push))
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

/** 'later': a later part of the same bulk action tells about this one too. */
export type AssignmentAlertResult = 'off' | 'stale' | 'later' | 'told';

export async function runAssignmentAlert(accountId: string, payload: Record<string, unknown>): Promise<AssignmentAlertResult> {
  const job = parse(payload);
  if (!teamToolsEnabled()) return 'off';
  const { agentId, bulk } = job;
  return withTenant({ accountId, userId: agentId, role: 'viewer', clientIp: null }, async (tx) => {
    const [member] = await tx.$queryRaw<{ language: string | null; workspace_language: string | null }[]>`
      SELECT mp.language, a.default_language AS workspace_language, set_config('app.account_role', m.role, true) AS role
      FROM account_memberships m JOIN accounts a ON a.id=m.account_id
      LEFT JOIN member_preferences mp ON mp.account_id=m.account_id AND mp.user_id=m.user_id
      WHERE m.account_id=${accountId}::uuid AND m.user_id=${agentId}::uuid`;
    if (!member) return 'stale';

    let assignments = [job];
    if (bulk) {
      const keys = Array.from({ length: bulk.parts }, (_, part) => bulkKey(bulk.id, part));
      assignments = (await tx.$queryRaw<{ payload: Record<string, unknown> }[]>`
        SELECT payload FROM jobs WHERE tenant_id=${accountId}::uuid AND dedupe_key = ANY(${keys}::text[])`).map((row) => parse(row.payload));
      // The newest part speaks for all, so parts written a few seconds apart are still one alert with the whole number.
      if (assignments.some((other) => other.bulk!.part > bulk.part)) return 'later';
    }
    const ids = assignments.flatMap((a) => a.conversationIds), times = assignments.flatMap((a) => a.conversationIds.map(() => a.at));
    // Still open and theirs, visible to them (role, channels, custom role), and not given to them again since: that has its own alert, or
    // none when they took the chat themselves.
    const chats = await tx.$queryRaw<{ id: string }[]>`
      SELECT c.id::text AS id FROM unnest(${ids}::uuid[], ${times}::text[]) AS given(id, at)
      JOIN conversations c ON c.account_id=${accountId}::uuid AND c.id=given.id
      WHERE c.assigned_agent_id=${agentId}::uuid AND c.status<>'closed' AND ${conversationVisible('c')}
        AND NOT EXISTS (SELECT 1 FROM conversation_handling_events e WHERE e.account_id=c.account_id AND e.conversation_id=c.id
          AND e.kind='assigned' AND e.to_user_id=${agentId}::uuid AND e.created_at > given.at::timestamptz)`;
    if (!chats.length) return 'stale';

    const one = chats.length === 1 ? chats[0].id : null;
    await createNotification(tx, {
      accountId, userIds: [agentId], event: 'conversation_assigned', skipInAppUserIds: [agentId],
      title: getLocaleT(staffEmailLocale(member.language, member.workspace_language), 'NotificationEvents')('conversation_assigned.alert', { count: chats.length }),
      link: one ? conversationLink(one) : '/inbox',
      conversationId: one,
      chatCount: one ? null : chats.length,
      dedupeKey: bulk ? `assignment-bulk:${bulk.id}` : `assignment:${job.conversationIds[0]}:${job.at}`,
    });
    return 'told';
  }, getWorkerPrisma());
}
