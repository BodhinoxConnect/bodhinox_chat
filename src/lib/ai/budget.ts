// AI metering: plan and workspace limits held BEFORE a provider call and
// settled once per source event after it (usage_events ledger,
// src/lib/billing/usage-ledger.ts).
//
//   const r = await reserveAi(accountId, sourceKey, { site, tokens })      // PlanLimitError (402) when over
//   ... provider call ...
//   await settleAi(r, { tokens: usage.totalTokens, log })                  // counts once, writes ai_usage_log
//   or on a failed call: await failAi(r, error, promptChars)               // timeout/5xx: prompt estimate; else released
//
// AI credits (plan key ai_messages): every call on a Bodhinox key costs credits by its call site
// (AI_CALL_CREDIT in ./credits): a reply 1 credit, a helper action a quarter. A call on the
// workspace's own key (keySource 'workspace', managed AI PR 5) costs no credits; its tokens still
// count toward the token limits below and are logged. Credits are
// metered in quarter credits. The plan's monthly credits are used first; past
// them, credits come from the workspace's AI packs, oldest-expiring first
// (billing_reserve_ai_credits / billing_settle_ai_credits). When both are used
// up, the call is refused before the provider is called.
//
// One source event meters once: an inbound message (`inbound:<message id>`), a
// flow AI turn, an assistant task (`task:<id>`) or a route request (`req:<uuid>`,
// reused by in-route retries). A replay after a crash may call the provider
// again but never meters twice; a crash between the call and settle leaves an
// expiring reservation and under-meters (absorbed by the platform).
//
// Fast path: when the plan's ai_messages and ai_tokens_monthly (and, for the
// features that pass `workspaceCap`, the workspace's monthly_token_cap) are all
// unlimited (every workspace without a subscription), nothing is reserved and
// settle records the usage once. The workspace cap (`workspaceCap`) applies to
// the assistant features (summaries, suggested replies, assessments, insights,
// from runAiTask), to auto-replies and to flow AI replies; over it those stop
// before the provider call and the chat goes to staff. Draft, the playground
// and the generators are limited by the plan only. Every metered call's tokens
// count toward the cap (aiTokensUsed), whichever path spent them.
// A plan-limit refusal records the 100% usage notice (notifyLimitRefused).
// A member's own limit (backlog 367, `memberId`, ./member-limits): with MEMBER_AI_LIMITS_ENABLED on, a call a team member asked for
// is also held against their monthly tokens when they have a limit, on every path; over it AiMemberLimitError, with no usage notice.
// Automatic translation (v3.4-c, `stopsFirst`) gives way to everything else: translationRoom refuses it from 80% of the limits on,
// and it never holds or draws AI packs and never causes a usage notice.
// Everything runs on the worker client inside the workspace's tenant scope.
// settleAi, releaseAi and failAi never throw: the reply must not fail on accounting.
//
// Cost (./pricing): each ai_usage_log row stores what the call cost at the price in effect
// (cost_micro_usd, NULL when the model has no price) and whose key paid (key_source). A replayed
// source event writes its rows once (source_key, log_seq).

import type { PrismaClient } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { featureMessage, getEntitlements, limitMessage, PlanLimitError, requireFeature, requireWithinLimit } from '@/lib/billing/entitlements';
import { aiCreditLimitQuarters, aiCreditState, aiTokensUsed, requireAiCreditRoom } from '@/lib/billing/limits';
import {
  ledgerKey, newRequestKey, recordUsage, releaseUsage, reserveAiCredits, reserveUsage, settleAiCredits, settleUsage,
} from '@/lib/billing/usage-ledger';
import { notifyLimitRefused, recordUsageNotices } from '@/lib/billing/usage-notices';
import type { LimitKey } from '@/lib/billing/entitlements-catalogue';
import { BILLING_TIME_ZONE, usagePeriod } from '@/lib/billing/usage';
import { AI_CREDIT_QUARTERS, callQuarters, creditsToQuarters, type AiCallSite } from './credits';
import { MAX_OUTPUT_TOKENS } from './defaults';
import { promptTokenBound } from './feature-budgets';
import { logAiEvent } from './log';
import { checkMemberLimit, holdForMember, memberAiLimitsEnabled, memberTokenLimit, recordAiMember } from './member-limits';
import { AiError, type AiAssistFeature, type AiProvider, type AiUsage, type AiUsageMode } from './types';
import { usageLog } from './usage';
import { currentPrice, insertUsageRow, type AiKeySource } from './pricing';

