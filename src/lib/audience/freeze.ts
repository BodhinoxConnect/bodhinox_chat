// ============================================================
// Freeze a segment (v3.1-b, AUDIENCE_TOOLS_ENABLED): copy the people a live
// segment matches now into an ordinary list named with the date. Up to
// FREEZE_INLINE_MAX people are copied in the request; a larger segment gets
// its list at once ('pending') and the audience.freeze_segment job fills it.
// Opted-out and blocked people are copied like into any list; the campaign
// rules leave them out at send time.
// ============================================================

import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { assertFilterReferences, AudienceFilterError, AudienceNotFoundError, compileAudienceFilter, type AudienceFilter } from './filter';
import { requireListRoom, type ContactList } from './lists';
import { loadSegmentFilter } from './segments';

export const FREEZE_INLINE_MAX = 5000;
export const FREEZE_JOB = 'audience.freeze_segment';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One statement, so one moment: the list equals the segment at that instant, and a failed copy leaves nothing behind. */
function copyMembers(tx: TenantTransaction, accountId: string, listId: string, filter: AudienceFilter): Promise<number> {
  return tx.$executeRaw(Prisma.sql`
    INSERT INTO contact_list_members(account_id,list_id,contact_id)
    SELECT c.account_id, ${listId}::uuid, c.id FROM contacts c WHERE ${compileAudienceFilter(accountId, filter)}
    ON CONFLICT DO NOTHING`);
}

/**
 * Freezes one segment of the workspace. `queued`: the list exists but is still 'pending'; its people are the segment's
 * when the job runs, normally seconds later. Above `inlineMax` people the copy is queued.
 */
export function freezeSegment(ctx: TenantContext, segmentId: string, now = new Date(), inlineMax = FREEZE_INLINE_MAX): Promise<{ list: ContactList; queued: boolean }> {
  return withTenant(ctx, async (tx) => {
    // Locked like a campaign build: the filter stays as read, and a segment archived by the plan is refused.
    const filter = await loadSegmentFilter(tx, ctx.accountId, segmentId, { lock: true });
    const [segment] = await tx.$queryRaw<{ name: string }[]>`
      SELECT name FROM segments WHERE account_id=${ctx.accountId}::uuid AND id=${segmentId}::uuid`;
    if (!segment) throw new AudienceNotFoundError('Segment is unavailable in this workspace');
    await assertFilterReferences(tx, ctx.accountId, filter);
    await requireListRoom(tx, ctx.accountId);
    // Counted only as far as needed. People added between this count and the copy may take an inline copy a little past
    // inlineMax; the transaction timeout bounds that, and a copy that hits it leaves no list.
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM (SELECT 1 FROM contacts c WHERE ${compileAudienceFilter(ctx.accountId, filter)} LIMIT ${inlineMax + 1}) s`);
    const queued = n > inlineMax;

    const day = ` ${now.toISOString().slice(0, 10)}`;
    let list: ContactList | undefined;
    // Frozen twice in a day, or a name already taken: "Name 2027-03-22 (2)" up to "(9)". A long name is cut, never the date.
    for (let i = 1; i <= 9 && !list; i++) {
      const suffix = day + (i === 1 ? '' : ` (${i})`);
      [list] = await tx.$queryRaw<ContactList[]>`
        INSERT INTO contact_lists(account_id,user_id,name,freeze_state)
        VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${segment.name.slice(0, 100 - suffix.length) + suffix},${queued ? 'pending' : null})
        ON CONFLICT (account_id,name) DO NOTHING RETURNING id::text, name, created_at, 0 AS member_count, freeze_state`;
    }
    if (!list) throw new AudienceFilterError('A list with this name already exists');

    if (queued)
      // In the same transaction as the list, so neither exists without the other.
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
        VALUES(${FREEZE_JOB},${ctx.accountId}::uuid,${JSON.stringify({ listId: list.id, segmentId })}::jsonb,${`audience-freeze:${list.id}`},3)`;
    else list.member_count = await copyMembers(tx, ctx.accountId, list.id, filter);

    const metadata = { segment_id: segmentId, list_id: list.id, ...(queued ? { queued: true } : { members: list.member_count }) };
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,'segments.frozen',${list.id},${JSON.stringify(metadata)}::jsonb)`;
    return { list, queued };
  });
}

/**
 * The audience.freeze_segment job (payload { listId, segmentId }). Only a list still 'pending' is filled, so a repeated
 * run changes nothing. A segment that is gone or can no longer be used marks the list 'failed'; anything else is retried.
 */
export async function handleFreezeSegmentJob(accountId: string, payload: Record<string, unknown>,
  attempt: { attempts: number; maxAttempts: number }): Promise<void> {
  const { listId, segmentId } = payload;
  if (typeof listId !== 'string' || typeof segmentId !== 'string' || !UUID.test(listId) || !UUID.test(segmentId))
    throw new Error('Invalid freeze job');
  const worker: TenantContext = { accountId, role: 'owner' };
  const db = getWorkerPrisma();
  const fail = (tx: TenantTransaction) => tx.$executeRaw`
    UPDATE contact_lists SET freeze_state='failed', updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${listId}::uuid AND freeze_state='pending'`;
  try {
    await withTenant(worker, async (tx) => {
      const pending = await tx.$queryRaw<unknown[]>`SELECT 1 FROM contact_lists
        WHERE account_id=${accountId}::uuid AND id=${listId}::uuid AND freeze_state='pending' FOR UPDATE`;
      if (!pending.length) return;
      let filter: AudienceFilter;
      try {
        filter = await loadSegmentFilter(tx, accountId, segmentId);
        await assertFilterReferences(tx, accountId, filter);
      } catch (error) {
        if (!(error instanceof AudienceFilterError)) throw error;
        await fail(tx);
        return;
      }
      await copyMembers(tx, accountId, listId, filter);
      await tx.$executeRaw`UPDATE contact_lists SET freeze_state=NULL, updated_at=now()
        WHERE account_id=${accountId}::uuid AND id=${listId}::uuid`;
    }, db, { timeoutMs: 120_000 });
  } catch (error) {
    if (attempt.attempts >= attempt.maxAttempts) await withTenant(worker, fail, db);
    throw error;
  }
}
