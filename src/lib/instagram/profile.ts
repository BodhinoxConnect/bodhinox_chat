// Instagram profile fetch (Phase 11): GET /{igsid}?fields=name,username with the
// account's token updates the identity's display fields, and sets the contact
// name to the profile's display name while the contact still has no name (a
// name staff typed is never overwritten). The IGSID and username are
// identifiers that masking hides (maskIdentityRow), so neither is ever written
// into contacts.name, which every list, search and event returns unmasked. A 4xx (for example no profile consent) is a pre-send rejection:
// the placeholder stays, the refusal codes are logged and a later message asks again (at most daily). A disconnected, token-invalid
// or permission-missing account makes no call. Nothing is logged but ids-free counts.
// The Graph call never runs inside an open transaction. Stage 2 adds
// refreshProfileFacts (the follow gate's live read of the follow facts). Stage 3
// adds the stale-profile re-check: segments read the stored facts, so
// queueStaleProfileRechecks queues one { identityId, facts: true } job per identity
// whose facts are older than PROFILE_STALE_MS (or never read), and the job re-reads them.
// While INSTAGRAM_PROFILE_PHOTOS_ENABLED is on every read also asks for profile_pic, saved last
// (profile-photo.ts, which also queues the { identityId, photo: true } refresh jobs and explains when one counts as answered).
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { decrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { instagramConfig, instagramProfilePhotosEnabled } from './config';
import { getProfile, isMetaThrottle, isMetaTokenInvalid, onConnection, type InstagramProfile } from './graph';
import { pausePhotoReads, photoReadAnswered, photoReadsPaused, storeProfilePhoto } from './profile-photo';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Target { igsid: string; contactId: string; igAccountId: string; tokenEnc: string; kind: string | null; named: boolean }

/** profile_pic is asked for only while the photo switch is on. */
const photoOption = () => (instagramProfilePhotosEnabled() ? { photo: true } : {});

/** Meta's codes that are about the account, not the customer: application limit (341), temporarily blocked (368), the Page, Instagram
 * and Messenger rate limits (80001, 80002, 80006) and an expired session (102). */
const ACCOUNT_CODES = [102, 341, 368, 80001, 80002, 80006];
/** The account cannot read now, whoever the customer is: throttled, blocked or its token refused. Permission codes (3, 10, 200-299) are
 * left out: some are about one person, who must not stop everyone's photos. */
const accountRefused = (error: unknown): boolean =>
  isMetaThrottle(error) || isMetaTokenInvalid(error) || (error instanceof MetaApiError && ACCOUNT_CODES.includes(error.code ?? -1));
/** The refusals that are an answer about the customer: unknown user (100, subcode 33), no profile consent (230, needs live capture).
 * Any other one costs the photo job its day only. */
const customerRefused = (error: MetaApiError): boolean => (error.code === 100 && error.subcode === 33) || error.code === 230;

/** The instagram.profile_fetch job: { identityId }, with facts: true (the facts re-check) or photo: true (the photo refresh). */
export async function handleProfileFetchJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  if (!instagramConfig()) return;
  const identityId = payload.identityId;
  if (typeof identityId !== 'string' || !UUID.test(identityId)) throw new Error('Invalid job identifier');
  if (payload.facts === true) return void (await refreshIdentityFacts(accountId, identityId));
  const photoJob = payload.photo === true;
  if (photoJob && !instagramProfilePhotosEnabled()) return;
  const run = <T,>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
  const target = await run(async (tx): Promise<Target | null> => {
    const [row] = await tx.$queryRaw<{ external_id: string; contact_id: string; ig_account_id: string; access_token_enc: string | null; status: string;
      username: string | null; display_name: string | null; connection_kind: string | null }[]>`
      SELECT i.external_id, i.contact_id::text AS contact_id, a.id::text AS ig_account_id, a.access_token_enc, a.status, i.username, i.display_name, a.connection_kind
      FROM contact_channel_identities i
      JOIN instagram_accounts a ON a.account_id=i.account_id AND a.id=i.instagram_account_id
      WHERE i.account_id=${accountId}::uuid AND i.id=${identityId}::uuid`;
    if (!row || row.status !== 'active' || !row.access_token_enc) return null;
    const named = !!(row.username || row.display_name);
    if (named && !photoJob) return null;
    return { igsid: row.external_id, contactId: row.contact_id, igAccountId: row.ig_account_id, tokenEnc: row.access_token_enc, kind: row.connection_kind, named };
  });
  if (!target || (photoJob && photoReadsPaused(target.igAccountId))) return;
  let profile: InstagramProfile;
  try {
    const token = decrypt(target.tokenEnc);
    profile = await onConnection(target.kind, () => getProfile(target.igsid, token, photoOption()));
  } catch (error) {
    if (photoJob && accountRefused(error)) pausePhotoReads(target.igAccountId);
    // No consent, unknown user, throttled: keep the placeholder; the next message asks again (at most daily).
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) {
      // Meta's codes only (no ids or names), so a refused profile read can be explained later.
      console.warn('[instagram] profile read refused', { status: error.httpStatus, code: error.code, subcode: error.subcode, kind: target.kind });
      if (photoJob && !accountRefused(error) && customerRefused(error)) await photoReadAnswered(accountId);
      return;
    }
    throw error;
  }
  if (photoJob && profile.photoRefused) {
    // The field is refused to the app or the account, not for one customer: asking for the next ones is no use now.
    pausePhotoReads(target.igAccountId);
    console.warn('[instagram] profile photo field refused', { kind: target.kind });
  }
  const username = profile.username && /^[A-Za-z0-9._]{1,64}$/.test(profile.username) ? profile.username : null;
  const displayName = profile.name ? profile.name.slice(0, 500) : null;
  // A photo refresh leaves a name that was already read as it is.
  if (!target.named && (username || displayName)) await run(async (tx) => {
    await tx.$executeRaw`UPDATE contact_channel_identities SET username=${username}, display_name=${displayName}
      WHERE account_id=${accountId}::uuid AND id=${identityId}::uuid`;
    if (displayName) await tx.$executeRaw`UPDATE contacts SET name=${displayName}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${target.contactId}::uuid AND (name IS NULL OR btrim(name)='')`;
  });
  const saved = await storeProfilePhoto(accountId, target.contactId, identityId, profile.photoUrl);
  if (photoJob && saved && !profile.photoRefused) await photoReadAnswered(accountId);
}

