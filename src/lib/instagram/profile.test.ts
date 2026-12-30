import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ queryRaw: vi.fn(), executeRaw: vi.fn(), getProfile: vi.fn(), photos: true }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: h.queryRaw }) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: (_ctx: unknown, work: (tx: unknown) => unknown) => work({ $queryRaw: h.queryRaw, $executeRaw: h.executeRaw }),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'token' }));
vi.mock('./config', () => ({ instagramConfig: () => ({}), instagramProfilePhotosEnabled: () => h.photos }));
vi.mock('./graph', () => ({ getProfile: h.getProfile, onConnection: (_kind: unknown, run: () => unknown) => run(), }));

import type { Prisma } from '@prisma/client';
import { INSTAGRAM_PHOTO_PATTERN, PHOTO_ACTIVE_DAYS, PHOTO_REFRESH_BATCH, scheduleInstagramPhotoRefresh } from './profile-photo';
import { handleProfileFetchJob, PROFILE_RECHECK_BATCH, PROFILE_STALE_MS, queueStaleProfileRechecks, refreshProfileFacts } from './profile';

const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const IDENTITY = '33333333-3333-4333-8333-333333333333';
// A tagged-template call, or a composed Prisma.Sql.
const sqlOf = (call: unknown[]) => (Array.isArray(call[0]) ? call[0].join('?') : (call[0] as Prisma.Sql).sql);
const CONTACT = '55555555-5555-4555-8555-555555555555';
const PHOTO = 'https://scontent-bom1-1.cdninstagram.com/v/t51/p.jpg?oe=6800';
const photoUpdates = () => h.executeRaw.mock.calls.filter((c) => sqlOf(c).includes('SET avatar_url='));

beforeEach(() => {
  vi.clearAllMocks();
  h.photos = true;
  h.queryRaw.mockResolvedValue([{ external_id: '9001', contact_id: 'c1', access_token_enc: 'enc', status: 'active', username: null, display_name: null }]);
  h.executeRaw.mockResolvedValue(1);
});

describe('handleProfileFetchJob', () => {
  it('sets only the display name on an unnamed contact, never the username or IGSID', async () => {
    h.getProfile.mockResolvedValue({ name: 'Jane Doe', username: 'janedoe' });
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY });
    const contactUpdate = h.executeRaw.mock.calls.find((c) => sqlOf(c).includes('UPDATE contacts'))!;
    expect(contactUpdate.slice(1)).toContain('Jane Doe');
    expect(sqlOf(contactUpdate)).toContain('name IS NULL');
    const identityUpdate = h.executeRaw.mock.calls.find((c) => sqlOf(c).includes('UPDATE contact_channel_identities'))!;
    expect(identityUpdate.slice(1)).toEqual(expect.arrayContaining(['janedoe', 'Jane Doe']));
  });

  it('keeps the username on the identity only when the profile has no display name', async () => {
    h.getProfile.mockResolvedValue({ name: null, username: 'janedoe' });
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY });
    expect(h.executeRaw.mock.calls.some((c) => sqlOf(c).includes('UPDATE contacts'))).toBe(false);
    const written = JSON.stringify(h.executeRaw.mock.calls.flatMap((c) => c.slice(1)));
    expect(written).not.toContain('@janedoe');
    expect(written).not.toContain('9001');
  });
});

