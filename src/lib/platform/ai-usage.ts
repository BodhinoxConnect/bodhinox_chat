// Platform AI usage and cost (managed AI, PR 6; migration 20270112000000_platform_ai_usage).
//
// What AI costs the platform, read through the console role (bodhinox_platform) only: totals for a
// range of IST days split chat / embeddings and platform key / own key, per workspace (plan, AI credits
// used, tokens, cost, cost per credit), per model and per day; the price table with the models that
// have no price; and a daily cost threshold with the workspaces above it. Money never reaches a
// workspace: the app role cannot call any of this, and nothing here returns message content or keys.
//
// Read: super_admin and billing (permission 'ai_usage'). Price and threshold changes: super_admin
// (permission 'ai_settings'), each with a reason and a platform audit row in the same transaction. fix-l: so
// are the answers to OpenRouter price changes of more than half, which the daily refresh holds (AiPriceHoldRow).
// Amounts are integer micro-USD (1 = $0.000001); prices micro-USD per million tokens.

import { z } from 'zod';
import { AuthError } from '@/lib/auth/errors';
import { csvCell } from '@/lib/audience/csv-cell';
import { getPlatformPrisma } from '@/lib/db/prisma';
import { checkRateLimit } from '@/lib/rate-limit';
import type { PlatformAdmin } from '@/types/platform';
import { hashRequestIp, recordPlatformAudit } from './audit';
import { platformDbError } from './db';

export const AI_USAGE_GROUPS = ['total', 'kind', 'key_source', 'workspace', 'model', 'day'] as const;
export type AiUsageGroup = (typeof AI_USAGE_GROUPS)[number];
/** The tables the console exports (the total is on screen only). */
export const AI_USAGE_EXPORTS = ['kind', 'key_source', 'workspace', 'model', 'day'] as const;
export type AiUsageExport = (typeof AI_USAGE_EXPORTS)[number];
/** Longest range: 367 IST days (a year plus a day). */
export const MAX_RANGE_DAYS = 367;
const DEFAULT_RANGE_DAYS = 30;

export interface AiUsageRow {
  /** total | chat | embedding | platform | workspace | unknown | the row's kind (model) | workspace | day. */
  groupKey: string;
  accountId: string | null;
  workspaceName: string | null;
  planId: string | null;
  provider: string | null;
  model: string | null;
  day: string | null;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Sum of the stored cost of the priced calls. */
  costMicroUsd: number;
  /** Calls stored without a cost (no price at the time): the cost above is then a floor. */
  unpricedCalls: number;
  /** AI credits used, in quarter credits; null where credits cannot be split (key source, model). */
  creditQuarters: number | null;
}

export interface AiUsageRange { from: string; to: string }

export interface AiUsageReport {
  range: AiUsageRange;
  total: AiUsageRow;
  kinds: AiUsageRow[];
  keySources: AiUsageRow[];
  workspaces: AiUsageRow[];
  models: AiUsageRow[];
  days: AiUsageRow[];
}

export interface AiPriceRow {
  id: string;
  provider: string;
  model: string;
  kind: 'chat' | 'embedding';
  inputMicroUsdPerMtok: number;
  outputMicroUsdPerMtok: number;
  effectiveFrom: string;
  source: 'manual' | 'openrouter';
}

/** An OpenRouter price change of more than half, waiting for an answer. Prices in micro-USD per million tokens. */
export interface AiPriceHoldRow {
  id: string;
  provider: string;
  model: string;
  kind: 'chat' | 'embedding';
  /** The price in effect now. */
  currentInput: number;
  currentOutput: number;
  /** OpenRouter's price when it was last checked. */
  proposedInput: number;
  proposedOutput: number;
  firstSeen: string;
  lastSeen: string;
}

export interface AiMissingPriceRow {
  provider: string;
  model: string;
  kind: 'chat' | 'embedding';
  calls: number;
  totalTokens: number;
  lastSeen: string;
}

