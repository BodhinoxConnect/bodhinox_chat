/**
 * v3.0-g: the alerts a workspace gives its new members (workspace_alert_settings.member_default_alerts).
 * Server only, behind MESSAGE_SOUND_ENABLED (see ./message-sound).
 *
 * An admin saves them. They are applied once, on the member's first signed-in load, as the member and under
 * RLS, and only to someone who joined after defaults were first saved. A choice the member already stored
 * always wins, and editing the defaults later changes nobody who was already looked at.
 *
 * ./preferences must not import this file.
 */
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { IN_APP_FIXED_EVENTS, type NotificationEvent } from '@/lib/inbox/notify';
import { DEFAULT_SOUND_VOLUME, isSoundVolume, rowToSound, type MessageSound, type SoundRow } from './message-sound';
import { visibleNotificationEvents } from './preferences';

/** The events an admin can preset. Not the assignment alert (A03 236): only the member turns its email and push on, and in-app is always on. */
export const memberDefaultEvents = (): readonly NotificationEvent[] => visibleNotificationEvents().filter((event) => !IN_APP_FIXED_EVENTS.includes(event));

export interface MemberAlertDefaults {
  events: { event: NotificationEvent; in_app: boolean; email: boolean; push: boolean }[];
  sound: boolean;
  sound_volume: number;
}

export interface StoredMemberAlertDefaults {
  defaults: MemberAlertDefaults | null;
  since: string | null;
}