/** The workspace's own cap was reached (402, like a plan limit). */
export class AiWorkspaceCapError extends PlanLimitError {
  constructor() {
    super("This workspace's monthly AI token cap is reached. An admin can raise it in AI settings.");
  }
}

export interface AiReservation {
  accountId: string;
  sourceKey: string;
  /** Quarter credits this call costs (AI_CALL_CREDIT); 0 on the workspace's own key. */
  quarters: number;
  /** Whose key the call runs on (resolveAiRuntime); the usage row's key_source. */
  keySource?: AiKeySource;
  /** Which metrics hold a reservation (limit finite); the others are recorded on settle. */
  held: { credits: boolean; tokens: boolean };
  /** Finite plan limits for the usage notices (the workspace cap sends none); ai_messages in credits. */
  planLimits: { ai_messages: number | null; ai_tokens_monthly: number | null };
  planName: string;
  /** Automatic translation: no usage notice comes from this call (the next call of another feature records it). */
  stopsFirst?: boolean;
  /** The team member who asked for the call; none for automatic work. */
  memberId?: string;
  db: PrismaClient;
}

/** The workspace's own token cap while it pauses the AI (pause_at_cap); null when there is none or pausing is off. */
async function workspaceTokenCap(tx: TenantTransaction, accountId: string): Promise<number | null> {
  const [row] = await tx.$queryRaw<{ cap: bigint | null }[]>`SELECT CASE WHEN pause_at_cap THEN monthly_token_cap END AS cap
    FROM ai_workspace_settings WHERE account_id=${accountId}::uuid`;
  return row?.cap === null || row?.cap === undefined ? null : Number(row.cap);
}

/** True when the workspace's chat runs on its own key (key_mode 'own', not Gemini's server key): no credits. */
export async function workspaceOwnKey(tx: TenantTransaction, accountId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ own: boolean }[]>`SELECT (key_mode = 'own' AND provider <> 'gemini') AS own
    FROM ai_configs WHERE account_id=${accountId}::uuid`;
  return row?.own === true;
}

/** A worst-case token estimate for a chat call: the prompt bound plus the output cap. */
export function chatTokenEstimate(systemPrompt: string, messages: readonly { content: string }[], maxOutputTokens = MAX_OUTPUT_TOKENS): number {
  return promptTokenBound(systemPrompt) + messages.reduce((n, m) => n + promptTokenBound(m.content), 0) + maxOutputTokens;
}

/** A plan-limit refusal that names the limit key for its 100% usage notice. */
class AiPlanLimitError extends PlanLimitError {
  constructor(message: string, readonly limitKey: LimitKey) { super(message); }
}

/**
 * Holds room for one provider call. Throws PlanLimitError when the call's AI
 * credits (`site`) would pass the plan's monthly credits plus unspent packs, or
 * the plan's AI tokens would be exceeded (and records the 100% usage notice),
 * or, with `workspaceCap` (assistant features, auto-replies and flow AI
 * replies), AiWorkspaceCapError when the workspace's own token cap would be.
 * Live reservations of other calls count, so concurrent calls cannot overshoot.
 * With `stopsFirst` only the plan's own credits are held, never packs, and a refusal records no notice. What it holds
 * also stays inside TRANSLATION_STOPS_AT of each limit, so a reply asked for during the call still finds its room.
 * `memberId` is the team member who asked for the call (left out for automatic work): over their own limit, AiMemberLimitError.
 */
