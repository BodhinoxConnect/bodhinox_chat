// Instagram profile photos in the inbox (behind INSTAGRAM_PROFILE_PHOTOS_ENABLED, with INSTAGRAM_ENABLED).
//
//   store     storeProfilePhoto saves the photo link a profile read returned as the contact's avatar_url.
//   refresh   Meta's links expire within days. scheduleInstagramPhotoRefresh runs on every worker tick (handlers.ts)
//             and acts at most once an hour per process: per workspace with a live account it queues
//             instagram.profile_fetch { identityId, photo: true } for customers who wrote or were written to in the
//             last PHOTO_ACTIVE_DAYS days and whose photo is missing or (nearly) expired, newest chats first, at most
//             PHOTO_REFRESH_BATCH per pass (a restart or a second worker makes its own pass, for the customers after those).
//
// The job's dedupe key is the only memory of an attempt. Every job is queued under the day's key, so a customer is tried
// at most once a day. When Meta answered (a photo, none, no consent), photoReadAnswered moves the job to the week's key it
// carries (answeredKey), which rests the customer for the week; a link about to expire (or expired under
// PHOTO_DAILY_RETRY_DAYS ago) carries none and stays daily. Whatever ends a job without an answer (throttle, bad token,
// a missing permission, network, the switch off, a photo that could not be saved, a crash) therefore costs that day only. Finished jobs are kept 30 days (data-retention.ts).
//
//   pause     after a throttle or a refused token, that Instagram account's photo reads stop for PHOTO_PAUSE_MS: the
//             sweep leaves the account out and jobs already queued end without a call. Kept per process: another worker,
//             or a restarted one, finds out with a call of its own.
//
// Saving a photo moves contacts.updated_at (the set_updated_at trigger), so a link that is still good is left alone:
// Meta signs a new link on every read. A changed photo therefore shows up when the stored link runs out.
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { currentJobId } from '@/lib/jobs/lease';
import { instagramConfig, instagramProfilePhotosEnabled } from './config';
import { INSTAGRAM_PROFILE_FETCH_JOB } from './jobs';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const SCHEDULE_INTERVAL_MS = HOUR_MS;
/** A link is replaced from this long before it expires. */
const REFRESH_BEFORE_MS = DAY_MS;
const PHOTO_DAILY_RETRY_DAYS = 2;
export const PHOTO_ACTIVE_DAYS = 30;
/** At most this many photo reads are queued per workspace and pass. */
export const PHOTO_REFRESH_BATCH = 100;
export const PHOTO_PAUSE_MS = 3 * HOUR_MS;

/** Instagram account id to the end of its pause (see the header). */
const pausedUntil = new Map<string, number>();
export function pausePhotoReads(instagramAccountId: string, now: number = Date.now()): void {
  pausedUntil.set(instagramAccountId, now + PHOTO_PAUSE_MS);
}
export const photoReadsPaused = (instagramAccountId: string, now: number = Date.now()): boolean =>
  (pausedUntil.get(instagramAccountId) ?? 0) > now;

const asWorker = <T,>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** An avatar_url that came from Instagram (and may be replaced by a fresher one). */
export const INSTAGRAM_PHOTO_PATTERN = '^https://([a-z0-9-]+\\.)*(cdninstagram\\.com|fbcdn\\.net)/';

/** When a Meta CDN link expires: its `oe` parameter, hex unix seconds. Null when there is none. */
const expiresAt = (url: Prisma.Sql) =>
  Prisma.sql`to_timestamp(('x' || substring(${url} from '[?&]oe=([0-9A-Fa-f]{8})(&|$)'))::bit(32)::bigint)`;

/** No photo, or an Instagram one that expires soon, has expired or does not say. Never a photo set any other way. */
const photoDue = (url: Prisma.Sql, now: Date) => Prisma.sql`(${url} IS NULL OR (${url} ~ ${INSTAGRAM_PHOTO_PATTERN}
  AND COALESCE(${expiresAt(url)} < ${new Date(now.getTime() + REFRESH_BEFORE_MS)}::timestamptz, true)))`;

/**
 * Saves an Instagram profile photo on the contact when one is due (photoDue). The URL is already checked to be an
 * https Instagram CDN link (instagramPhotoUrl). Nothing is saved when staff moved the identity to another contact during
 * the read (identity-link.ts). Never throws: a photo must not fail the job or the flow step that read the profile. The
 * error's name only is logged. False only when saving failed.
 */
