// Backlog 367: a monthly AI limit per team member, in AI tokens (what the workspace's own cap uses too: tokens count on every key,
// credits do not count on the workspace's own key). A member's own limit wins over the workspace's default for members; with neither
// there is no limit. Use is read from the usage ledger (usage_events.requested_by): settled calls plus live holds of the India-time
// month. Work nobody asked for (auto-replies, flows, automatic translation and so on) has no member and is never counted or held back.
//
// MEMBER_AI_LIMITS_ENABLED=true (exactly) on worker and web. Off: no limit is read or checked and the screen part is hidden; who
// asked is still recorded (recordAiMember), apart from the metering, so a missing column can never fail an AI call.

import type { PrismaClient } from '@prisma/client';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { BILLING_TIME_ZONE } from '@/lib/billing/usage';
import { MEMBER_LIMIT } from '@/lib/auth/errors';
import type { AccountRole } from '@/lib/auth/roles';
import { getLocaleT, memberEmailLocales } from '@/lib/i18n/email-locale';
import { deploymentLocale } from '@/lib/i18n/locales';
import { MIN_MONTHLY_TOKEN_LIMIT } from './defaults';
import { logAiEvent } from './log';
import { MAX_MONTHLY_TOKEN_CAP } from './settings';

export function memberAiLimitsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.MEMBER_AI_LIMITS_ENABLED === 'true';
}

/** The member's own limit was reached (402, like a plan limit; no usage notice). The message is in the member's language. */
export class AiMemberLimitError extends PlanLimitError {
  constructor(message: string) { super(message, MEMBER_LIMIT); }
}

/** The limit that counts for this member: their own, else the workspace's default; null when there is none. */
export async function memberTokenLimit(tx: TenantTransaction, accountId: string, userId: string): Promise<number | null> {
  const [row] = await tx.$queryRaw<{ value: bigint | null }[]>`SELECT COALESCE(
    (SELECT l.monthly_tokens FROM ai_member_limits l WHERE l.account_id=${accountId}::uuid AND l.user_id=${userId}::uuid),
    (SELECT s.member_monthly_tokens FROM ai_workspace_settings s WHERE s.account_id=${accountId}::uuid)) AS value`;
  return row?.value === null || row?.value === undefined ? null : Number(row.value);
}

/**
 * Throws AiMemberLimitError when `tokens` more would pass this member's limit; true when they have one. Live holds of their other calls
 * count; `sourceKey` is the call's own hold. Two calls cannot pass together when the caller holds the ledger's lock (reserveUsage).
 */
export async function checkMemberLimit(tx: TenantTransaction, accountId: string, userId: string, tokens: number, sourceKey = ''): Promise<boolean> {
  const limit = await memberTokenLimit(tx, accountId, userId);
  if (limit === null) return false;
  const [row] = await tx.$queryRaw<{ used: bigint }[]>`SELECT COALESCE(sum(quantity), 0)::bigint AS used FROM usage_events
    WHERE account_id=${accountId}::uuid AND requested_by=${userId}::uuid AND metric='ai_tokens' AND source_key<>${sourceKey}
      AND period=to_char(now() AT TIME ZONE ${BILLING_TIME_ZONE}, 'YYYY-MM')
      AND (state='settled' OR (state='reserved' AND reserved_at > now() - interval '15 minutes'))`;
  if (Number(row.used) + tokens <= limit) return true;
  const locale = (await memberEmailLocales(tx, accountId, [userId])).get(userId) ?? deploymentLocale();
  throw new AiMemberLimitError(getLocaleT(locale, 'AiFallback')('member_limit'));
}

/** Marks a held call as this member's, in the transaction that holds it. */
export async function holdForMember(tx: TenantTransaction, accountId: string, userId: string, sourceKey: string): Promise<void> {
  await tx.$executeRaw`UPDATE usage_events SET requested_by=${userId}::uuid
    WHERE account_id=${accountId}::uuid AND metric='ai_tokens' AND source_key=${sourceKey}`;
}

/**
 * Records who asked for a settled call, on its ledger entry and its ai_usage_log rows. In a transaction of its own and never throws:
 * a web process that runs before the migration only logs the failure, the call and its metering stand.
 */
export async function recordAiMember(accountId: string, userId: string, sourceKey: string, db: PrismaClient): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      await holdForMember(tx, accountId, userId, sourceKey);
      await tx.$executeRaw`UPDATE ai_usage_log SET requested_by=${userId}::uuid WHERE account_id=${accountId}::uuid AND source_key=${sourceKey}`;
    }, db);
  } catch (error) {
    logAiEvent({ feature: 'usage', reason: 'member_record_failed', accountId, error });
  }
}

