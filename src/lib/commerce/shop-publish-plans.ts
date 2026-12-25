/**
 * Planned publishing: a design goes live at a set time and, when asked, the design from before comes back at another.
 *
 * The plan holds its own checked copy of the design (shop_publish_plans.document), so later edits of the draft do not change it.
 * The job is queued in the transaction that stores the plan (at-least-once); it carries only the plan's id and step, locks the
 * plan and the shop and looks at the plan again, so a repeat, a cancelled plan or one of another shop does nothing. The way back
 * is taken only while the plan's own version is still the live one: a design the owner has published since stays.
 * The worker cannot drop the shop's cached pages, and need not: they are kept under the shop's version, which going live counts up.
 */
import { PlanLimitError, requireFeature } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { checkedDocument, namedDraft, optionalName, parseOnDraft } from './shop-drafts';
import { contentOf } from './shop-sections';
import { documentOf, lockForDraft, putLive, themeAudit } from './shop-theme';
import { isUuid, StoreError } from './store-settings';

export const THEME_PLAN_JOB = 'shop.theme_plan';
/** Plans still to come or live, and ended ones that stay in the list. */
export const OPEN_PLANS = 10;
const ENDED_PLANS = 10;
const YEAR = 366 * 86_400_000;
/** A design without an end that is this late does not go live any more: the shop may have moved on since. */
const LATEST_PUBLISH_MS = 24 * 3_600_000;
/** The shortest time a planned design is live before the way back. */
export const SHORTEST_PLAN_MS = 10 * 60_000;

export type PlanStatus = 'waiting' | 'live' | 'done' | 'cancelled' | 'failed';
export interface PublishPlan {
  id: string; name: string; publishAt: string; revertAt: string | null; status: PlanStatus;
  /** Why it failed, or `changed`: the way back was not taken because another design was published meanwhile. */
  problem: string | null;
}

export type PlanAction =
  | { action: 'schedule'; name: string | null; draftId: string | null; publishAt: Date; revertAt: Date | null; expectedDraftVersion: number; account?: string }
  | { action: 'cancel' | 'end' | 'remove'; id: string };

function moment(value: unknown, field: string): Date {
  const at = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && value.length <= 40 ? new Date(value) : null;
  if (!at || Number.isNaN(at.getTime())) throw new StoreError('invalid', { field });
  return at;
}

export function parsePlanAction(body: unknown, now = new Date()): PlanAction {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StoreError('invalid');
  const b = body as Record<string, unknown>;
  if (b.action === 'cancel' || b.action === 'end' || b.action === 'remove') {
    if (typeof b.id !== 'string' || !isUuid(b.id)) throw new StoreError('invalid', { field: 'id' });
    return { action: b.action, id: b.id.toLowerCase() };
  }
  if (b.action !== 'schedule') throw new StoreError('invalid', { field: 'action' });
  const publishAt = moment(b.publishAt, 'publishAt');
  if (publishAt.getTime() <= now.getTime() || publishAt.getTime() > now.getTime() + YEAR) throw new StoreError('invalid', { field: 'publishAt' });
  const revertAt = b.revertAt === null || b.revertAt === undefined || b.revertAt === '' ? null : moment(b.revertAt, 'revertAt');
  if (revertAt && (revertAt.getTime() < publishAt.getTime() + SHORTEST_PLAN_MS || revertAt.getTime() > publishAt.getTime() + YEAR)) throw new StoreError('invalid', { field: 'revertAt' });
  if (b.draftId !== null && b.draftId !== undefined && (typeof b.draftId !== 'string' || !isUuid(b.draftId))) throw new StoreError('invalid', { field: 'draftId' });
  return { action: 'schedule', name: optionalName(b.name, 'name'), draftId: (b.draftId as string | null | undefined)?.toLowerCase() ?? null, publishAt, revertAt, ...parseOnDraft(b) };
}