describe('the Instagram profile photo', () => {
  const nameless = { external_id: '9001', contact_id: CONTACT, access_token_enc: 'enc', status: 'active', username: null, display_name: null };
  const factsRow = { identity_id: IDENTITY, contact_id: CONTACT, external_id: '9001', access_token_enc: 'enc', status: 'active',
    follows_business: null, business_follows: null, is_verified: null, ig_follower_count: null };
  const facts = { followsBusiness: true, businessFollows: false, isVerified: false, followerCount: 3 };
  const written = () => h.executeRaw.mock.calls.map((c) => (sqlOf(c).includes('SET avatar_url=') ? 'photo'
    : sqlOf(c).includes('UPDATE contacts') ? 'name' : 'identity'));

  it('switch off: never asks for the photo, saves none even if one came back, and a queued photo job makes no call', async () => {
    h.photos = false;
    h.queryRaw.mockResolvedValue([nameless]);
    h.getProfile.mockResolvedValue({ name: 'Jane Doe', username: 'janedoe', photoUrl: PHOTO, facts });
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY });
    expect(h.getProfile).toHaveBeenLastCalledWith('9001', 'token', {});
    h.queryRaw.mockResolvedValue([factsRow]);
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY, facts: true });
    expect(h.getProfile).toHaveBeenLastCalledWith('9001', 'token', { facts: true });
    expect(photoUpdates()).toHaveLength(0);
    vi.clearAllMocks();
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY, photo: true });
    expect(h.queryRaw).not.toHaveBeenCalled();
    expect(h.getProfile).not.toHaveBeenCalled();
  });

  it('switch on: asks for the photo and saves it after the name, scoped to the account and contact', async () => {
    h.queryRaw.mockResolvedValue([nameless]);
    h.getProfile.mockResolvedValue({ name: 'Jane Doe', username: 'janedoe', photoUrl: PHOTO });
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY });
    expect(h.getProfile).toHaveBeenCalledWith('9001', 'token', { photo: true });
    expect(written()).toEqual(['identity', 'name', 'photo']);
    const update = photoUpdates()[0][0] as unknown as Prisma.Sql;
    expect(update.sql).toContain('account_id=');
    expect(update.values).toEqual(expect.arrayContaining([PHOTO, ACCOUNT, CONTACT, INSTAGRAM_PHOTO_PATTERN]));
  });

  it('stores a photo even when the profile has no name, and nothing when there is no photo', async () => {
    h.queryRaw.mockResolvedValue([nameless]);
    h.getProfile.mockResolvedValueOnce({ name: null, username: null, photoUrl: PHOTO });
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY });
    expect(written()).toEqual(['photo']);
    vi.clearAllMocks();
    h.getProfile.mockResolvedValueOnce({ name: 'Jane', username: 'jane' });
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY });
    expect(photoUpdates()).toHaveLength(0);
  });

  it('a photo job reads a customer whose name is already known and writes the photo only; a plain job still skips them', async () => {
    h.queryRaw.mockResolvedValue([{ ...nameless, username: 'janedoe', display_name: 'Jane Doe' }]);
    h.getProfile.mockResolvedValue({ name: 'New Name', username: 'newname', photoUrl: PHOTO });
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY });
    expect(h.getProfile).not.toHaveBeenCalled();
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY, photo: true });
    expect(written()).toEqual(['photo']);
  });

  it('a facts read saves the facts first, then the photo', async () => {
    h.queryRaw.mockResolvedValue([factsRow]);
    h.getProfile.mockResolvedValue({ name: 'X', username: 'x', photoUrl: PHOTO, facts });
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY, facts: true });
    expect(h.getProfile).toHaveBeenCalledWith('9001', 'token', { facts: true, photo: true });
    expect(written()).toEqual(['identity', 'photo']);
  });

  it('a photo that cannot be saved fails neither the job nor the follow gate, and logs no URL, id or name', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.executeRaw.mockImplementation(async (...call: unknown[]) => {
      if (sqlOf(call).includes('SET avatar_url=')) throw new Error(`refused ${PHOTO} for ${CONTACT}`);
      return 1;
    });
    h.queryRaw.mockResolvedValue([nameless]);
    h.getProfile.mockResolvedValue({ name: 'Jane Doe', username: 'janedoe', photoUrl: PHOTO, facts });
    await expect(handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY })).resolves.toBeUndefined();
    h.queryRaw.mockResolvedValue([factsRow]);
    await expect(refreshProfileFacts(ACCOUNT, CONTACT)).resolves.toEqual(facts);
    expect(written()).toEqual(['identity', 'name', 'photo', 'identity', 'photo']);
    expect(warn.mock.calls).toEqual(Array(2).fill(['[instagram] profile photo not saved', { error: 'Error' }]));
    warn.mockRestore();
    h.executeRaw.mockReset();
  });

  it('the stored-photo pattern matches Instagram CDN links only', () => {
    const re = new RegExp(INSTAGRAM_PHOTO_PATTERN);
    expect(re.test(PHOTO)).toBe(true);
    expect(re.test('https://scontent.xx.fbcdn.net/p.jpg')).toBe(true);
    expect(re.test('https://example.com/me.jpg')).toBe(false);
    expect(re.test('https://cdninstagram.com.evil.example/p.jpg')).toBe(false);
  });
});

