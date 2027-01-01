// The read-only account reports of the public API (backlog 280, API_V1_REPORTS_ENABLED): number health, WhatsApp charges, plan and AI
// credit use, and pipeline numbers. Nothing is counted here: each report calls the query behind its screen and copies named fields, so a
// token, Meta's ids, the platform's own costs, a deal or a contact can never be in an answer.
//
// A key acts for the whole workspace, but here its creator's current role counts too: a report the creator could not open on the screen
// is refused. Charges and usage are for owners and admins, so they also need the creator to still be a member; the other two do not
// (every member sees them). A creator limited to some numbers is refused before this, for every endpoint (requireApiKey).
import { AnalyticsRangeError, parseRange, rangeInputFromSearchParams, workspaceTimezone } from '@/lib/analytics/range';
import { whatsappSpendReportEnabled } from '@/lib/analytics/spend-config';
import { spendReport, type SpendFigures } from '@/lib/analytics/whatsapp-spend';
import { ANALYTICS_STATEMENT_TIMEOUT_MS } from '@/lib/analytics/queries';
import { readUsageSummary } from '@/lib/ai/usage-summary';
import type { ApiKeyContext } from '@/lib/auth/api-context';
import { memberAreaRole } from '@/lib/auth/custom-roles';
import { hasMinRole } from '@/lib/auth/roles';
import type { Area } from '@/lib/auth/route-areas';
import { getEntitlements } from '@/lib/billing/entitlements';
import { getBillingOverview } from '@/lib/billing/subscriptions';
import { currentUsage } from '@/lib/billing/usage';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { BoardError, pipelineOverview } from '@/lib/pipelines/board';
import { analyzeOverview, summarizeOverview } from '@/lib/pipelines/board-summary';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { withoutSwitchedPlanKeys } from '@/lib/webchat/plan-keys';
import { listNumbers } from '@/lib/whatsapp/numbers';
import { parseMessagingLimit, parseQualityRating } from '@/lib/whatsapp/phone-health';
import { badRequest, fail, forbidden, rateLimited, toApiErrorResponse } from './respond';

const notFound = (message: string) => fail('not_found', message, 404);

/** Errors of these reports in the v1 envelope. */
export function reportFailure(error: unknown) {
  if (error instanceof AnalyticsRangeError) return toApiErrorResponse(badRequest('Invalid period: use preset, or from and to as YYYY-MM-DD'));
  if (error instanceof BoardError) return notFound('Pipeline not found');
  return toApiErrorResponse(error);
}