async function readPlans(tx: TenantTransaction, accountId: string): Promise<PublishPlan[]> {
  const rows = await tx.$queryRaw<{ id: string; name: string; publish_at: Date; revert_at: Date | null; status: PlanStatus; problem: string | null }[]>`
    SELECT id::text AS id, name, publish_at, revert_at, status, problem FROM shop_publish_plans WHERE account_id=${accountId}::uuid
    ORDER BY status IN ('waiting','live') DESC, CASE WHEN status IN ('waiting','live') THEN publish_at END, publish_at DESC, id LIMIT ${OPEN_PLANS + ENDED_PLANS}`;
  return rows.map((r) => ({ id: r.id, name: r.name, publishAt: r.publish_at.toISOString(), revertAt: r.revert_at?.toISOString() ?? null, status: r.status, problem: r.problem }));
}

export async function getPlans(ctx: TenantContext): Promise<PublishPlan[]> {
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    return readPlans(tx, ctx.accountId);
  });
}

const queueStep = (tx: TenantTransaction, accountId: string, planId: string, step: 'publish' | 'revert', runAt: Date) =>
  tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${THEME_PLAN_JOB},${accountId}::uuid,${JSON.stringify({ planId, step, dueAt: runAt.toISOString() })}::jsonb,${`shop-plan:${planId}:${step}`},${runAt})
    ON CONFLICT(dedupe_key) DO NOTHING`;

interface PlanRow { id: string; document: unknown; publish_at: Date; revert_at: Date | null; status: PlanStatus; version_number: number | null; before: { template: string; theme: unknown; document: unknown } | null }

/** The shop first, then the plan: everyone locks in this order. */
async function lockPlan(tx: TenantTransaction, accountId: string, planId: string): Promise<PlanRow | null> {
  await tx.$queryRaw`SELECT 1 AS ok FROM shop_storefronts WHERE account_id=${accountId}::uuid FOR UPDATE`;
  const [row] = await tx.$queryRaw<PlanRow[]>`SELECT id::text AS id, document, publish_at, revert_at, status, version_number, before FROM shop_publish_plans
    WHERE account_id=${accountId}::uuid AND id=${planId}::uuid FOR UPDATE`;
  return row ?? null;
}

const endPlan = (tx: TenantTransaction, accountId: string, planId: string, status: PlanStatus, problem: string | null = null) =>
  tx.$executeRaw`UPDATE shop_publish_plans SET status=${status}, problem=${problem}, before=NULL WHERE account_id=${accountId}::uuid AND id=${planId}::uuid`;

/** What the worker did, for the activity log: nobody pressed a button then. */
const planAudit = (tx: TenantTransaction, accountId: string, planId: string, event: 'live' | 'back' | 'failed', more: Record<string, unknown> = {}) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${accountId}::uuid,NULL,${`commerce.shop_publish_plan_${event}`},${accountId},${JSON.stringify({ plan_id: planId, ...more })}::jsonb)`;

/** The live design, changed by a plan. An editor open on it without a draft would otherwise save the design from before over it. */
async function putPlanned(tx: TenantTransaction, accountId: string, design: Parameters<typeof putLive>[2], by: string | null): Promise<number> {
  const number = await putLive(tx, accountId, design, by);
  await tx.$executeRaw`UPDATE shop_storefronts SET draft_version=draft_version+1 WHERE account_id=${accountId}::uuid AND draft IS NULL`;
  return number;
}

/** Puts back what was live before the plan, unless something else has been published since. */
async function goBack(tx: TenantTransaction, accountId: string, plan: PlanRow, by: string | null): Promise<void> {
  const [{ latest }] = await tx.$queryRaw<{ latest: number }[]>`SELECT COALESCE(MAX(number),0) AS latest FROM shop_theme_versions WHERE account_id=${accountId}::uuid`;
  if (!plan.before || latest !== plan.version_number) {
    await endPlan(tx, accountId, plan.id, 'done', 'changed');
    if (!by) await planAudit(tx, accountId, plan.id, 'back', { problem: 'changed' });
    return;
  }
  const { template, theme, document } = plan.before;
  const number = await putPlanned(tx, accountId, { template, theme, content: document }, by);
  await endPlan(tx, accountId, plan.id, 'done');
  if (!by) await planAudit(tx, accountId, plan.id, 'back', { number });
}