export async function storeProfilePhoto(accountId: string, contactId: string, identityId: string, photoUrl: string | undefined,
  now: Date = new Date()): Promise<boolean> {
  if (!photoUrl || !instagramProfilePhotosEnabled()) return true;
  try {
    await asWorker(accountId, async (tx) => {
      // Waits for a move in progress (it locks the contact), so the next statement sees where the identity is now.
      await tx.$queryRaw`SELECT 1 FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR NO KEY UPDATE`;
      await tx.$executeRaw(Prisma.sql`UPDATE contacts SET avatar_url=${photoUrl}
        WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid
          AND EXISTS (SELECT 1 FROM contact_channel_identities i WHERE i.account_id=${accountId}::uuid
            AND i.id=${identityId}::uuid AND i.contact_id=${contactId}::uuid)
          AND ${photoDue(Prisma.sql`avatar_url`, now)} AND avatar_url IS DISTINCT FROM ${photoUrl}`);
    });
    return true;
  } catch (error) {
    console.warn('[instagram] profile photo not saved', { error: error instanceof Error ? error.name : 'unknown' });
    return false;
  }
}

/** Meta answered the photo job this runs in: its customer rests for the week (see the header). */
export async function photoReadAnswered(accountId: string): Promise<void> {
  const jobId = currentJobId();
  if (!jobId) return;
  await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE jobs j SET dedupe_key=j.payload->>'answeredKey'
    WHERE j.id=${jobId}::uuid AND j.tenant_id=${accountId}::uuid AND j.payload->>'answeredKey' IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM jobs o WHERE o.dedupe_key=j.payload->>'answeredKey')`);
}

/** Queues the workspace's due photo reads (see the header); `tx` is a worker transaction of `accountId`. */
export async function queuePhotoRefresh(tx: TenantTransaction, accountId: string, now: Date = new Date()): Promise<number> {
  const day = Math.floor(now.getTime() / DAY_MS);
  const url = Prisma.sql`c.avatar_url`;
  const paused = [...pausedUntil.keys()].filter((id) => photoReadsPaused(id, now.getTime()));
  // Attempts already made are left out before the limit, so they never crowd out the customers after them.
  return tx.$executeRaw(Prisma.sql`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    SELECT ${INSTAGRAM_PROFILE_FETCH_JOB}, ${accountId}::uuid,
      jsonb_build_object('accountId', ${accountId}::text, 'identityId', s.id::text, 'photo', true, 'answeredKey', s.week), s.day, 2
    FROM (
      SELECT i.id, k.day, k.week FROM conversations v
      JOIN contact_channel_identities i ON i.account_id=v.account_id AND i.contact_id=v.contact_id
        AND i.instagram_account_id=v.instagram_account_id
      JOIN instagram_accounts a ON a.account_id=i.account_id AND a.id=i.instagram_account_id AND a.status='active'
        AND a.id <> ALL(${paused}::uuid[])
      JOIN contacts c ON c.account_id=v.account_id AND c.id=v.contact_id
      CROSS JOIN LATERAL (SELECT 'igphoto:' || i.id::text || ${`:d${day}`}::text AS day, CASE
        WHEN ${expiresAt(url)} > ${new Date(now.getTime() - PHOTO_DAILY_RETRY_DAYS * DAY_MS)}::timestamptz THEN NULL
        ELSE 'igphoto:' || i.id::text || ${`:w${Math.floor(day / 7)}`}::text END AS week) k
      WHERE v.account_id=${accountId}::uuid AND v.channel='instagram'
        AND v.last_message_at > ${new Date(now.getTime() - PHOTO_ACTIVE_DAYS * DAY_MS)}::timestamptz
        AND ${photoDue(url, now)}
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key IN (k.day, k.week))
      ORDER BY v.last_message_at DESC NULLS LAST, i.id LIMIT ${PHOTO_REFRESH_BATCH}
    ) s
    ON CONFLICT(dedupe_key) DO NOTHING`);
}

let lastSchedule = Number.NEGATIVE_INFINITY;

/** Queues due photo reads for every workspace with a live account; returns how many (0 while the switch is off). */
export async function scheduleInstagramPhotoRefresh(now: number = Date.now(), force = false): Promise<number> {
  if (!instagramConfig() || !instagramProfilePhotosEnabled()) return 0;
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
    SELECT account_id::text AS account_id FROM crm_instagram_accounts_for_sweep()`;
  let queued = 0;
  for (const { account_id } of accounts) {
    // One workspace's failure never stops the others; the next hour tries it again.
    try { queued += await asWorker(account_id, (tx) => queuePhotoRefresh(tx, account_id, new Date(now))); }
    catch { console.error('[instagram] photo refresh scheduling failed for a workspace'); }
  }
  return queued;
}
