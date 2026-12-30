/**
 * v1.3-e: a workspace's own usage alert levels, who gets them, and one "estimated WhatsApp charges this month"
 * alert (workspace_alert_settings, docs/billing-limits.md). Server only.
 *
 * Behind USAGE_ALERT_SETTINGS_ENABLED, exactly 'true' on web and worker. Off: the settings are never read, the
 * sweep and the write-path notices use 80 and 100 and tell every owner and admin, and no spend alert is sent.
 *
 * Only owners, admins and billing admins (v3.2-b, billingManager: "admin" below) can be chosen: the spend alert carries
 * WhatsApp costs, which RLS shows to admins only, and a billing admin is one in the billing area.
 * The list is checked when saved and again when an alert goes out; when nobody on it is left, every owner and
 * admin is told. Meta gives no balance, so the spend figure is the sum of Meta's own daily figures
 * (whatsapp_message_costs), an estimate that can be a day late.
 *
 * Must not import ./usage-alerts or ./usage-notices: both import this file.
 */
import { countedDays, figureGaps, type FigureGaps } from '@/lib/analytics/known-days';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { formatMajor } from '@/lib/format/money';
import { getT } from '@/lib/i18n/translate';
import { createNotification } from '@/lib/inbox/notify';
import { BILLING_LINK, billingManager } from './billing-notify';
import {
  DEFAULT_USAGE_ALERT_THRESHOLDS,
  MAX_USAGE_ALERT_THRESHOLDS,
  MIN_USAGE_ALERT_THRESHOLD,
  USAGE_NOTICE_THRESHOLDS,
} from './entitlements-catalogue';
import { usagePeriod } from './usage';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_USAGE_ALERT_RECIPIENTS = 20;
const MAX_SPEND_AMOUNT = 100_000_000;

export function usageAlertSettingsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.USAGE_ALERT_SETTINGS_ENABLED === 'true';
}

export type UsageAlertSettingsCode = 'invalid_thresholds' | 'invalid_recipients' | 'invalid_amount' | 'no_cost_data';
export class UsageAlertSettingsError extends Error {
  constructor(readonly code: UsageAlertSettingsCode) {
    super(code);
    this.name = 'UsageAlertSettingsError';
  }
}

export interface UsageAlertSettingsInput {
  thresholds: number[];
  /** null: every owner and admin. */
  recipients: string[] | null;
  /** In the major unit of the currency Meta reports; null: no spend alert. */
  spend_alert_amount: number | null;
}

export interface UsageAlertSettings {
  settings: UsageAlertSettingsInput & { spend_alert_currency: string | null };
  admins: { user_id: string; name: string; role: string }[];
  /** `gaps`: what is not in month_to_date, only while the spend report is on. */
  spend: { currency: string | null; month_to_date: number; synced_at: string | null; gaps?: FigureGaps };
}

const ascending = (levels: readonly number[]) => levels.map(Number).sort((a, b) => a - b);

/** The levels and recipients in force. No query while the switch is off. */
export async function readUsageAlertConfig(tx: TenantTransaction, accountId: string): Promise<{ thresholds: number[]; recipients: string[] | null }> {
  if (!usageAlertSettingsEnabled()) return { thresholds: [...USAGE_NOTICE_THRESHOLDS], recipients: null };
  const [row] = await tx.$queryRaw<{ usage_thresholds: number[] | null; usage_recipients: string[] | null }[]>`
    SELECT usage_thresholds, usage_recipients::text[] AS usage_recipients FROM workspace_alert_settings WHERE account_id=${accountId}::uuid`;
  return { thresholds: ascending(row?.usage_thresholds ?? DEFAULT_USAGE_ALERT_THRESHOLDS), recipients: row?.usage_recipients ?? null };
}