describe('scheduleInstagramPhotoRefresh', () => {
  const NOW = Date.UTC(2026, 11, 26, 10);
  const OTHER = '66666666-6666-4666-8666-666666666666';

  it('queues nothing and reads nothing while the switch is off', async () => {
    h.photos = false;
    await expect(scheduleInstagramPhotoRefresh(NOW, true)).resolves.toBe(0);
    expect(h.queryRaw).not.toHaveBeenCalled();
    expect(h.executeRaw).not.toHaveBeenCalled();
  });

  it('acts once an hour, per workspace, capped, and one failing workspace does not stop the next', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.queryRaw.mockResolvedValue([{ account_id: ACCOUNT }, { account_id: OTHER }]);
    h.executeRaw.mockRejectedValueOnce(new Error('database unavailable')).mockResolvedValue(4);
    await expect(scheduleInstagramPhotoRefresh(NOW)).resolves.toBe(4);
    await expect(scheduleInstagramPhotoRefresh(NOW + 30 * 60_000)).resolves.toBe(0);
    expect(h.executeRaw).toHaveBeenCalledTimes(2);
    const query = h.executeRaw.mock.calls[1][0] as unknown as Prisma.Sql;
    expect(query.values).toEqual(expect.arrayContaining([OTHER, PHOTO_REFRESH_BATCH, new Date(NOW - PHOTO_ACTIVE_DAYS * 86_400_000)]));
    expect(query.values).not.toContain(ACCOUNT);
    await expect(scheduleInstagramPhotoRefresh(NOW + 61 * 60_000)).resolves.toBe(8);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
    h.executeRaw.mockReset();
  });
});

describe('refreshProfileFacts (the follow gate)', () => {
  const CONVERSATION = '44444444-4444-4444-8444-444444444444';
  const storedRow = { identity_id: IDENTITY, external_id: '9001', access_token_enc: 'enc', status: 'active',
    follows_business: false, business_follows: null, is_verified: null, ig_follower_count: 12 };

  it('reads the facts live and stores them on the identity', async () => {
    h.queryRaw.mockResolvedValue([storedRow]);
    h.getProfile.mockResolvedValue({ name: null, username: null,
      facts: { followsBusiness: true, businessFollows: false, isVerified: false, followerCount: 40 } });
    await expect(refreshProfileFacts(ACCOUNT, CONVERSATION)).resolves.toEqual(
      { followsBusiness: true, businessFollows: false, isVerified: false, followerCount: 40 });
    const update = h.executeRaw.mock.calls.find((c) => sqlOf(c).includes('UPDATE contact_channel_identities'))!;
    expect(sqlOf(update)).toContain('profile_checked_at=now()');
    expect(update.slice(1)).toEqual(expect.arrayContaining([true, false, 40, ACCOUNT, IDENTITY]));
  });

  it('moves last_seen_following_at only for a live "follows" (v3.3-b)', async () => {
    h.queryRaw.mockResolvedValue([{ ...storedRow, follows_business: true }]);
    /** The value of the CASE that decides whether the date moves, per answer. */
    const seen = async (followsBusiness: boolean | null) => {
      h.executeRaw.mockClear();
      h.getProfile.mockResolvedValueOnce({ name: null, username: null, facts: { followsBusiness, businessFollows: null, isVerified: null, followerCount: null } });
      await refreshProfileFacts(ACCOUNT, CONVERSATION);
      const [strings, ...values] = h.executeRaw.mock.calls.find((c) => sqlOf(c).includes('UPDATE contact_channel_identities'))! as [string[], ...unknown[]];
      return values[strings.findIndex((part) => part.endsWith('last_seen_following_at=CASE WHEN '))];
    };
    expect([await seen(true), await seen(false), await seen(null)]).toEqual([true, false, false]);
    // Refused by Meta: the stored "follows" is returned, and nothing is written.
    h.executeRaw.mockClear();
    h.getProfile.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(refreshProfileFacts(ACCOUNT, CONVERSATION)).resolves.toMatchObject({ followsBusiness: true });
    expect(h.executeRaw).not.toHaveBeenCalled();
  });

  it('falls back to the stored facts when Meta refuses or the network fails, and writes nothing', async () => {
    h.queryRaw.mockResolvedValue([storedRow]);
    for (const failure of [Object.assign(new Error('refused'), { name: 'MetaApiError' }), new TypeError('fetch failed')]) {
      h.getProfile.mockRejectedValueOnce(failure);
      await expect(refreshProfileFacts(ACCOUNT, CONVERSATION)).resolves.toEqual(
        { followsBusiness: false, businessFollows: null, isVerified: null, followerCount: 12 });
    }
    expect(h.executeRaw).not.toHaveBeenCalled();
  });

  it('is null for a conversation that is not an Instagram one of this workspace', async () => {
    h.queryRaw.mockResolvedValue([]);
    await expect(refreshProfileFacts(ACCOUNT, CONVERSATION)).resolves.toBeNull();
    await expect(refreshProfileFacts(ACCOUNT, 'not-a-uuid')).resolves.toBeNull();
    expect(h.getProfile).not.toHaveBeenCalled();
  });
});

