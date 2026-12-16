/**
 * A member's own browser push subscriptions (push_subscriptions). The browser
 * hands over PushSubscription.toJSON(); only the known push services are
 * accepted (web-push.ts). RLS limits every read and write to the signed-in
 * member's own rows in this workspace. Each row also remembers the session that
 * last used the browser: names and messages (push-preview.ts) go only to a device
 * whose session is live, so a signed-out or handed-over browser gets none.
 */
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import type { PushSubscriptionKeys } from './web-push';

/** Devices one member may register in one workspace. */
export const MAX_PUSH_DEVICES = 10;

function own(context: TenantContext): TenantContext & { userId: string } {
  if (!context.userId) throw new Error('Push subscriptions need a member');
  return context as TenantContext & { userId: string };
}

export async function countPushDevices(context: TenantContext): Promise<number> {
  const member = own(context);
  const rows = await withTenant(member, (tx) => tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM push_subscriptions
    WHERE account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid`);
  return rows[0]?.n ?? 0;
}

/**
 * Store (or refresh the keys of) this browser's subscription; the oldest device goes past the limit.
 * Without a session the device gets generic alerts only.
 */
export async function savePushSubscription(context: TenantContext, subscription: PushSubscriptionKeys, sessionId: string | null = null): Promise<void> {
  const member = own(context);
  await withTenant(member, async (tx) => {
    await tx.$executeRaw`
      INSERT INTO push_subscriptions(account_id,user_id,endpoint,p256dh,auth)
      VALUES(${member.accountId}::uuid,${member.userId}::uuid,${subscription.endpoint},${subscription.p256dh},${subscription.auth})
      ON CONFLICT (account_id,user_id,endpoint) DO UPDATE SET p256dh=EXCLUDED.p256dh, auth=EXCLUDED.auth`;
    await tx.$executeRaw`SELECT crm_claim_push_device(${subscription.endpoint}, ${sessionId}::uuid)`;
    await tx.$executeRaw`
      DELETE FROM push_subscriptions WHERE account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid
        AND id NOT IN (SELECT id FROM push_subscriptions
          WHERE account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid
          ORDER BY created_at DESC LIMIT ${MAX_PUSH_DEVICES})`;
  });
}

/**
 * This browser is now used by the member's session: ties their stored devices for it to that session and
 * takes it from anyone who used the browser before. Stores nothing for a member who never turned push on.
 */
export async function claimPushDevice(context: TenantContext, endpoint: string, sessionId: string): Promise<void> {
  await withTenant(own(context), (tx) => tx.$executeRaw`SELECT crm_claim_push_device(${endpoint}, ${sessionId}::uuid)`);
}

export async function deletePushSubscription(context: TenantContext, endpoint: string): Promise<boolean> {
  const member = own(context);
  const removed = await withTenant(member, (tx) => tx.$executeRaw`
    DELETE FROM push_subscriptions
    WHERE account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid AND endpoint=${endpoint}`);
  return removed > 0;
}