export interface AiCostAlert {
  /** null: the alert is off. */
  dailyMicroUsd: number | null;
  updatedBy: string | null;
  updatedAt: string | null;
  days: number;
  workspaces: { accountId: string; workspaceName: string; planId: string; day: string; costMicroUsd: number; calls: number }[];
}

// ---------------------------------------------------------------- dates (IST)

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;

/** Today's date in India (the billing calendar), YYYY-MM-DD. */
export const istToday = (now = Date.now()): string => new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);
const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const validDay = (v: unknown): v is string => typeof v === 'string' && DAY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

/**
 * from/to (YYYY-MM-DD, IST days, both included) from the query string, or the last 30 days when both are
 * absent. null when malformed, reversed, longer than MAX_RANGE_DAYS or ending after tomorrow.
 */
export function parseUsageRange(params: URLSearchParams | { from?: unknown; to?: unknown }, now = Date.now()): AiUsageRange | null {
  const get = (k: 'from' | 'to') => (params instanceof URLSearchParams ? params.get(k) : (params[k] as unknown));
  const rawFrom = get('from');
  const rawTo = get('to');
  const today = istToday(now);
  if ((rawFrom === null || rawFrom === undefined) && (rawTo === null || rawTo === undefined))
    return { from: addDays(today, -(DEFAULT_RANGE_DAYS - 1)), to: today };
  if (!validDay(rawFrom) || !validDay(rawTo)) return null;
  const span = (Date.parse(rawTo) - Date.parse(rawFrom)) / DAY_MS;
  if (span < 0 || span > MAX_RANGE_DAYS - 1 || rawTo > addDays(today, 1)) return null;
  return { from: rawFrom, to: rawTo };
}

// ---------------------------------------------------------------- database calls

const OWN_ERRORS: Record<string, number> = {
  invalid_usage_range: 400, invalid_usage_group: 400, invalid_ai_price: 400, invalid_ai_cost_alert: 400,
  ai_price_hold_not_open: 409, ai_price_hold_changed: 409, ai_price_hold_stale: 409,
};

async function call<T>(run: (db: ReturnType<typeof getPlatformPrisma>) => Promise<T>): Promise<T> {
  try {
    return await run(getPlatformPrisma());
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const own = Object.keys(OWN_ERRORS).find((code) => new RegExp(`\\b${code}\\b`).test(message));
    if (own) throw new AuthError(own, OWN_ERRORS[own], own);
    return platformDbError(error);
  }
}

const num = (v: unknown): number => (v == null ? 0 : Number(v));
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));
const str = (v: unknown): string | null => (v == null ? null : String(v));
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const day = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

function toUsageRow(r: Record<string, unknown>): AiUsageRow {
  return {
    groupKey: String(r.group_key), accountId: str(r.account_id), workspaceName: str(r.workspace_name), planId: str(r.plan_id),
    provider: str(r.provider), model: str(r.model), day: day(r.day), calls: num(r.calls), promptTokens: num(r.prompt_tokens),
    completionTokens: num(r.completion_tokens), totalTokens: num(r.total_tokens), costMicroUsd: num(r.cost_micro_usd),
    unpricedCalls: num(r.unpriced_calls), creditQuarters: numOrNull(r.credit_quarters),
  };
}

/**
 * One grouping of the range's usage, as the database sums it and in its order. crm_platform_ai_usage has no ORDER BY for 'kind' and
 * 'key_source', so PostgreSQL's join decides theirs: those get a fixed order here (group_key repeats in the other groupings).
 */