/** A conversation's Instagram profile facts (null: unknown). */
export interface ProfileFacts {
  followsBusiness: boolean | null;
  businessFollows: boolean | null;
  isVerified: boolean | null;
  followerCount: number | null;
}

/**
 * The follow gate (Stage 2, plan item 8): reads the customer's follow,
 * verified and follower facts from Meta now (needs live capture: the field
 * names follow Meta's documented user profile, not yet seen on an Instagram
 * Login app) and stores them on the identity with profile_checked_at. When
 * Meta does not answer with them (no consent, throttled, account not usable)
 * the stored facts are returned instead, so a run never fails on them.
 * Null when the conversation is not an Instagram one of this workspace or
 * Instagram is off. The Graph call never runs inside a transaction; nothing
 * is logged.
 */
export async function refreshProfileFacts(accountId: string, conversationId: string): Promise<ProfileFacts | null> {
  if (!instagramConfig() || !UUID.test(accountId) || !UUID.test(conversationId)) return null;
  const run = <T,>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
  const row = await run(async (tx) => {
    const [found] = await tx.$queryRaw<FactsRow[]>`
      SELECT i.id::text AS identity_id, i.contact_id::text AS contact_id, i.external_id, a.access_token_enc, a.status, a.connection_kind, i.follows_business,
        i.business_follows, i.is_verified, i.ig_follower_count
      FROM conversations c
      JOIN contact_channel_identities i ON i.account_id=c.account_id AND i.contact_id=c.contact_id
        AND i.instagram_account_id=c.instagram_account_id
      JOIN instagram_accounts a ON a.account_id=c.account_id AND a.id=c.instagram_account_id
      WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='instagram'
      ORDER BY i.created_at, i.id LIMIT 1`;
    return found ?? null;
  });
  if (!row) return null;
  return readAndStoreFacts(accountId, run, row);
}

/** "Ask to follow" with "Remember for 30 days" (v3.3-b): how long a person seen following is not asked again. */
export const FOLLOW_MEMORY_DAYS = 30;

/** Whether a live read said within FOLLOW_MEMORY_DAYS that the conversation's customer follows the account. Never asks Meta. */
export async function seenFollowingRecently(accountId: string, conversationId: string): Promise<boolean> {
  if (!instagramConfig() || !UUID.test(accountId) || !UUID.test(conversationId)) return false;
  // The same identity as refreshProfileFacts reads.
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ recent: boolean | null }[]>`
    SELECT i.last_seen_following_at > now() - make_interval(days => ${FOLLOW_MEMORY_DAYS}::int) AS recent
    FROM conversations c
    JOIN contact_channel_identities i ON i.account_id=c.account_id AND i.contact_id=c.contact_id
      AND i.instagram_account_id=c.instagram_account_id
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='instagram'
    ORDER BY i.created_at, i.id LIMIT 1`, getWorkerPrisma());
  return row?.recent === true;
}

/** The stale-profile re-check for one identity (the instagram.profile_fetch job with facts: true). */
export async function refreshIdentityFacts(accountId: string, identityId: string): Promise<ProfileFacts | null> {
  if (!instagramConfig() || !UUID.test(accountId) || !UUID.test(identityId)) return null;
  const run = <T,>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
  const row = await run(async (tx) => {
    const [found] = await tx.$queryRaw<FactsRow[]>`
      SELECT i.id::text AS identity_id, i.contact_id::text AS contact_id, i.external_id, a.access_token_enc, a.status, a.connection_kind, i.follows_business,
        i.business_follows, i.is_verified, i.ig_follower_count
      FROM contact_channel_identities i
      JOIN instagram_accounts a ON a.account_id=i.account_id AND a.id=i.instagram_account_id
      WHERE i.account_id=${accountId}::uuid AND i.id=${identityId}::uuid AND i.channel='instagram' LIMIT 1`;
    return found ?? null;
  });
  return row ? readAndStoreFacts(accountId, run, row, true) : null;
}

