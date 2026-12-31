// Which contact loses its Instagram photo when staff link or unlink an identity (the database behaviour is in
// identity-link.integration.test.ts).
import type { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTAGRAM_PHOTO_PATTERN } from '@/lib/instagram/profile-photo';

const h = vi.hoisted(() => ({ queryRaw: vi.fn(), executeRaw: vi.fn(), tenant: vi.fn() }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: (context: unknown, work: (tx: unknown) => unknown) => { h.tenant(context); return work({ $queryRaw: h.queryRaw, $executeRaw: h.executeRaw }); },
}));

import { linkIdentity, unlinkIdentity } from './identity-link';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
const FIRST = '33333333-3333-4333-8333-333333333333', SECOND = '44444444-4444-4444-8444-444444444444';
const IDENTITY = '55555555-5555-4555-8555-555555555555', IG = '66666666-6666-4666-8666-666666666666';
const admin = { accountId: ACCOUNT, userId: USER, role: 'admin' as const };
const cleared = () => h.executeRaw.mock.calls.map(([sql]) => sql as Prisma.Sql).filter((sql) => sql.sql?.includes('avatar_url'));

/** Answers moveIdentity's reads: the identity is on `on`; `conflict` refuses the move. */
function database(on: string, conflict = false) {
  h.queryRaw.mockImplementation(async (query: Prisma.Sql | TemplateStringsArray) => {
    // The consent helpers use tagged templates; nothing they read matters here.
    if (Array.isArray(query)) return [];
    const { sql, values } = query as Prisma.Sql;
    if (sql.includes('AS found')) return [{ found: conflict }];
    if (sql.includes('FROM contact_identity_links')) return [{ kind: 'link', from_contact_id: FIRST, to_contact_id: SECOND }];
    if (sql.includes('INSERT INTO contact_identity_links')) return [{ id: 'link-1' }];
    if (sql.includes('FROM contact_channel_identities')) return [{ id: IDENTITY, contact_id: on, channel: 'instagram', instagram_account_id: IG, external_id: '9001', username: null, display_name: null }];
    if (sql.includes('FROM contacts')) return values.filter((v) => v === FIRST || v === SECOND).map((id) => ({ id }));
    return [];
  });
}

beforeEach(() => { vi.clearAllMocks(); h.executeRaw.mockResolvedValue(1); });

describe('the Instagram photo of the contact an identity leaves', () => {
  it.each([
    ['link', FIRST, () => linkIdentity(admin, { contactId: FIRST, identityId: IDENTITY, targetContactId: SECOND })],
    ['unlink', SECOND, () => unlinkIdentity(admin, { contactId: SECOND, identityId: IDENTITY })],
  ] as [string, string, () => Promise<unknown>][])('%s clears it on that contact of this account only, and only an Instagram one', async (_name, left, move) => {
    database(left);
    await move();
    expect(cleared()).toHaveLength(1);
    expect(cleared()[0].sql).toMatch(/SET avatar_url=NULL\s+WHERE account_id=\?::uuid AND id=\?::uuid AND avatar_url ~ \?$/);
    expect(cleared()[0].values).toEqual([ACCOUNT, left, INSTAGRAM_PHOTO_PATTERN]);
    // One transaction, in the caller's tenant.
    expect(h.tenant.mock.calls).toEqual([[admin]]);
  });

  it('a refused move clears nothing', async () => {
    database(FIRST, true);
    await expect(linkIdentity(admin, { contactId: FIRST, identityId: IDENTITY, targetContactId: SECOND })).rejects.toMatchObject({ code: 'identity_conflict' });
    await expect(linkIdentity({ ...admin, role: 'agent' }, { contactId: FIRST, identityId: IDENTITY, targetContactId: SECOND })).rejects.toMatchObject({ code: 'forbidden' });
    expect(cleared()).toEqual([]);
  });
});