export async function platformAiUsage(range: AiUsageRange, group: AiUsageGroup): Promise<AiUsageRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM crm_platform_ai_usage(${range.from}::date, ${range.to}::date, ${group}::text) WITH ORDINALITY
    ORDER BY CASE WHEN ${group}::text IN ('kind','key_source')
      THEN array_position(ARRAY['chat','embedding','platform','workspace','unknown'], group_key) END, ordinality`);
  return rows.map(toUsageRow);
}

/** Every grouping of the range, for the console page. */
export async function platformAiUsageReport(range: AiUsageRange): Promise<AiUsageReport> {
  const [total, kinds, keySources, workspaces, models, days] = await Promise.all(
    (['total', 'kind', 'key_source', 'workspace', 'model', 'day'] as const).map((g) => platformAiUsage(range, g)));
  return { range, total: total[0], kinds, keySources, workspaces, models, days };
}

/** The price in effect now for every model that has one. */
export async function listPlatformAiPrices(): Promise<AiPriceRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_ai_prices()`);
  return rows.map((r) => ({
    id: String(r.id), provider: String(r.provider), model: String(r.model), kind: r.kind as AiPriceRow['kind'],
    inputMicroUsdPerMtok: num(r.input_micro_usd_per_mtok), outputMicroUsdPerMtok: num(r.output_micro_usd_per_mtok),
    effectiveFrom: iso(r.effective_from), source: r.source as AiPriceRow['source'],
  }));
}

/** Models used in the last `days` days whose calls were stored without a cost and that still have no price. */
export async function listMissingAiPrices(days = 30): Promise<AiMissingPriceRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_ai_prices_missing(${days}::int)`);
  return rows.map((r) => ({
    provider: String(r.provider), model: String(r.model), kind: r.kind as AiMissingPriceRow['kind'], calls: num(r.calls),
    totalTokens: num(r.total_tokens), lastSeen: iso(r.last_seen),
  }));
}

// ---------------------------------------------------------------- price changes

/** "0.15" dollars -> 150000 micro-USD, exactly (at most 6 decimals, at most $1,000,000). null when not a price. */
export function dollarsToMicro(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{1,7})(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!m) return null;
  const micro = Number(m[1]) * 1_000_000 + Number((m[2] ?? '').padEnd(6, '0'));
  return micro <= 1_000_000_000_000 ? micro : null;
}

const priceSchema = z.strictObject({
  provider: z.string().trim().regex(/^[a-z0-9_]{1,64}$/),
  model: z.string().trim().min(1).max(200).regex(/^[^\s\p{Cc}]+$/u),
  kind: z.enum(['chat', 'embedding']),
  /** Dollars per million tokens, as typed ("0.15"). */
  input: z.string(),
  output: z.string(),
  reason: z.string().trim().min(10).max(500),
});

export interface AiPriceInput {
  provider: string;
  model: string;
  kind: 'chat' | 'embedding';
  inputMicroUsdPerMtok: number;
  outputMicroUsdPerMtok: number;
  reason: string;
}

/** The price body, or null. The database repeats every check. */
export function parseAiPriceInput(raw: unknown): AiPriceInput | null {
  const parsed = priceSchema.safeParse(raw);
  if (!parsed.success) return null;
  const input = dollarsToMicro(parsed.data.input);
  const output = dollarsToMicro(parsed.data.output);
  if (input === null || output === null) return null;
  return { provider: parsed.data.provider, model: parsed.data.model.toLowerCase(), kind: parsed.data.kind, inputMicroUsdPerMtok: input,
    outputMicroUsdPerMtok: output, reason: parsed.data.reason };
}

/**
 * A new price from now on, with a reason and an audit row ('ai_price.changed'); changed false when it
 * equals the price in effect. Calls already made keep the cost they were stored with. Each server
 * process picks the new price up within a minute (src/lib/ai/pricing.ts caches prices that long).
 */
export async function setPlatformAiPrice(admin: PlatformAdmin, input: AiPriceInput): Promise<{ changed: boolean }> {
  const rows = await call((db) => db.$queryRaw<{ result: { changed: boolean } }[]>`
    SELECT crm_platform_ai_price_set(${admin.email}::text, ${input.reason}::text, ${input.provider}::text, ${input.model}::text,
      ${input.kind}::text, ${input.inputMicroUsdPerMtok}::bigint, ${input.outputMicroUsdPerMtok}::bigint) AS result`);
  return { changed: rows[0].result.changed === true };
}

// ---------------------------------------------------------------- held price changes (daily OpenRouter refresh)

/** The price changes waiting for approval, oldest first. */
export async function listAiPriceHolds(): Promise<AiPriceHoldRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_ai_price_holds()`);
  return rows.map((r) => ({
    id: String(r.id), provider: String(r.provider), model: String(r.model), kind: r.kind as AiPriceHoldRow['kind'],
    currentInput: num(r.current_input_micro_usd_per_mtok), currentOutput: num(r.current_output_micro_usd_per_mtok),
    proposedInput: num(r.proposed_input_micro_usd_per_mtok), proposedOutput: num(r.proposed_output_micro_usd_per_mtok),
    firstSeen: iso(r.first_seen_at), lastSeen: iso(r.last_seen_at),
  }));
}

