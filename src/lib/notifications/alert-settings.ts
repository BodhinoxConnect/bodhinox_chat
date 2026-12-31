/**
 * v1.3-a: which urgent alerts a workspace emails at once (workspace_alert_settings). Server only.
 *
 * Behind INSTANT_ALERT_EMAIL_ENABLED, exactly 'true' on web and worker. Off: the table is never read,
 * every email entry waits for the 30-minute digest and no instant job is queued.
 *
 * Instant is a faster email, not a new audience: a member gets one only for an event whose email choice is
 * on (except the phone-app disconnect warning, createNotification's forceEmail). A workspace that never
 * saved sends DEFAULT_INSTANT_EVENTS at once. Admins write the list, members and the worker read it.
 *
 * Must not import inbox/notify.ts or ./preferences: both sides of that would be a cycle.
 */
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';

export function instantAlertEmailEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INSTANT_ALERT_EMAIL_ENABLED === 'true';
}

export const URGENT_ALERT_EVENTS = [
  'number_quality', 'flow_failed', 'webhook_disabled', 'usage_limit', 'ai_key_failing', 'sla_breach', 'handoff_unassigned',
  // A03 (236), selectable while INBOX_TEAM_TOOLS_ENABLED is on; in the digest until an admin chooses it.
  'conversation_assigned',
] as const;
/** What a workspace that never saved sends at once: the default of workspace_alert_settings.instant_events. */
export const DEFAULT_INSTANT_EVENTS: readonly string[] = URGENT_ALERT_EVENTS.filter((event) => event !== 'conversation_assigned');

/** Instant emails per member per hour; the rest go in the digest. */
export const INSTANT_EMAIL_HOURLY_CAP = 6;
/** How long an instant entry is left to the instant job before the digest takes it. */
export const INSTANT_FRESH_MS = 10 * 60 * 1000;
export const NOTIFICATION_INSTANT_EMAIL_JOB = 'inbox.notification_instant_email';

/** The workspace's instant events; DEFAULT_INSTANT_EVENTS when never saved. */
export async function readInstantEvents(tx: TenantTransaction, accountId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ instant_events: string[] }[]>`
    SELECT instant_events FROM workspace_alert_settings WHERE account_id=${accountId}::uuid`;
  return rows[0]?.instant_events ?? [...DEFAULT_INSTANT_EVENTS];
}

/** Whether this workspace emails this event at once. No query while the switch is off or for other events. */
export async function instantEmailApplies(tx: TenantTransaction, accountId: string, event: string): Promise<boolean> {
  if (!instantAlertEmailEnabled() || !(URGENT_ALERT_EVENTS as readonly string[]).includes(event)) return false;
  return (await readInstantEvents(tx, accountId)).includes(event);
}

export class AlertSettingsError extends Error {
  constructor() {
    super('invalid_events');
    this.name = 'AlertSettingsError';
  }
}

/** Validates a PUT body, exactly { instant_events: string[] } of selectable events without repeats. Pure. */
export function parseAlertSettingsInput(body: unknown, selectable: readonly string[]): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1) throw new AlertSettingsError();
  const events = (body as { instant_events?: unknown }).instant_events;
  if (!Array.isArray(events) || events.length > selectable.length || new Set(events).size !== events.length
    || !events.every((event) => selectable.includes(event))) throw new AlertSettingsError();
  return URGENT_ALERT_EVENTS.filter((event) => events.includes(event));
}

/** Members read the list as themselves. */
export function loadAlertSettings(tenant: TenantContext): Promise<string[]> {
  return withTenant(tenant, (tx) => readInstantEvents(tx, tenant.accountId));
}

/**
 * Saves the list as the admin (RLS admin write) with one audit row of event names. An urgent event that
 * cannot be chosen yet keeps its stored or default state.
 */
export function saveAlertSettings(tenant: TenantContext, chosen: readonly string[], selectable: readonly string[]): Promise<string[]> {
  return withTenant(tenant, async (tx) => {
    const current = await readInstantEvents(tx, tenant.accountId);
    const next = URGENT_ALERT_EVENTS.filter((event) => (selectable.includes(event) ? chosen : current).includes(event));
    await tx.$executeRaw`INSERT INTO workspace_alert_settings(account_id, instant_events, updated_by)
      VALUES(${tenant.accountId}::uuid, ${next}::text[], ${tenant.userId ?? null}::uuid)
      ON CONFLICT(account_id) DO UPDATE SET instant_events=EXCLUDED.instant_events, updated_by=EXCLUDED.updated_by`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${tenant.accountId}::uuid, ${tenant.userId ?? null}::uuid, 'alert_settings.updated', ${tenant.accountId},
        ${JSON.stringify({ instant_events: next })}::jsonb)`;
    return next;
  });
}