interface FactsRow { identity_id: string; contact_id: string; external_id: string; access_token_enc: string | null; status: string; connection_kind: string | null;
  follows_business: boolean | null; business_follows: boolean | null; is_verified: boolean | null; ig_follower_count: number | null }

async function readAndStoreFacts(accountId: string, run: <T>(work: (tx: TenantTransaction) => Promise<T>) => Promise<T>,
  row: FactsRow, stampOnRefusal = false): Promise<ProfileFacts> {
  // The re-check stamps profile_checked_at when Meta did not answer, keeping the stored facts: an identity Meta keeps
  // refusing is retried after PROFILE_STALE_MS, not queued again every day ahead of the others (oldest-first, capped).
  const unanswered = async () => {
    if (stampOnRefusal) await run((tx) => tx.$executeRaw`UPDATE contact_channel_identities SET profile_checked_at=now()
      WHERE account_id=${accountId}::uuid AND id=${row.identity_id}::uuid`);
    return stored;
  };
  const stored: ProfileFacts = { followsBusiness: row.follows_business, businessFollows: row.business_follows,
    isVerified: row.is_verified, followerCount: row.ig_follower_count };
  if (row.status !== 'active' || !row.access_token_enc) return stored;
  let token: string;
  try { token = decrypt(row.access_token_enc); } catch { return unanswered(); }
  let profile: InstagramProfile;
  try {
    profile = await onConnection(row.connection_kind, () => getProfile(row.external_id, token, { facts: true, ...photoOption() }));
  } catch {
    // Refused by Meta, or a network failure or timeout: a read changes nothing on
    // Meta's side, so the run goes on with the stored facts rather than failing.
    return unanswered();
  }
  const f = profile.facts;
  if (!f) return unanswered();
  // v3.3-b: only this live answer moves last_seen_following_at, and only when it says "follows".
  await run((tx) => tx.$executeRaw`UPDATE contact_channel_identities SET follows_business=${f.followsBusiness},
    business_follows=${f.businessFollows}, is_verified=${f.isVerified}, ig_follower_count=${f.followerCount}, profile_checked_at=now(),
    last_seen_following_at=CASE WHEN ${f.followsBusiness === true}::boolean THEN now() ELSE last_seen_following_at END
    WHERE account_id=${accountId}::uuid AND id=${row.identity_id}::uuid`);
  await storeProfilePhoto(accountId, row.contact_id, row.identity_id, profile.photoUrl);
  return { followsBusiness: f.followsBusiness, businessFollows: f.businessFollows, isVerified: f.isVerified, followerCount: f.followerCount };
}

/** Facts older than this (or never read) are re-read by the re-check. */
export const PROFILE_STALE_MS = 7 * 24 * 60 * 60 * 1000;
/** At most this many identities are queued per call, so a large workspace re-checks over several days. */
export const PROFILE_RECHECK_BATCH = 200;

/**
 * Queues the stale-profile re-check for the workspace: one profile_fetch job
 * ({ identityId, facts: true }) per Instagram identity of an active account whose
 * facts were never read or were read over PROFILE_STALE_MS ago, at most
 * PROFILE_RECHECK_BATCH, oldest first, deduplicated per identity and day so
 * repeated calls queue nothing new. `tx` is a tenant transaction of `accountId`;
 * returns how many jobs were queued. Nothing is logged.
 */
export async function queueStaleProfileRechecks(tx: TenantTransaction, accountId: string, now: Date = new Date()): Promise<number> {
  if (!instagramConfig() || !UUID.test(accountId)) return 0;
  const day = now.toISOString().slice(0, 10);
  const cutoff = new Date(now.getTime() - PROFILE_STALE_MS);
  return tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
    SELECT 'instagram.profile_fetch', ${accountId}::uuid,
      jsonb_build_object('accountId', ${accountId}::text, 'identityId', s.id::text, 'facts', true),
      'igfacts:' || s.id::text || ':' || ${day}::text
    FROM (
      SELECT i.id FROM contact_channel_identities i
      JOIN instagram_accounts a ON a.account_id=i.account_id AND a.id=i.instagram_account_id AND a.status='active'
      WHERE i.account_id=${accountId}::uuid AND i.channel='instagram'
        AND (i.profile_checked_at IS NULL OR i.profile_checked_at < ${cutoff})
      ORDER BY i.profile_checked_at NULLS FIRST, i.id LIMIT ${PROFILE_RECHECK_BATCH}
    ) s
    ON CONFLICT(dedupe_key) DO NOTHING`;
}
