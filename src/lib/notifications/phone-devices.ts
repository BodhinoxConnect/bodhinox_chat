/**
 * The phones of a member that may get push alerts (push_devices), behind PHONE_PUSH_ENABLED. Nothing is sent from here.
 *
 * One push token is one row across all workspaces, and the newest registration owns it. The row belongs to the sign-in
 * session that registered it and goes with that session (a trigger and a foreign key in the migrations). The token is a
 * secret: stored encrypted, found by its hash, never in an answer or a log.
 */
import { z } from 'zod';
import type { AuthContext } from '@/lib/auth/session';
import { hashToken } from '@/lib/auth/csrf';
import { UnauthorizedError } from '@/lib/auth/errors';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';

/** Phones one member may register in one workspace. */
export const MAX_PHONES = 10;

/** Exactly 'true' on web. Off: the list is empty and unavailable, and nothing can be registered or changed. */
export function phonePushEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PHONE_PUSH_ENABLED === 'true';
}

export class PhoneLimitError extends Error {}

/** The signed-in member, from the live session. */
export type PhoneMember = Pick<AuthContext, 'accountId' | 'userId' | 'role' | 'sessionId'>;

export interface Phone {
  id: string;
  platform: 'android' | 'ios';
  name: string | null;
  enabled: boolean;
  /** Registered by the session that asks. */
  this_device: boolean;
  last_seen_at: string;
}

/** Text the phone gives about itself: one line, cut to fit, null when nothing is left. */
const label = (max: number) => z.string().nullish()
  .transform((text) => [...(text ?? '').replace(/\p{C}/gu, ' ').trim()].slice(0, max).join('').trim() || null);

const phoneInput = z.object({
  platform: z.enum(['android', 'ios']),
  token: z.string().regex(/^[\x21-\x7e]{10,4096}$/),
  deviceName: label(80),
  appVersion: label(40),
});
export type PhoneInput = z.infer<typeof phoneInput>;

/** Null when the body is not a phone. The reason is not given: it could repeat the token. */
export function parsePhone(body: unknown): PhoneInput | null {
  return phoneInput.safeParse(body).data ?? null;
}

type Row = { id: string; session_id: string; platform: 'android' | 'ios'; name: string | null; enabled: boolean; last_seen_at: Date };

const shape = (row: Row, sessionId: string): Phone => ({
  id: row.id, platform: row.platform, name: row.name, enabled: row.enabled,
  this_device: row.session_id === sessionId, last_seen_at: row.last_seen_at.toISOString(),
});

const tenant = ({ accountId, userId, role }: PhoneMember) => ({ accountId, userId, role });

/** Locks the session (it must still be live) and drops what this registration replaces: see the migration. */
async function claimSession(tx: TenantTransaction, member: PhoneMember, tokenHash: string): Promise<void> {
  // Shorter than PostgreSQL's deadlock check, so a sign-out or a removal at the same moment goes on and this gives up.
  await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
  const [claim] = await tx.$queryRaw<{ live: boolean }[]>`SELECT crm_claim_phone_session(${member.sessionId}::uuid, ${tokenHash}) AS live`;
  if (!claim?.live) throw new UnauthorizedError();
}

export async function listPhones(member: PhoneMember): Promise<Phone[]> {
  const rows = await withTenant(tenant(member), (tx) => tx.$queryRaw<Row[]>`
    SELECT id, session_id, platform, name, enabled, last_seen_at FROM push_devices
    WHERE account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid ORDER BY last_seen_at DESC, id`);
  return rows.map((row) => shape(row, member.sessionId));
}

/** Stores this phone, or takes it over from whoever had it before. Throws PhoneLimitError for an 11th phone. */
export async function registerPhone(member: PhoneMember, phone: PhoneInput): Promise<Phone> {
  const tokenHash = hashToken(phone.token);
  const [known] = await withTenant(tenant(member), async (tx) => {
    await claimSession(tx, member, tokenHash);
    return tx.$queryRaw<Row[]>`
      UPDATE push_devices SET session_id=${member.sessionId}::uuid, platform=${phone.platform}, name=${phone.deviceName},
        app_version=${phone.appVersion}, enabled=true, last_seen_at=now(), last_error_code=NULL, failed_at=NULL
      WHERE token_hash=${tokenHash} AND account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid
      RETURNING id, session_id, platform, name, enabled, last_seen_at`;
  });
  if (known) return shape(known, member.sessionId);

  // New here. The token may be another member's, or this member's in another workspace, and their row rules hide that row
  // from this member: the one step that needs the worker role. It reaches such a row only by the hash named here.
  const tokenEnc = encrypt(phone.token);
  const row = await withTenant(tenant(member), async (tx) => {
    // One at a time per member (the limit) and per token (its one row), always in this order.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`phones:${member.accountId}:${member.userId}`}, 0))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`phone-token:${tokenHash}`}, 0))`;
    await claimSession(tx, member, tokenHash);
    await tx.$executeRaw`SELECT set_config('app.push_token_hash', ${tokenHash}, true)`;
    const moved = await tx.$executeRaw`DELETE FROM push_devices WHERE token_hash=${tokenHash}`;
    // A phone the server already knows never counts as new: refusing it would leave its alerts with the member before.
    if (!moved) {
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM push_devices
        WHERE account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid`;
      if (n >= MAX_PHONES) throw new PhoneLimitError();
    }
    const [added] = await tx.$queryRaw<Row[]>`
      INSERT INTO push_devices(account_id,user_id,session_id,platform,token_enc,token_hash,name,app_version)
      VALUES(${member.accountId}::uuid,${member.userId}::uuid,${member.sessionId}::uuid,${phone.platform},${tokenEnc},${tokenHash},
        ${phone.deviceName},${phone.appVersion})
      RETURNING id, session_id, platform, name, enabled, last_seen_at`;
    return added;
  }, getWorkerPrisma());
  return shape(row, member.sessionId);
}

/** Null when the member has no such phone in this workspace. */
export async function setPhoneEnabled(member: PhoneMember, id: string, enabled: boolean): Promise<Phone | null> {
  const [row] = await withTenant(tenant(member), (tx) => tx.$queryRaw<Row[]>`
    UPDATE push_devices SET enabled=${enabled}
    WHERE id=${id}::uuid AND account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid
    RETURNING id, session_id, platform, name, enabled, last_seen_at`);
  return row ? shape(row, member.sessionId) : null;
}

export async function removePhone(member: PhoneMember, id: string): Promise<boolean> {
  return await withTenant(tenant(member), (tx) => tx.$executeRaw`
    DELETE FROM push_devices WHERE id=${id}::uuid AND account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid`) > 0;
}