/** Schedules, cancels, ends early or clears a plan (admins). */
export async function runPlanAction(ctx: TenantContext & { userId: string }, input: PlanAction): Promise<PublishPlan[]> {
  return withTenant(ctx, async (tx) => {
    const account = ctx.accountId;
    if (input.action === 'schedule') {
      const row = await lockForDraft(tx, account, input);
      if (!input.draftId && !row.draft) throw new StoreError('no_draft');
      const source = input.draftId ? await namedDraft(tx, account, input.draftId) : null;
      const doc = checkedDocument(source ? source.document : documentOf(row));
      const open = await tx.$queryRaw<{ publish_at: Date; revert_at: Date | null }[]>`
        SELECT publish_at, revert_at FROM shop_publish_plans WHERE account_id=${account}::uuid AND status IN ('waiting','live')`;
      if (open.length >= OPEN_PLANS) throw new StoreError('plan_limit', { limit: OPEN_PLANS });
      // Two at once could not both find their way back.
      const from = input.publishAt.getTime(), to = input.revertAt?.getTime() ?? from;
      if (open.some((p) => from <= (p.revert_at ?? p.publish_at).getTime() && to >= p.publish_at.getTime())) throw new StoreError('plan_overlap', { field: 'publishAt' });
      const [plan] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO shop_publish_plans(account_id,name,document,publish_at,revert_at,created_by)
        VALUES(${account}::uuid,${input.name ?? source?.name ?? '-'},${JSON.stringify(doc)}::jsonb,${input.publishAt},${input.revertAt},${ctx.userId}::uuid) RETURNING id::text AS id`;
      await queueStep(tx, account, plan.id, 'publish', input.publishAt);
      await tx.$executeRaw`DELETE FROM shop_publish_plans WHERE account_id=${account}::uuid AND id IN (SELECT id FROM shop_publish_plans
        WHERE account_id=${account}::uuid AND status IN ('done','cancelled','failed') ORDER BY publish_at DESC, id OFFSET ${ENDED_PLANS})`;
      await themeAudit(tx, ctx, 'commerce.shop_publish_planned', { plan_id: plan.id, publish_at: input.publishAt.toISOString(), revert_at: input.revertAt?.toISOString() ?? null });
      return readPlans(tx, account);
    }
    await requireFeature(tx, account, 'storefront');
    const plan = await lockPlan(tx, account, input.id);
    if (!plan) throw new StoreError('not_found');
    if (input.action === 'cancel') {
      if (plan.status !== 'waiting') throw new StoreError('conflict');
      await endPlan(tx, account, plan.id, 'cancelled');
    } else if (input.action === 'end') {
      if (plan.status !== 'live') throw new StoreError('conflict');
      await goBack(tx, account, plan, ctx.userId);
    } else {
      if (plan.status === 'waiting' || plan.status === 'live') throw new StoreError('conflict');
      await tx.$executeRaw`DELETE FROM shop_publish_plans WHERE account_id=${account}::uuid AND id=${plan.id}::uuid`;
    }
    await themeAudit(tx, ctx, `commerce.shop_publish_plan_${input.action === 'cancel' ? 'cancelled' : input.action === 'end' ? 'ended' : 'removed'}`, { plan_id: plan.id });
    return readPlans(tx, account);
  });
}

/** The worker's step of a plan. Safe to repeat: the plan's status, read under its lock, says whether there is anything to do. */
export async function handleThemePlanJob(accountId: string, { planId, step }: { planId: string; step: 'publish' | 'revert' }, now = new Date()): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const plan = await lockPlan(tx, accountId, planId);
    if (!plan || plan.status !== (step === 'publish' ? 'waiting' : 'live')) return;
    if (step === 'revert') { await goBack(tx, accountId, plan, null); return; }
    // Its time was over before the worker came to it. Without an end: it is a day late, or a later plan has gone live already.
    const [{ passed }] = await tx.$queryRaw<{ passed: boolean }[]>`SELECT EXISTS (SELECT 1 FROM shop_publish_plans
      WHERE account_id=${accountId}::uuid AND publish_at > ${plan.publish_at} AND version_number IS NOT NULL) AS passed`;
    if (plan.revert_at ? plan.revert_at <= now : passed || now.getTime() - plan.publish_at.getTime() > LATEST_PUBLISH_MS) {
      await endPlan(tx, accountId, plan.id, 'failed', 'too_late');
      await planAudit(tx, accountId, plan.id, 'failed', { problem: 'too_late' });
      return;
    }
    let doc: ReturnType<typeof checkedDocument>;
    try {
      await requireFeature(tx, accountId, 'storefront');
      doc = checkedDocument(plan.document);
    } catch (error) {
      if (!(error instanceof PlanLimitError) && !(error instanceof StoreError)) throw error;
      const problem = error instanceof StoreError ? 'invalid' : 'feature';
      await endPlan(tx, accountId, plan.id, 'failed', problem);
      await planAudit(tx, accountId, plan.id, 'failed', { problem });
      return;
    }
    // One whose time is over but whose way back is still to run goes back first: its design must not be taken for the usual one.
    const over = await tx.$queryRaw<PlanRow[]>`SELECT id::text AS id, document, publish_at, revert_at, status, version_number, before FROM shop_publish_plans
      WHERE account_id=${accountId}::uuid AND status='live' AND revert_at <= ${now} ORDER BY revert_at FOR UPDATE`;
    for (const old of over) await goBack(tx, accountId, old, null);
    const [live] = await tx.$queryRaw<{ template: string; theme: unknown; document: unknown }[]>`
      SELECT template, theme, document FROM shop_storefronts WHERE account_id=${accountId}::uuid`;
    const number = await putPlanned(tx, accountId, { template: doc.template, theme: doc.theme, content: contentOf(doc) }, null);
    // Without a way back there is nothing to keep.
    const back = plan.revert_at;
    await tx.$executeRaw`UPDATE shop_publish_plans SET status=${back ? 'live' : 'done'}, version_number=${number}, problem=NULL,
      before=${back ? JSON.stringify(live) : null}::jsonb WHERE account_id=${accountId}::uuid AND id=${plan.id}::uuid`;
    await planAudit(tx, accountId, plan.id, 'live', { number });
    if (back) await queueStep(tx, accountId, plan.id, 'revert', back);
  }, getWorkerPrisma());
}

const REVIVE_EVERY_MS = 60 * 60_000;
/** A step that still fails this long after its time is given up; the owner can cancel or end the plan. */
const REVIVE_DAYS = 14;
let lastRevive = Number.NEGATIVE_INFINITY;

/**
 * Puts plan steps whose job ran out of attempts back in the queue, at most hourly (worker, with the other periodic work); returns how
 * many. Without it the plan would stay waiting or live for good. The step looks at the plan's status under its lock, so one that was
 * done or cancelled meanwhile does nothing, and none is done twice. Each gets its own time back, so the oldest runs first.
 */
export async function reviveThemePlanJobs(now = Date.now(), force = false): Promise<number> {
  if (!force && now - lastRevive < REVIVE_EVERY_MS) return 0;
  const count = await getWorkerPrisma().$executeRaw`UPDATE jobs SET status='pending', attempts=0, run_at=(payload->>'dueAt')::timestamptz, lease_until=NULL, lease_token=NULL, updated_at=now()
    WHERE type=${THEME_PLAN_JOB} AND status='failed'
      AND (payload->>'dueAt')::timestamptz > now() - make_interval(days => ${REVIVE_DAYS}::int)`;
  lastRevive = now;
  return count;
}