export class MemberAlertDefaultsError extends Error {
  constructor() {
    super('invalid_defaults');
    this.name = 'MemberAlertDefaultsError';
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The value as an object with exactly these keys; throws otherwise. */
function exactly(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = record(value);
  if (!object || Object.keys(object).length !== keys.length || !keys.every((key) => Object.hasOwn(object, key)))
    throw new MemberAlertDefaultsError();
  return object;
}

/** Validates a PUT body, { defaults: null } to remove them or { defaults: { events, sound, sound_volume } }. Pure. */
export function parseMemberAlertDefaultsInput(body: unknown, visible: readonly string[]): MemberAlertDefaults | null {
  const { defaults } = exactly(body, ['defaults']);
  if (defaults === null) return null;
  const { events, sound, sound_volume } = exactly(defaults, ['events', 'sound', 'sound_volume']);
  if (!Array.isArray(events) || events.length > visible.length || typeof sound !== 'boolean' || !isSoundVolume(sound_volume))
    throw new MemberAlertDefaultsError();
  const seen = new Set<string>();
  return {
    events: events.map((item) => {
      const { event, in_app, email, push } = exactly(item, ['event', 'in_app', 'email', 'push']);
      if (typeof event !== 'string' || !visible.includes(event) || seen.has(event)
        || typeof in_app !== 'boolean' || typeof email !== 'boolean' || typeof push !== 'boolean') throw new MemberAlertDefaultsError();
      seen.add(event);
      return { event: event as NotificationEvent, in_app, email, push };
    }),
    sound,
    sound_volume,
  };
}

/** Reads the stored JSON; anything unknown, hidden or malformed is dropped rather than failing. Pure. */
export function storedMemberAlertDefaults(json: unknown, visible: readonly string[]): MemberAlertDefaults | null {
  const stored = record(json);
  if (!stored) return null;
  const events = record(stored.events) ?? {};
  return {
    events: visible.flatMap((event) => {
      const row = Object.hasOwn(events, event) ? record(events[event]) : null;
      return row && typeof row.in_app === 'boolean' && typeof row.email === 'boolean' && typeof row.push === 'boolean'
        ? [{ event: event as NotificationEvent, in_app: row.in_app, email: row.email, push: row.push }] : [];
    }),
    sound: stored.sound === true,
    sound_volume: isSoundVolume(stored.sound_volume) ? stored.sound_volume : DEFAULT_SOUND_VOLUME,
  };
}

type DefaultsRow = { member_default_alerts: unknown; member_defaults_since: Date | null };

const toStored = (row?: DefaultsRow): StoredMemberAlertDefaults => ({
  defaults: storedMemberAlertDefaults(row?.member_default_alerts, memberDefaultEvents()),
  since: row?.member_defaults_since?.toISOString() ?? null,
});

export async function loadMemberAlertDefaults(tenant: TenantContext): Promise<StoredMemberAlertDefaults> {
  const rows = await withTenant(tenant, (tx) => tx.$queryRaw<DefaultsRow[]>`
    SELECT member_default_alerts, member_defaults_since FROM workspace_alert_settings WHERE account_id=${tenant.accountId}::uuid`);
  return toStored(rows[0]);
}

/** Saves (or with null removes) the defaults as the admin (RLS admin write), with one audit row of counts only. */
export async function saveMemberAlertDefaults(tenant: TenantContext, defaults: MemberAlertDefaults | null): Promise<StoredMemberAlertDefaults> {
  const json = defaults && JSON.stringify({
    events: Object.fromEntries(defaults.events.map(({ event, in_app, email, push }) => [event, { in_app, email, push }])),
    sound: defaults.sound,
    sound_volume: defaults.sound_volume,
  });
  return withTenant(tenant, async (tx) => {
    const rows = await tx.$queryRaw<DefaultsRow[]>`
      INSERT INTO workspace_alert_settings(account_id, member_default_alerts, member_defaults_since, updated_by)
      VALUES(${tenant.accountId}::uuid, ${json}::jsonb, CASE WHEN ${json}::jsonb IS NULL THEN NULL ELSE now() END, ${tenant.userId ?? null}::uuid)
      ON CONFLICT(account_id) DO UPDATE SET member_default_alerts=EXCLUDED.member_default_alerts,
        member_defaults_since=CASE WHEN EXCLUDED.member_default_alerts IS NULL THEN NULL
          ELSE COALESCE(workspace_alert_settings.member_defaults_since, now()) END,
        updated_by=EXCLUDED.updated_by
      RETURNING member_default_alerts, member_defaults_since`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${tenant.accountId}::uuid, ${tenant.userId ?? null}::uuid, 'member_alert_defaults.updated', ${tenant.accountId},
        ${JSON.stringify({ events: defaults?.events.length ?? 0, sound: defaults?.sound ?? false, cleared: defaults === null })}::jsonb)`;
    return toStored(rows[0]);
  });
}

type OwnRow = SoundRow & { alert_defaults_applied_at: Date | null };

async function ownRow(tx: TenantTransaction, accountId: string, userId: string): Promise<OwnRow | undefined> {
  const rows = await tx.$queryRaw<OwnRow[]>`
    SELECT sound_enabled, sound_volume, alert_defaults_applied_at FROM member_preferences
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
  return rows[0];
}

/** The signed-in member's sound; the first call for a member also applies the workspace's defaults, once. */
export async function loadMessageSoundApplyingDefaults(tenant: TenantContext): Promise<MessageSound> {
  if (!tenant.userId) throw new Error('The message sound needs a member');
  const { accountId, userId } = tenant;
  return withTenant(tenant, async (tx) => {
    const row = await ownRow(tx, accountId, userId);
    if (row?.alert_defaults_applied_at) return rowToSound(row);
    // One load claims the member. A second tab waits here for the first to commit, then gets no row back.
    const claimed = await tx.$queryRaw<unknown[]>`
      INSERT INTO member_preferences(account_id,user_id,alert_defaults_applied_at)
      VALUES(${accountId}::uuid,${userId}::uuid,now())
      ON CONFLICT (account_id,user_id) DO UPDATE SET alert_defaults_applied_at=now()
        WHERE member_preferences.alert_defaults_applied_at IS NULL
      RETURNING 1`;
    if (!claimed.length) return rowToSound(await ownRow(tx, accountId, userId));
    // No row: no defaults, or this member was here before them. The claim stands, so they never apply later.
    const found = await tx.$queryRaw<{ member_default_alerts: unknown }[]>`
      SELECT s.member_default_alerts FROM workspace_alert_settings s
      JOIN account_memberships m ON m.account_id=s.account_id AND m.user_id=${userId}::uuid
      WHERE s.account_id=${accountId}::uuid AND s.member_default_alerts IS NOT NULL AND m.created_at >= s.member_defaults_since`;
    const defaults = storedMemberAlertDefaults(found[0]?.member_default_alerts, memberDefaultEvents());
    if (defaults) {
      const { events } = defaults;
      if (events.length)
        await tx.$executeRaw`
          INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push)
          SELECT ${accountId}::uuid, ${userId}::uuid, d.event, d.in_app, d.email, d.push
          FROM unnest(${events.map((e) => e.event)}::text[], ${events.map((e) => e.in_app)}::boolean[],
            ${events.map((e) => e.email)}::boolean[], ${events.map((e) => e.push)}::boolean[]) AS d(event, in_app, email, push)
          ON CONFLICT (account_id,user_id,event) DO NOTHING`;
      await tx.$executeRaw`
        UPDATE member_preferences SET sound_enabled=COALESCE(sound_enabled, ${defaults.sound}),
          sound_volume=COALESCE(sound_volume, ${defaults.sound_volume}::smallint)
        WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
    }
    return rowToSound(await ownRow(tx, accountId, userId));
  });
}
