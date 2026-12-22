// ie-a: the workspace's quiet hours and weekly limit for automated marketing (send_guard_settings). Server only.
//
//   quietHoursEnabled, quietStart, quietEnd   minutes after local midnight; start > end spans midnight
//   weeklyMarketingLimit                      marketing messages per person in 7 days, or null for no limit
//
// Admins write it; no row means the defaults. Everything is read only while SEND_GUARD_ENABLED is on (./flag).
import { workspaceTimezone } from '@/lib/analytics/range';
import { formatClock, parseClock } from '@/lib/broadcasts/send-window';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';

export interface SendGuardSettings {
  quietHoursEnabled: boolean;
  quietStart: number;
  quietEnd: number;
  weeklyMarketingLimit: number | null;
}

/** The settings with the workspace's time zone, used for a contact whose own zone is not known. */
export interface ActiveSendGuard {
  settings: SendGuardSettings;
  workspaceZone: string;
}

export const SEND_GUARD_DEFAULTS: SendGuardSettings = { quietHoursEnabled: true, quietStart: 1260, quietEnd: 540, weeklyMarketingLimit: null };
export const WEEKLY_LIMIT_MAX = 50;

export type SendGuardSettingsErrorCode = 'invalid_quiet_hours' | 'invalid_limit';

export class SendGuardSettingsError extends Error {
  constructor(readonly code: SendGuardSettingsErrorCode) {
    super(code);
    this.name = 'SendGuardSettingsError';
  }
}

/** The settings as GET and PUT /api/account/send-guard carry them. */
export interface SendGuardSettingsJson {
  quiet_hours_enabled: boolean;
  quiet_start: string;
  quiet_end: string;
  weekly_marketing_limit: number | null;
}

export function sendGuardSettingsJson(s: SendGuardSettings): SendGuardSettingsJson {
  return {
    quiet_hours_enabled: s.quietHoursEnabled, quiet_start: formatClock(s.quietStart), quiet_end: formatClock(s.quietEnd),
    weekly_marketing_limit: s.weeklyMarketingLimit,
  };
}

/** Validates a PUT /api/account/send-guard body; every field is required. Pure. */
export function parseSendGuardInput(body: unknown): SendGuardSettings {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const clock = (value: unknown) => (typeof value === 'string' ? parseClock(value) : null);
  const quietStart = clock(input.quiet_start);
  const quietEnd = clock(input.quiet_end);
  if (typeof input.quiet_hours_enabled !== 'boolean' || quietStart === null || quietEnd === null || quietStart === quietEnd)
    throw new SendGuardSettingsError('invalid_quiet_hours');
  const limit = input.weekly_marketing_limit;
  if (limit !== null && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > WEEKLY_LIMIT_MAX))
    throw new SendGuardSettingsError('invalid_limit');
  return { quietHoursEnabled: input.quiet_hours_enabled, quietStart, quietEnd, weeklyMarketingLimit: limit };
}

/** The settings inside an existing tenant transaction; defaults when never saved. */
export async function readSendGuardSettings(tx: TenantTransaction, accountId: string): Promise<SendGuardSettings> {
  const [row] = await tx.$queryRaw<{ quiet_hours_enabled: boolean; quiet_start: number; quiet_end: number; weekly_marketing_limit: number | null }[]>`
    SELECT quiet_hours_enabled, quiet_start, quiet_end, weekly_marketing_limit FROM send_guard_settings WHERE account_id=${accountId}::uuid`;
  return row
    ? { quietHoursEnabled: row.quiet_hours_enabled, quietStart: row.quiet_start, quietEnd: row.quiet_end, weeklyMarketingLimit: row.weekly_marketing_limit }
    : { ...SEND_GUARD_DEFAULTS };
}

export async function readSendGuard(tx: TenantTransaction, accountId: string): Promise<ActiveSendGuard> {
  return { settings: await readSendGuardSettings(tx, accountId), workspaceZone: await workspaceTimezone(tx, accountId) };
}

/** Members read the settings as themselves. */
export function loadSendGuardSettings(tenant: TenantContext): Promise<ActiveSendGuard> {
  return withTenant(tenant, (tx) => readSendGuard(tx, tenant.accountId));
}

/** Saves the settings as the admin (RLS admin write) with one audit row holding the four values. */
export function saveSendGuardSettings(tenant: TenantContext, s: SendGuardSettings): Promise<ActiveSendGuard> {
  return withTenant(tenant, async (tx) => {
    await tx.$executeRaw`INSERT INTO send_guard_settings(account_id, quiet_hours_enabled, quiet_start, quiet_end, weekly_marketing_limit, updated_by)
      VALUES(${tenant.accountId}::uuid, ${s.quietHoursEnabled}, ${s.quietStart}, ${s.quietEnd}, ${s.weeklyMarketingLimit}, ${tenant.userId ?? null}::uuid)
      ON CONFLICT(account_id) DO UPDATE SET quiet_hours_enabled=EXCLUDED.quiet_hours_enabled, quiet_start=EXCLUDED.quiet_start,
        quiet_end=EXCLUDED.quiet_end, weekly_marketing_limit=EXCLUDED.weekly_marketing_limit, updated_by=EXCLUDED.updated_by`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${tenant.accountId}::uuid, ${tenant.userId ?? null}::uuid, 'send_guard.settings_updated', ${tenant.accountId},
        ${JSON.stringify(sendGuardSettingsJson(s))}::jsonb)`;
    return readSendGuard(tx, tenant.accountId);
  });
}