export async function reserveAi(accountId: string, sourceKey: string,
  input: { site: AiCallSite; tokens: number; workspaceCap?: boolean; keySource?: AiKeySource; stopsFirst?: boolean; memberId?: string | null },
  db: PrismaClient = getWorkerPrisma()): Promise<AiReservation> {
  const tokens = Math.max(1, Math.ceil(Number.isFinite(input.tokens) ? input.tokens : 1));
  const keySource = input.keySource;
  // The workspace's own key costs no credits; any other (or unknown) key is charged.
  const quarters = keySource === 'workspace' ? 0 : callQuarters(input.site);
  sourceKey = ledgerKey(sourceKey);
  try {
    return await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const e = await getEntitlements(tx, accountId);
      // A plan without AI: refused before anything is held (no usage notice; callers on inbound skip quietly).
      if (!e.features.ai_assistant) throw new PlanLimitError(featureMessage(e.planName, 'ai_assistant'));
      const cap = input.workspaceCap ? await workspaceTokenCap(tx, accountId) : null;
      const planTokens = e.limits.ai_tokens_monthly;
      const credits = e.limits.ai_messages;
      const tokenLimit = planTokens === null ? cap : cap === null ? planTokens : Math.min(planTokens, cap);
      const held = { credits: false, tokens: false };
      const room = (limit: number) => (input.stopsFirst ? Math.floor(limit * TRANSLATION_STOPS_AT) : limit);
      if (credits !== null && quarters > 0) {
        const plan = creditsToQuarters(credits);
        if (await (input.stopsFirst ? reserveUsage(tx, 'ai_credit_quarters', sourceKey, quarters, room(plan))
          : reserveAiCredits(tx, sourceKey, quarters, plan)) === 'over_limit') {
          throw new AiPlanLimitError(limitMessage(e.planName, 'ai_messages', credits), 'ai_messages');
        }
        held.credits = true;
      }
      if (tokenLimit !== null) {
        if (await reserveUsage(tx, 'ai_tokens', sourceKey, tokens, room(tokenLimit)) === 'over_limit') {
          // Throwing rolls back the credit reservation above too.
          throw cap !== null && (planTokens === null || cap <= planTokens)
            ? new AiWorkspaceCapError()
            : new AiPlanLimitError(limitMessage(e.planName, 'ai_tokens_monthly', planTokens as number), 'ai_tokens_monthly');
        }
        held.tokens = true;
      }
      // Only for a member who has a limit: another member's hold would take room of the workspace's cap from automatic work.
      if (input.memberId && memberAiLimitsEnabled() && await memberTokenLimit(tx, accountId, input.memberId) !== null) {
        // Held first, also on an unlimited plan: the hold takes the ledger's lock, so two calls of one member are checked one by one.
        // Throwing rolls every hold back. A replay is already counted.
        const hold = await reserveUsage(tx, 'ai_tokens', sourceKey, tokens, null);
        held.tokens = true;
        if (hold === 'reserved') {
          await checkMemberLimit(tx, accountId, input.memberId, tokens, sourceKey);
          await holdForMember(tx, accountId, input.memberId, sourceKey);
        }
      }
      return { accountId, sourceKey, quarters, keySource, held, planName: e.planName, db, ...(input.stopsFirst ? { stopsFirst: true } : {}), ...(input.memberId ? { memberId: input.memberId } : {}), planLimits: { ai_messages: credits, ai_tokens_monthly: planTokens } };
    }, db);
  } catch (error) {
    // Outside the rolled-back reserve transaction; the workspace's own cap sends no notice.
    if (error instanceof AiPlanLimitError && !input.stopsFirst) await notifyLimitRefused(accountId, error.limitKey);
    throw error;
  }
}

/** The share of the month's limits from which automatic translation stops, so the rest is left for AI replies. */
const TRANSLATION_STOPS_AT = 0.8;
export type TranslationStop = 'credits' | 'tokens' | 'daily';

/**
 * v3.4-c: whether one more message may be translated by itself now; null when it may, else what stops it: 80% of the plan's own
 * credits used (packs are kept for replies; credits do not count on the workspace's own key), 80% of the plan's or the workspace's
 * tokens, or the workspace's daily number. Read-only, sends no notice. Inside the caller's tenant transaction, before the call.
 */
export async function translationRoom(tx: TenantTransaction, accountId: string, dailyLimit: number): Promise<TranslationStop | null> {
  const { limits } = await getEntitlements(tx, accountId);
  if (limits.ai_messages !== null && !await workspaceOwnKey(tx, accountId)
    && (await aiCreditState(tx, accountId)).usedQuarters >= creditsToQuarters(limits.ai_messages) * TRANSLATION_STOPS_AT) return 'credits';
  const tokenLimits = [limits.ai_tokens_monthly, await workspaceTokenCap(tx, accountId)].filter((n) => n !== null);
  if (tokenLimits.length && await aiTokensUsed(tx, accountId) >= Math.min(...tokenLimits) * TRANSLATION_STOPS_AT) return 'tokens';
  return await translatedToday(tx, accountId) >= dailyLimit ? 'daily' : null;
}