const read = <T>(ctx: ApiKeyContext, operation: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId: ctx.accountId, role: 'owner' }, async (tx) => {
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(ANALYTICS_STATEMENT_TIMEOUT_MS)}, true)`;
    return operation(tx);
  }, getWorkerPrisma());

/** A budget of its own beside the key's: each of these adds up many rows. */
async function assertReportRate(ctx: ApiKeyContext): Promise<void> {
  const limit = await checkRateLimit(`apikey-reports:${ctx.keyId}`, RATE_LIMITS.publicApiReports);
  if (!limit.success) throw rateLimited(limit);
}

/** 403 unless the key's creator is an owner or admin now, with Manage in each of these areas when they have a custom role. */
async function assertCreatorAdmin(tx: TenantTransaction, ctx: ApiKeyContext, areas: readonly Area[]): Promise<void> {
  for (const area of areas) {
    const role = ctx.createdBy ? await memberAreaRole(tx, ctx.accountId, ctx.createdBy, area) : null;
    if (!role || !hasMinRole(role, 'admin'))
      throw forbidden('The person who created this API key may not see these figures (any more). Create a new key as an owner or admin.');
  }
}

/** 403 when the key's creator is a member whose role gives no access to the area; a creator who left changes nothing. */
async function assertCreatorNotShutOut(tx: TenantTransaction, ctx: ApiKeyContext, area: Area): Promise<void> {
  if (!ctx.createdBy || await memberAreaRole(tx, ctx.accountId, ctx.createdBy, area)) return;
  const member = await tx.$queryRaw<unknown[]>`SELECT 1 FROM account_memberships WHERE account_id=${ctx.accountId}::uuid AND user_id=${ctx.createdBy}::uuid`;
  if (member.length) throw forbidden('The person who created this API key may not see these figures (any more). Create a new key as an owner or admin.');
}

/** What the last health check stored for each number (the worker checks every six hours); nothing is asked of Meta here. */
export async function numbersHealth(ctx: ApiKeyContext) {
  const numbers = await read(ctx, (tx) => listNumbers(tx, ctx.accountId));
  return numbers.map((n) => {
    const limit = parseMessagingLimit(n.messaging_limit_tier);
    return {
      id: n.id,
      display_name: n.display_name,
      display_phone_number: n.display_phone_number ?? null,
      is_default: n.is_default,
      status: n.removed ? 'disconnected' : n.status,
      needs_reconnect: n.needs_reconnect ?? false,
      quality_rating: parseQualityRating(n.quality_rating),
      /** People the number may start a conversation with in 24 hours; null while Meta has not said. */
      sending_limit: limit && (limit.kind === 'unlimited' ? { unlimited: true, per_day: null } : { unlimited: false, per_day: limit.perDay }),
      name_status: n.name_status,
      account_review_status: n.account_review_status ?? null,
      payment_method_status: n.payment_method_status ?? null,
      checked_at: n.health_checked_at?.toISOString() ?? null,
    };
  });
}

const money = (f: SpendFigures) => ({ currency: f.currency, charged_messages: f.billable, free_messages: f.free, amount: f.cost, messages_without_amount: f.unpriced });

/** Analytics > Spend: Meta's approximate figures, never an invoice. Null while the spend report is off. */
export async function whatsappCharges(ctx: ApiKeyContext, params: URLSearchParams) {
  if (!whatsappSpendReportEnabled()) return null;
  await assertReportRate(ctx);
  return read(ctx, async (tx) => {
    // The screen's own gate: Manage in Reports and in Billing.
    await assertCreatorAdmin(tx, ctx, ['reports', 'billing']);
    const range = parseRange(rangeInputFromSearchParams(params), await workspaceTimezone(tx, ctx.accountId));
    const report = await spendReport(tx, ctx.accountId, range, 'admin');
    const { gaps } = report;
    return {
      from: range.startDay,
      to: range.endDay,
      approximate: true,
      totals: report.totals.map(money),
      months: report.months.map((r) => ({ month: r.month, ...money(r), complete: !r.incomplete })),
      countries: report.countries.map((r) => ({ country: r.country, ...money(r) })),
      categories: report.categories.map((r) => ({ category: r.category, ...money(r) })),
      numbers: report.numbers.map((r) => ({ id: r.id, display_name: r.label, ...money(r) })),
      // The screen's notes under the totals: true when amounts or messages are missing in them.
      incomplete: report.noAmounts || report.incompleteDays.length > 0 || Boolean(gaps?.waiting || gaps?.never),
      no_amounts: report.noAmounts,
      days_not_read_yet: gaps?.waiting ?? 0,
      days_never_read: gaps?.never ?? 0,
      newest_days_can_change: gaps?.open ?? false,
      incomplete_days: report.incompleteDays,
      numbers_incomplete_days: report.numbersIncompleteDays,
      numbers_days_not_read_yet: report.numbersUnreadDays,
      own_numbers_only: report.ownNumbersOnly,
      last_read_at: report.lastReadAt,
    };
  });
}

/** The plan with its limits and use (Settings > Billing), and the month's AI credits (AI > Usage). Credits and tokens, never money. */
export async function planUsage(ctx: ApiKeyContext) {
  await assertReportRate(ctx);
  return read(ctx, async (tx) => {
    await assertCreatorAdmin(tx, ctx, ['ai', 'billing']);
    const entitlements = await getEntitlements(tx, ctx.accountId);
    const { subscription } = await getBillingOverview(tx, ctx.accountId, false);
    const ai = await readUsageSummary(tx, ctx.accountId);
    // What this month allows, as on the plan page: the plan's credits plus unspent packs.
    const view = withoutSwitchedPlanKeys({ features: entitlements.features, limits: { ...entitlements.limits, ai_messages: ai.credits.limit },
      usage: await currentUsage(tx, ctx.accountId) });
    return {
      plan: {
        id: entitlements.planId,
        name: entitlements.planName,
        status: subscription?.status ?? null,
        trial_ends_at: subscription?.trialEndsAt ?? null,
        current_period_end: subscription?.currentPeriodEnd ?? null,
        cancel_at_period_end: subscription?.cancelAtPeriodEnd ?? false,
      },
      features: view.features,
      limits: view.limits,
      usage: view.usage,
      ai: {
        period_start: ai.period.start,
        resets_at: ai.period.resets_at,
        credits: { used: ai.credits.used, plan: ai.credits.plan, packs: ai.credits.packs, limit: ai.credits.limit, runs_out_at: ai.credits.runs_out_at },
        tokens: { used: ai.tokens.used, limit: ai.tokens.limit, runs_out_at: ai.tokens.runs_out_at },
        by_feature: ai.by_feature,
      },
    };
  });
}

/** 403 for a key whose creator's role has no access to deals. */
export const assertDealsReadable = (ctx: ApiKeyContext): Promise<void> => read(ctx, (tx) => assertCreatorNotShutOut(tx, ctx, 'deals'));

/** The cards and "More stats" of one pipeline, and its stages. Totals per currency, never added together. */
export async function pipelineNumbers(ctx: ApiKeyContext, id: string) {
  await assertReportRate(ctx);
  return read(ctx, async (tx) => {
    await assertCreatorNotShutOut(tx, ctx, 'deals');
    const { pipeline, stages, overview } = await pipelineOverview(tx, { accountId: ctx.accountId, role: 'owner' }, id);
    const summary = summarizeOverview(overview), more = analyzeOverview(overview, stages);
    return {
      id: pipeline.id,
      name: pipeline.name,
      open: { count: summary.openCount, totals: summary.open },
      won: { count: summary.wonCount, totals: summary.won, this_month: more.wonThisMonth },
      lost: { count: summary.lostCount, totals: summary.lost, this_month: more.lostThisMonth },
      win_rate: summary.winRate,
      weighted_open: more.weighted,
      stages: stages.map((stage) => {
        const open = overview.filter((r) => r.status === 'open' && r.stage_id === stage.id);
        return { id: stage.id, name: stage.name, position: stage.position, open_count: open.reduce((n, r) => n + r.count, 0),
          open_totals: open.map(({ currency, count, total }) => ({ currency, count, total })) };
      }),
    };
  });
}