export interface MemberLimitsView {
  /** The limit of every member without an own one; null = none. */
  default_limit: number | null;
  /** The workspace's members, most use first. `used`: AI tokens settled this month; `limit`: their own one, null = the default counts. */
  members: { user_id: string; name: string; role: AccountRole; used: number; limit: number | null }[];
}

/** Inside withTenant as an admin (ai_member_limits RLS). */
export async function readMemberLimits(tx: TenantTransaction, accountId: string): Promise<MemberLimitsView> {
  const [settings] = await tx.$queryRaw<{ value: bigint | null }[]>`SELECT member_monthly_tokens AS value FROM ai_workspace_settings WHERE account_id=${accountId}::uuid`;
  const rows = await tx.$queryRaw<{ user_id: string; name: string | null; role: AccountRole; used: bigint; own: bigint | null }[]>`
    SELECT m.user_id::text AS user_id, COALESCE(NULLIF(btrim(p.full_name), ''), p.email) AS name, m.role, COALESCE(u.used, 0)::bigint AS used, l.monthly_tokens AS own
    FROM account_memberships m
    LEFT JOIN profiles p ON p.user_id=m.user_id
    LEFT JOIN ai_member_limits l ON l.account_id=m.account_id AND l.user_id=m.user_id
    LEFT JOIN (SELECT requested_by, sum(quantity) AS used FROM usage_events
      WHERE account_id=${accountId}::uuid AND requested_by IS NOT NULL AND metric='ai_tokens' AND state='settled'
        AND period=to_char(now() AT TIME ZONE ${BILLING_TIME_ZONE}, 'YYYY-MM') GROUP BY requested_by) u ON u.requested_by=m.user_id
    WHERE m.account_id=${accountId}::uuid ORDER BY used DESC, name, m.user_id`;
  const limit = settings?.value ?? null;
  return {
    default_limit: limit === null ? null : Number(limit),
    members: rows.map((r) => ({ user_id: r.user_id, name: r.name ?? '', role: r.role, used: Number(r.used), limit: r.own === null ? null : Number(r.own) })),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface MemberLimitInput {
  /** null: the default of every member without an own limit. */
  userId: string | null;
  /** null takes the limit away. */
  tokens: number | null;
}

/** Reads a PUT body, exactly { user_id, monthly_tokens }; null when it is not valid. Pure. */
export function parseMemberLimit(body: unknown): MemberLimitInput | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { user_id: userId, monthly_tokens: tokens, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length) return null;
  if (userId !== null && !(typeof userId === 'string' && UUID.test(userId))) return null;
  if (tokens !== null && !(typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= MIN_MONTHLY_TOKEN_LIMIT && tokens <= MAX_MONTHLY_TOKEN_CAP)) return null;
  return { userId, tokens };
}

/** Sets or takes away one limit and audits it; false when the user is not a member of this workspace. Inside withTenant as an admin. */
export async function writeMemberLimit(tx: TenantTransaction, by: { accountId: string; userId: string }, input: MemberLimitInput): Promise<boolean> {
  const { accountId } = by;
  const { userId, tokens } = input;
  if (userId === null) {
    await tx.$executeRaw`INSERT INTO ai_workspace_settings(account_id, member_monthly_tokens, updated_by)
      VALUES(${accountId}::uuid, ${tokens}::bigint, ${by.userId}::uuid)
      ON CONFLICT (account_id) DO UPDATE SET member_monthly_tokens=EXCLUDED.member_monthly_tokens, updated_by=EXCLUDED.updated_by`;
  } else {
    const member = await tx.$queryRaw<unknown[]>`SELECT 1 FROM account_memberships WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
    if (!member.length) return false;
    if (tokens === null) {
      await tx.$executeRaw`DELETE FROM ai_member_limits WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
    } else {
      await tx.$executeRaw`INSERT INTO ai_member_limits(account_id, user_id, monthly_tokens, updated_by)
        VALUES(${accountId}::uuid, ${userId}::uuid, ${tokens}::bigint, ${by.userId}::uuid)
        ON CONFLICT (account_id, user_id) DO UPDATE SET monthly_tokens=EXCLUDED.monthly_tokens, updated_by=EXCLUDED.updated_by, updated_at=now()`;
    }
  }
  await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES(${accountId}::uuid, ${by.userId}::uuid, 'ai.member_limit_updated', ${userId ?? accountId}, ${JSON.stringify({ monthly_tokens: tokens })}::jsonb)`;
  return true;
}