/** Messages sent to the model by automatic translation this IST day (a retry counts once; what never got that far does not count). */
export async function translatedToday(tx: TenantTransaction, accountId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM message_translations
    WHERE account_id=${accountId}::uuid AND updated_at >= date_trunc('day', now() AT TIME ZONE ${BILLING_TIME_ZONE}) AT TIME ZONE ${BILLING_TIME_ZONE}
      AND status<>'pending' AND (error_code IS NULL OR error_code NOT IN ('limit', 'switched_off', 'deleted'))`;
  return row?.n ?? 0;
}

export interface AiUsageLog {
  conversationId: string | null;
  mode: AiUsageMode;
  provider: AiProvider;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Whose key paid; default: the reservation's keySource, else by provider (chatKeySource). */
  keySource?: AiKeySource;
}

/** Fallback when a caller did not say whose key ran: Gemini on the server key, any other provider on the workspace's. */
export function chatKeySource(provider: AiProvider): AiKeySource {
  return provider === 'gemini' ? 'platform' : 'workspace';
}

const nonNegative = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0);

/**
 * Settles a call: its AI credits unless `credits` is false (released), `tokens`
 * actual tokens, then the ai_usage_log row in its own short transaction. A
 * settled source event is a no-op. Never throws.
 */
export async function settleAi(r: AiReservation, input: { tokens: number; credits?: boolean; log?: AiUsageLog | AiUsageLog[] }): Promise<void> {
  const tokens = nonNegative(input.tokens);
  try {
    await withTenant({ accountId: r.accountId, role: 'owner' }, async (tx) => {
      if (input.credits === false) {
        if (r.held.credits) await releaseUsage(tx, 'ai_credit_quarters', r.sourceKey);
      } else if (r.held.credits) {
        await settleAiCredits(tx, r.sourceKey, r.quarters, creditsToQuarters(r.planLimits.ai_messages as number));
      } else if (r.quarters > 0) {
        await recordUsage(tx, 'ai_credit_quarters', r.sourceKey, r.quarters);
      }
      if (r.held.tokens) await settleUsage(tx, 'ai_tokens', r.sourceKey, tokens);
      else if (tokens > 0) await recordUsage(tx, 'ai_tokens', r.sourceKey, tokens);
      if (!r.stopsFirst) await usageNotices(tx, r);
    }, r.db);
  } catch (error) {
    logAiEvent({ feature: 'usage', reason: 'usage_settle_failed', accountId: r.accountId, error });
  }
  const logs = input.log === undefined ? [] : Array.isArray(input.log) ? input.log : [input.log];
  for (const [seq, log] of logs.entries()) await writeUsageLog(r, log, seq);
  if (r.memberId) await recordAiMember(r.accountId, r.memberId, r.sourceKey, r.db);
}

/**
 * The 80% / 100% notices for the finite plan limits this call counted against. AI credits are
 * measured against the plan's credits plus unspent pack credits (in whole credits).
 */
async function usageNotices(tx: TenantTransaction, r: AiReservation): Promise<void> {
  const { ai_messages: credits, ai_tokens_monthly: tokens } = r.planLimits;
  if (credits !== null) {
    const state = await aiCreditState(tx, r.accountId);
    await recordUsageNotices(tx, r.accountId, { key: 'ai_messages', used: state.usedQuarters / AI_CREDIT_QUARTERS.reply,
      limit: Math.floor(aiCreditLimitQuarters(credits, state) / AI_CREDIT_QUARTERS.reply), planName: r.planName });
  }
  if (tokens !== null) {
    const [row] = await tx.$queryRaw<{ value: bigint }[]>`SELECT value FROM usage_counters
      WHERE account_id=${r.accountId}::uuid AND period=${usagePeriod()} AND metric='ai_tokens'`;
    await recordUsageNotices(tx, r.accountId, { key: 'ai_tokens_monthly', used: Number(row?.value ?? 0), limit: tokens, planName: r.planName });
  }
}

/** One usage row with its cost; written once per source event and position. Never throws. */
async function writeUsageLog(r: AiReservation, log: AiUsageLog, seq: number): Promise<void> {
  try {
    const price = await currentPrice(r.accountId, log.provider, log.model, 'chat', r.db);
    await withTenant({ accountId: r.accountId, role: 'owner' }, (tx) => insertUsageRow(tx, r.accountId, {
      ...log, keySource: log.keySource ?? r.keySource ?? chatKeySource(log.provider), price, sourceKey: r.sourceKey, seq,
    }), r.db);
  } catch (error) {
    logAiEvent({ feature: 'usage', reason: 'log_insert_failed', accountId: r.accountId, error });
  }
}

/** Gives back what was held: the provider definitely did not bill. Never throws. */
export async function releaseAi(r: AiReservation): Promise<void> {
  if (!r.held.credits && !r.held.tokens) return;
  try {
    await withTenant({ accountId: r.accountId, role: 'owner' }, async (tx) => {
      if (r.held.credits) await releaseUsage(tx, 'ai_credit_quarters', r.sourceKey);
      if (r.held.tokens) await releaseUsage(tx, 'ai_tokens', r.sourceKey);
    }, r.db);
  } catch (error) {
    logAiEvent({ feature: 'usage', reason: 'usage_release_failed', accountId: r.accountId, error });
  }
}

/** Whether a failed provider call may still be billed on the key (timeout or 5xx after the request left). */
export function billedOnFailure(error: unknown): boolean {
  if (!(error instanceof AiError)) return false;
  return error.code === 'timeout' || (error.code !== 'ai_disabled' && error.status >= 500);
}

/**
 * After a failed provider call: a timeout or server error settles the prompt
 * estimate (characters / 4) and no AI credits; anything else releases. Never throws.
 */
export async function failAi(r: AiReservation, error: unknown, promptChars: number): Promise<void> {
  if (billedOnFailure(error)) await settleAi(r, { tokens: Math.ceil(Math.max(0, promptChars) / 4), credits: false });
  else await releaseAi(r);
}

/**
 * Token hold for a JSON-generating route: two attempts at the JSON output cap
 * (JSON_GENERATION_MAX_OUTPUT_TOKENS, 8192, in flow-generator.ts) plus the prompt.
 * Settled to the actual usage.
 */
export const ROUTE_GENERATION_TOKENS = 2 * (8_192 + 4_000);

/**
 * One writer request whose generator may call the provider more than once
 * (a corrective retry): the first attempt reserves under one `req:<uuid>` key,
 * every attempt's usage is collected, and `finish` settles them once (a quarter
 * credit, the writer's helper price; the sum of the tokens; one log row per
 * call). `memberId`: the team member who asked. Call `finish` after the generator returns, and with the error when it throws.
 */
export function requestMeter(accountId: string, estimateTokens: number,
  { memberId, ...log }: { memberId: string; conversationId: string | null; mode: AiUsageMode; provider: AiProvider; model: string; keySource?: AiKeySource }) {
  const sourceKey = newRequestKey();
  let reservation: AiReservation | null = null;
  const logs: AiUsageLog[] = [];
  return {
    hooks: {
      beforeAttempt: async () => { reservation ??= await reserveAi(accountId, sourceKey,
        { site: 'writer', tokens: estimateTokens, memberId, ...(log.keySource ? { keySource: log.keySource } : {}) }); },
      afterAttempt: (usage: AiUsage | null, estimate: { promptChars: number; outputChars: number }) => {
        logs.push(usageLog({ ...log, usage, estimate }));
      },
    },
    finish: async (error?: unknown): Promise<void> => {
      if (!reservation) return;
      if (logs.length) await settleAi(reservation, { tokens: logs.reduce((n, l) => n + l.totalTokens, 0), log: logs });
      else await failAi(reservation, error, 0);
    },
  };
}

/**
 * A read-only pre-check (no reservation) for assistant work that spends tokens
 * before the metered call, such as knowledge retrieval: throws when `maxTokens`
 * more would exceed the plan's or the workspace's monthly tokens, or when the AI
 * credits cannot cover one helper action, or when `memberId` is over their own limit. reserveAi repeats it with a hold.
 */
export async function requireAiBudget(
  accountId: string,
  _feature: AiAssistFeature,
  maxTokens: number,
  db: PrismaClient = getWorkerPrisma(),
  memberId?: string,
): Promise<void> {
  const wanted = Math.max(1, Math.ceil(maxTokens));
  try {
    const ownKey = await withTenant({ accountId }, async (tx) => {
      await requireFeature(tx, accountId, 'ai_assistant');
      const used = await aiTokensUsed(tx, accountId);
      await requireWithinLimit(tx, accountId, 'ai_tokens_monthly', used + wanted).catch((error) => {
        throw error instanceof PlanLimitError ? new AiPlanLimitError(error.message, 'ai_tokens_monthly') : error;
      });
      const cap = await workspaceTokenCap(tx, accountId);
      if (cap !== null && used + wanted > cap) throw new AiWorkspaceCapError();
      if (memberId && memberAiLimitsEnabled()) await checkMemberLimit(tx, accountId, memberId, wanted);
      return workspaceOwnKey(tx, accountId);
    }, db);
    // The workspace's own key costs no credits (reserveAi with keySource 'workspace').
    if (!ownKey) await requireAiCreditRoom(accountId, callQuarters('assistant_task'), db).catch((error) => {
      throw error instanceof PlanLimitError ? new AiPlanLimitError(error.message, 'ai_messages') : error;
    });
  } catch (error) {
    if (error instanceof AiPlanLimitError) await notifyLimitRefused(accountId, error.limitKey);
    throw error;
  }
}