const microPrice = z.number().int().min(0).max(1_000_000_000_000);
const holdSchema = z.strictObject({
  id: z.uuid(),
  action: z.enum(['approve', 'dismiss']),
  /** The proposed price as the admin saw it, in micro-USD: refused when the proposal has changed since. */
  input: microPrice,
  output: microPrice,
  reason: z.string().trim().min(10).max(500),
});
export type AiPriceHoldInput = z.infer<typeof holdSchema>;

/** The answer to a held price change, or null. The database repeats every check. */
export function parseAiPriceHoldInput(raw: unknown): AiPriceHoldInput | null {
  const parsed = holdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Approve: the proposal is the price from now on. Dismiss: the old price stays. Audited either way. */
export async function resolveAiPriceHold(admin: PlatformAdmin, input: AiPriceHoldInput): Promise<{ approved: boolean }> {
  const rows = await call((db) => db.$queryRaw<{ result: { approved: boolean } }[]>`
    SELECT crm_platform_ai_price_hold_resolve(${admin.email}::text, ${input.reason}::text, ${input.id}::uuid,
      ${input.action === 'approve'}::boolean, ${input.input}::bigint, ${input.output}::bigint) AS result`);
  return { approved: rows[0].result.approved === true };
}

// ---------------------------------------------------------------- daily cost alert

export const ALERT_DAYS = [1, 7, 14, 31] as const;

export async function getAiCostAlert(days = 7): Promise<AiCostAlert> {
  const rows = await call((db) => db.$queryRaw<{ alert: Record<string, unknown> }[]>`SELECT crm_platform_ai_cost_alert(${days}::int) AS alert`);
  const a = rows[0].alert;
  const list = (a.workspaces as Record<string, unknown>[] | null) ?? [];
  return {
    dailyMicroUsd: numOrNull(a.daily_micro_usd), updatedBy: str(a.updated_by), updatedAt: a.updated_at == null ? null : iso(a.updated_at),
    days: num(a.days),
    workspaces: list.map((w) => ({ accountId: String(w.account_id), workspaceName: String(w.workspace_name), planId: String(w.plan_id),
      day: String(w.day), costMicroUsd: num(w.cost_micro_usd), calls: num(w.calls) })),
  };
}

const alertSchema = z.strictObject({
  /** Dollars per workspace per day ("25"), or null to turn the alert off. */
  daily: z.string().nullable(),
  reason: z.string().trim().min(10).max(500),
});

/** { dailyMicroUsd (null = off), reason }, or null. */
export function parseAiCostAlertInput(raw: unknown): { dailyMicroUsd: number | null; reason: string } | null {
  const parsed = alertSchema.safeParse(raw);
  if (!parsed.success) return null;
  if (parsed.data.daily === null) return { dailyMicroUsd: null, reason: parsed.data.reason };
  const micro = dollarsToMicro(parsed.data.daily);
  return micro && micro > 0 ? { dailyMicroUsd: micro, reason: parsed.data.reason } : null;
}

/** Sets or clears the threshold, with a reason and an audit row ('ai_cost_alert.changed'). */
export async function setAiCostAlert(admin: PlatformAdmin, input: { dailyMicroUsd: number | null; reason: string }): Promise<{ changed: boolean }> {
  const rows = await call((db) => db.$queryRaw<{ result: { changed: boolean } }[]>`
    SELECT crm_platform_ai_cost_alert_set(${admin.email}::text, ${input.reason}::text, ${input.dailyMicroUsd}::bigint) AS result`);
  return { changed: rows[0].result.changed === true };
}

// ---------------------------------------------------------------- CSV

const USD = (micro: number) => (micro / 1_000_000).toFixed(6);
const credits = (q: number | null) => (q == null ? null : q / 4);
/** Dollars per AI credit, or empty when no credits were used. */
const perCredit = (r: AiUsageRow) => (r.creditQuarters ? (r.costMicroUsd / 1_000_000 / (r.creditQuarters / 4)).toFixed(6) : null);
const NUMBERS = ['Calls', 'Input tokens', 'Output tokens', 'Total tokens', 'Cost (USD)', 'Calls without a price'];
const numbers = (r: AiUsageRow) => [r.calls, r.promptTokens, r.completionTokens, r.totalTokens, USD(r.costMicroUsd), r.unpricedCalls];

const CSV: Record<AiUsageExport, { headers: string[]; cells: (r: AiUsageRow) => unknown[] }> = {
  kind: { headers: ['Kind', ...NUMBERS, 'AI credits'], cells: (r) => [r.groupKey, ...numbers(r), credits(r.creditQuarters)] },
  key_source: { headers: ['Key', ...NUMBERS], cells: (r) => [r.groupKey, ...numbers(r)] },
  workspace: {
    headers: ['Workspace id', 'Workspace', 'Plan', ...NUMBERS, 'AI credits', 'Cost per credit (USD)'],
    cells: (r) => [r.accountId, r.workspaceName, r.planId, ...numbers(r), credits(r.creditQuarters), perCredit(r)],
  },
  model: { headers: ['Kind', 'Provider', 'Model', ...NUMBERS], cells: (r) => [r.groupKey, r.provider, r.model, ...numbers(r)] },
  day: { headers: ['Day (IST)', ...NUMBERS, 'AI credits'], cells: (r) => [r.day, ...numbers(r), credits(r.creditQuarters)] },
};

/** One table as CSV (BOM, CRLF, every cell quoted and formula-safe): ids, names and numbers only. */
export function aiUsageCsv(group: AiUsageExport, rows: AiUsageRow[]): string {
  const spec = CSV[group];
  const lines = [spec.headers.map(csvCell).join(',')];
  for (const r of rows) lines.push(spec.cells(r).map(csvCell).join(','));
  return `﻿${lines.join('\r\n')}\r\n`;
}

const exportSchema = z.strictObject({ from: z.string(), to: z.string(), group: z.enum(AI_USAGE_EXPORTS) });

export function parseAiUsageExport(raw: unknown, now = Date.now()): { range: AiUsageRange; group: AiUsageExport } | null {
  const parsed = exportSchema.safeParse(raw);
  if (!parsed.success) return null;
  const range = parseUsageRange({ from: parsed.data.from, to: parsed.data.to }, now);
  return range ? { range, group: parsed.data.group } : null;
}

/** One table of the range as CSV, rate limited per admin and recorded in the platform audit trail before it is returned. */
export async function exportAiUsage(admin: PlatformAdmin, input: { range: AiUsageRange; group: AiUsageExport }, request: Request):
  Promise<{ csv: string; rows: number }> {
  const limit = await checkRateLimit(`platform:export:${admin.userId}`, { limit: 5, windowMs: 10 * 60_000 });
  if (!limit.success) throw new AuthError('Too many exports. Try again in a few minutes.', 429, 'rate_limited');
  const rows = await platformAiUsage(input.range, input.group);
  await recordPlatformAudit({
    adminEmail: admin.email, action: 'ai_usage.exported', reason: null, ipHash: hashRequestIp(request),
    detail: { group: input.group, from: input.range.from, to: input.range.to, rows: rows.length },
  });
  return { csv: aiUsageCsv(input.group, rows), rows: rows.length };
}