describe('the stale-profile re-check (Stage 3)', () => {
  const row = { identity_id: IDENTITY, external_id: '9001', access_token_enc: 'enc', status: 'active',
    follows_business: false, business_follows: null, is_verified: null, ig_follower_count: 12 };

  it('a facts job re-reads one identity of the job tenant, stores the facts and stamps profile_checked_at', async () => {
    h.queryRaw.mockResolvedValue([row]);
    h.getProfile.mockResolvedValue({ name: 'X', username: 'x', facts: { followsBusiness: true, businessFollows: true, isVerified: true, followerCount: 900 } });
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY, facts: true });
    const find = h.queryRaw.mock.calls[0];
    expect(sqlOf(find)).toContain('i.account_id=');
    expect(sqlOf(find)).toContain("i.channel='instagram'");
    expect(find.slice(1)).toEqual([ACCOUNT, IDENTITY]);
    expect(h.getProfile).toHaveBeenCalledWith('9001', 'token', { facts: true, photo: true });
    const update = h.executeRaw.mock.calls.find((c) => sqlOf(c).includes('UPDATE contact_channel_identities'))!;
    expect(sqlOf(update)).toContain('profile_checked_at=now()');
    expect(sqlOf(update)).toContain('account_id=');
    expect(update.slice(1)).toEqual(expect.arrayContaining([true, 900, ACCOUNT, IDENTITY]));
    // It never touches the contact's name (the display-name fetch is a different job shape).
    expect(h.executeRaw.mock.calls.some((c) => sqlOf(c).includes('UPDATE contacts'))).toBe(false);
  });

  it('a facts job keeps the stored facts and stamps only profile_checked_at when Meta refuses', async () => {
    h.queryRaw.mockResolvedValue([row]);
    h.getProfile.mockRejectedValueOnce(new TypeError('fetch failed'));
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY, facts: true });
    expect(h.executeRaw).toHaveBeenCalledTimes(1);
    const update = h.executeRaw.mock.calls[0];
    expect(sqlOf(update)).toContain('profile_checked_at=now()');
    expect(sqlOf(update)).not.toContain('follows_business');
  });

  it('a facts job makes no call and writes nothing when the account is not usable', async () => {
    h.queryRaw.mockResolvedValue([{ ...row, status: 'token_invalid' }]);
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY, facts: true });
    expect(h.getProfile).not.toHaveBeenCalled();
    expect(h.executeRaw).not.toHaveBeenCalled();
  });

  it('a facts job for an identity that is not in this workspace does nothing', async () => {
    h.queryRaw.mockResolvedValue([]);
    await handleProfileFetchJob(ACCOUNT, { identityId: IDENTITY, facts: true });
    expect(h.getProfile).not.toHaveBeenCalled();
  });

  it('queues one deduplicated facts job per stale identity of the tenant, oldest first, capped', async () => {
    h.executeRaw.mockResolvedValue(3);
    const now = new Date('2026-11-20T10:00:00Z');
    await expect(queueStaleProfileRechecks({ $executeRaw: h.executeRaw } as never, ACCOUNT, now)).resolves.toBe(3);
    const call = h.executeRaw.mock.calls[0];
    const sql = sqlOf(call);
    expect(sql).toContain('INSERT INTO jobs');
    expect(sql).toContain("a.status='active'");
    expect(sql).toContain('i.profile_checked_at IS NULL OR i.profile_checked_at <');
    expect(sql).toContain('ORDER BY i.profile_checked_at NULLS FIRST');
    expect(sql).toContain('ON CONFLICT(dedupe_key) DO NOTHING');
    expect(sql).toContain("'igfacts:'");
    const values = call.slice(1);
    expect(values).toContain(ACCOUNT);
    expect(values).toContain('2026-11-20');
    expect(values).toContain(PROFILE_RECHECK_BATCH);
    expect(values).toContainEqual(new Date(now.getTime() - PROFILE_STALE_MS));
    // No customer content in the job: ids and a flag.
    expect(sql).not.toMatch(/username|display_name|external_id/);
  });

  it('queues nothing for a malformed account', async () => {
    await expect(queueStaleProfileRechecks({ $executeRaw: h.executeRaw } as never, 'nope')).resolves.toBe(0);
    expect(h.executeRaw).not.toHaveBeenCalled();
  });
});