/** The current owners and admins among `chosen`; every owner and admin when nothing is chosen or nobody chosen is left. */
export async function usageAlertRecipients(tx: TenantTransaction, accountId: string, chosen: string[] | null): Promise<string[]> {
  const rows = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT m.user_id::text AS user_id FROM account_memberships m
    WHERE m.account_id=${accountId}::uuid AND ${billingManager} ORDER BY m.user_id LIMIT 200`;
  const admins = rows.map((row) => row.user_id);
  const kept = chosen ? admins.filter((id) => chosen.includes(id)) : [];
  return kept.length ? kept : admins;
}

/** Validates a PUT body, exactly { thresholds, recipients, spend_alert_amount }. 100 is always added. Pure. */
export function parseUsageAlertSettingsInput(body: unknown): UsageAlertSettingsInput {
  const keys = ['thresholds', 'recipients', 'spend_alert_amount'];
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== keys.length || !keys.every((key) => key in body))
    throw new UsageAlertSettingsError('invalid_thresholds');
  const input = body as Record<string, unknown>;

  const levels = input.thresholds;
  if (!Array.isArray(levels) || !levels.every((n) => Number.isInteger(n) && n >= MIN_USAGE_ALERT_THRESHOLD && n <= 100))
    throw new UsageAlertSettingsError('invalid_thresholds');
  const thresholds = ascending([...new Set<number>([...levels, 100])]);
  if (thresholds.length > MAX_USAGE_ALERT_THRESHOLDS) throw new UsageAlertSettingsError('invalid_thresholds');

  let recipients: string[] | null = null;
  if (input.recipients !== null) {
    const ids = input.recipients;
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_USAGE_ALERT_RECIPIENTS || !ids.every((id) => typeof id === 'string' && UUID.test(id)))
      throw new UsageAlertSettingsError('invalid_recipients');
    recipients = ids.map((id: string) => id.toLowerCase());
    if (new Set(recipients).size !== recipients.length) throw new UsageAlertSettingsError('invalid_recipients');
  }

  let amount: number | null = null;
  if (input.spend_alert_amount !== null) {
    if (typeof input.spend_alert_amount !== 'number' || !Number.isFinite(input.spend_alert_amount)) throw new UsageAlertSettingsError('invalid_amount');
    amount = Math.round(input.spend_alert_amount * 100) / 100;
    if (amount <= 0 || amount > MAX_SPEND_AMOUNT) throw new UsageAlertSettingsError('invalid_amount');
  }
  return { thresholds, recipients, spend_alert_amount: amount };
}

/** The month before 'YYYY-MM'. */
const monthBefore = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 2, 1)).toISOString().slice(0, 7);

/** The currency Meta charged this workspace most in, over the last 35 days; null without any charge. */
async function costCurrency(tx: TenantTransaction, accountId: string): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ currency: string }[]>`
    SELECT currency FROM whatsapp_message_costs
    WHERE account_id=${accountId}::uuid AND currency IS NOT NULL AND day >= (now() AT TIME ZONE 'UTC')::date - 35
      AND ${countedDays()}
    GROUP BY currency HAVING sum(cost) > 0 ORDER BY sum(cost) DESC, currency LIMIT 1`;
  return row?.currency ?? null;
}

/** Meta's figures for the month ('YYYY-MM') in one currency. */
async function monthSpend(tx: TenantTransaction, accountId: string, currency: string, month: string): Promise<number> {
  const first = `${month}-01`;
  const [row] = await tx.$queryRaw<{ spend: number }[]>`
    SELECT COALESCE(sum(cost), 0)::float8 AS spend FROM whatsapp_message_costs
    WHERE account_id=${accountId}::uuid AND currency=${currency}
      AND day >= ${first}::date AND day < (${first}::date + interval '1 month')::date
      AND ${countedDays()}`;
  return Number(row?.spend ?? 0);
}

async function readSettings(tx: TenantTransaction, accountId: string): Promise<UsageAlertSettings> {
  const [row] = await tx.$queryRaw<{ usage_thresholds: number[] | null; usage_recipients: string[] | null; amount: number | null; currency: string | null }[]>`
    SELECT usage_thresholds, usage_recipients::text[] AS usage_recipients, spend_alert_amount::float8 AS amount, spend_alert_currency AS currency
    FROM workspace_alert_settings WHERE account_id=${accountId}::uuid`;
  const admins = await tx.$queryRaw<{ user_id: string; name: string; role: string }[]>`
    SELECT m.user_id::text AS user_id, COALESCE(p.full_name, '') AS name, CASE WHEN m.custom_role_id IS NULL THEN m.role ELSE 'admin' END AS role
    FROM account_memberships m LEFT JOIN profiles p ON p.user_id=m.user_id
    WHERE m.account_id=${accountId}::uuid AND ${billingManager} ORDER BY m.created_at, m.user_id LIMIT 200`;
  const [synced] = await tx.$queryRaw<{ at: Date | null }[]>`
    SELECT max(synced_at) AS at FROM whatsapp_message_costs WHERE account_id=${accountId}::uuid`;
  // A saved amount is compared in its own currency, so that is the one shown.
  const currency = row?.currency ?? (await costCurrency(tx, accountId));
  const today = new Date().toISOString().slice(0, 10);
  const gaps = await figureGaps(tx, accountId, `${today.slice(0, 7)}-01`, today);
  return {
    settings: {
      thresholds: ascending(row?.usage_thresholds ?? DEFAULT_USAGE_ALERT_THRESHOLDS),
      recipients: row?.usage_recipients ?? null,
      spend_alert_amount: row?.amount ?? null,
      spend_alert_currency: row?.currency ?? null,
    },
    admins,
    spend: {
      currency,
      month_to_date: currency ? await monthSpend(tx, accountId, currency, usagePeriod()) : 0,
      synced_at: synced?.at ? new Date(synced.at).toISOString() : null,
      ...(gaps ? { gaps } : {}),
    },
  };
}

/** The settings, the people who can be chosen and this month's figures, read as the admin under RLS. */
export function loadUsageAlertSettings(tenant: TenantContext): Promise<UsageAlertSettings> {
  return withTenant(tenant, (tx) => readSettings(tx, tenant.accountId));
}

/**
 * Saves the settings as the admin (RLS admin write) with one audit row: levels, a count of people and whether a
 * spend alert is set, never who or how much. A changed amount can alert again this month,
 * never about the month before it.
 */
export function saveUsageAlertSettings(tenant: TenantContext, input: UsageAlertSettingsInput): Promise<UsageAlertSettings> {
  const { accountId } = tenant;
  const userId = tenant.userId ?? null;
  return withTenant(tenant, async (tx) => {
    if (input.recipients) {
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM account_memberships m
        WHERE m.account_id=${accountId}::uuid AND ${billingManager} AND m.user_id = ANY(${input.recipients}::uuid[])`;
      if (n !== input.recipients.length) throw new UsageAlertSettingsError('invalid_recipients');
    }
    let currency: string | null = null;
    if (input.spend_alert_amount !== null) {
      // The server picks the currency from Meta's figures for the first amount; after that it stays until the amount is removed.
      const [saved] = await tx.$queryRaw<{ currency: string | null }[]>`
        SELECT spend_alert_currency AS currency FROM workspace_alert_settings WHERE account_id=${accountId}::uuid`;
      currency = saved?.currency ?? (await costCurrency(tx, accountId));
      if (!currency) throw new UsageAlertSettingsError('no_cost_data');
    }
    await tx.$executeRaw`
      INSERT INTO workspace_alert_settings AS s (account_id, usage_thresholds, usage_recipients, spend_alert_amount, spend_alert_currency, updated_by, spend_alert_prior_period)
      VALUES (${accountId}::uuid, ${input.thresholds}::smallint[], ${input.recipients}::uuid[],
        ${input.spend_alert_amount}::float8::numeric(14,2), ${currency}::text, ${userId}::uuid, ${monthBefore(usagePeriod())})
      ON CONFLICT (account_id) DO UPDATE SET usage_thresholds=EXCLUDED.usage_thresholds, usage_recipients=EXCLUDED.usage_recipients,
        spend_alert_amount=EXCLUDED.spend_alert_amount, spend_alert_currency=EXCLUDED.spend_alert_currency, updated_by=EXCLUDED.updated_by,
        spend_alert_notified_period=CASE WHEN s.spend_alert_amount IS NOT DISTINCT FROM EXCLUDED.spend_alert_amount
          AND s.spend_alert_currency IS NOT DISTINCT FROM EXCLUDED.spend_alert_currency THEN s.spend_alert_notified_period END,
        spend_alert_prior_period=CASE WHEN s.spend_alert_amount IS NOT DISTINCT FROM EXCLUDED.spend_alert_amount
          AND s.spend_alert_currency IS NOT DISTINCT FROM EXCLUDED.spend_alert_currency THEN s.spend_alert_prior_period
          ELSE EXCLUDED.spend_alert_prior_period END`;
    const audit = { thresholds: input.thresholds, recipients: input.recipients?.length ?? null, spend_alert: input.spend_alert_amount !== null };
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${accountId}::uuid, ${userId}::uuid, 'usage_alert_settings.updated', ${accountId}, ${JSON.stringify(audit)}::jsonb)`;
    return readSettings(tx, accountId);
  });
}

/**
 * Tells the chosen owners and admins, once a month, that Meta's figures for this month reached the workspace's
 * amount. Runs on the worker after the daily cost sync, the only time the figures change. On the first two days of
 * a month (India time) the month before is checked too: the figures for its last day arrive then. Each month's mark
 * and its notifications commit together, so a retry or a second run tells nobody twice. Returns whether it alerted.
 */
export async function runSpendAlert(accountId: string, at: Date = new Date()): Promise<boolean> {
  if (!UUID.test(accountId)) throw new Error('Invalid spend alert job');
  if (!usageAlertSettingsEnabled()) return false;
  const month = usagePeriod(at);
  const before = monthBefore(month);
  const late = usagePeriod(new Date(at.getTime() - 2 * 86_400_000)) === before && await alertForMonth(accountId, before, true);
  return (await alertForMonth(accountId, month, false)) || late;
}

/** One month's check. `ended`: the month before the current one, marked in spend_alert_prior_period. */
function alertForMonth(accountId: string, month: string, ended: boolean): Promise<boolean> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [row] = await tx.$queryRaw<{ amount: number | null; amount_key: string; currency: string | null; period: string | null; prior: string | null; recipients: string[] | null }[]>`
      SELECT spend_alert_amount::float8 AS amount, spend_alert_amount::text AS amount_key, spend_alert_currency AS currency,
        spend_alert_notified_period AS period, spend_alert_prior_period AS prior, usage_recipients::text[] AS recipients
      FROM workspace_alert_settings WHERE account_id=${accountId}::uuid`;
    if (!row || row.amount === null || !row.currency || row.period === month || (ended && row.prior === month)) return false;
    const spend = await monthSpend(tx, accountId, row.currency, month);
    if (spend < row.amount) return false;
    // Nothing is marked when another run got here first or an admin just changed the amount.
    // Marking a new month keeps the mark of the one before it.
    const marked = await tx.$executeRaw`UPDATE workspace_alert_settings SET
        spend_alert_prior_period=CASE WHEN ${ended}::boolean THEN ${month} WHEN spend_alert_notified_period=${monthBefore(month)}
          THEN spend_alert_notified_period ELSE spend_alert_prior_period END,
        spend_alert_notified_period=CASE WHEN ${ended}::boolean THEN spend_alert_notified_period ELSE ${month} END
      WHERE account_id=${accountId}::uuid AND spend_alert_notified_period IS DISTINCT FROM ${month}
        AND (NOT ${ended}::boolean OR spend_alert_prior_period IS DISTINCT FROM ${month})
        AND spend_alert_amount=${row.amount_key}::numeric AND spend_alert_currency=${row.currency}`;
    if (!marked) return false;
    const t = getT('UsageAlerts');
    await createNotification(tx, {
      accountId,
      userIds: await usageAlertRecipients(tx, accountId, row.recipients),
      event: 'usage_limit',
      title: t('notice.spendTitle', { limit: formatMajor(row.amount, row.currency) }),
      body: t(ended ? 'notice.spendBodyLastMonth' : 'notice.spendBody', { amount: formatMajor(Math.round(spend * 100) / 100, row.currency) }),
      link: BILLING_LINK,
      // The amount is part of the key: a changed amount is a new alert in the same month.
      dedupeKey: `usage-spend:${month}:${row.currency}:${row.amount_key}`,
    });
    return true;
  }, getWorkerPrisma());
}
