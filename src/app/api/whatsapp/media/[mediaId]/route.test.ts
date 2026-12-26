import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  numbers: [] as Record<string, unknown>[],
  /** The token Meta accepts for this media id (the WABA it arrived on). */
  acceptedToken: '',
  tried: [] as string[],
  /** Per-channel team access: the caller is limited, and the media ids of messages they can see. */
  restricted: false,
  role: 'agent',
  /** "What agents can see". */
  visibility: 'all',
  seen: [] as string[],
  mediaFilter: '',
  /** The Range asked of Meta, and whether Meta answers with that part. */
  ranges: [] as (string | undefined)[],
  metaCuts: false,
}));

vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u-1' } }, error: null }) },
    from(table: string) {
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (column: string, value: string) => {
          if (column === 'media_url') h.mediaFilter = value;
          return b;
        },
        limit: () => b,
        maybeSingle: async () => ({ data: table === 'profiles' ? { account_id: 'acct' } : null, error: null }),
        then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
          resolve({
            data: table === 'whatsapp_config' ? h.numbers
              : table === 'messages' ? h.seen.filter((id) => h.mediaFilter === `/api/whatsapp/media/${id}`).map((id) => ({ id })) : [],
            error: null,
          }),
      };
      return b;
    },
  }),
}));
vi.mock('@/lib/auth/account', () => ({ getCurrentAccount: async () => ({ accountId: 'acct', userId: 'u-1', role: h.role }) }));
vi.mock('@/lib/inbox/inbox-settings', () => ({ loadInboxSettings: async () => ({ agent_visibility: h.visibility }) }));
vi.mock('@/lib/inbox/channel-access', () => ({ channelAccessFor: async () => ({ restricted: h.restricted }) }));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => `plain:${v}` }));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  getMediaUrl: async ({ accessToken }: { accessToken: string }) => {
    h.tried.push(accessToken);
    if (accessToken !== h.acceptedToken) throw new Error('Meta API error: (#100) not found');
    return { url: 'https://lookaside.example/media', mimeType: 'image/jpeg' };
  },
  downloadMedia: async ({ accessToken, range }: { accessToken: string; range?: string }) => {
    if (accessToken !== h.acceptedToken) throw new Error('wrong token');
    h.ranges.push(range);
    if (range && h.metaCuts) return { buffer: Buffer.from('mg'), contentType: 'image/jpeg', contentRange: 'bytes 1-2/3' };
    return { buffer: Buffer.from('img'), contentType: 'image/jpeg' };
  },
}));

import { GET } from './route';

const get = (range?: string) => GET(new Request('http://localhost/api/whatsapp/media/123', { headers: range ? { range } : {} }), { params: Promise.resolve({ mediaId: '123' }) });

describe('GET /api/whatsapp/media/[mediaId] with numbers in two WABAs', () => {
  beforeEach(() => {
    h.tried = [];
    h.numbers = [
      { id: 'b', access_token: 'tok-b', is_default: false, created_at: '2026-02-01T00:00:00Z' },
      { id: 'a', access_token: 'tok-a', is_default: true, created_at: '2026-01-01T00:00:00Z' },
    ];
  });

  it("tries the default number's token first", async () => {
    h.acceptedToken = 'plain:tok-a';
    const res = await get();
    expect(res.status).toBe(200);
    expect(h.tried).toEqual(['plain:tok-a']);
  });

  it("falls back to the other WABA's token for media that arrived there", async () => {
    h.acceptedToken = 'plain:tok-b';
    const res = await get();
    expect(res.status).toBe(200);
    expect(h.tried).toEqual(['plain:tok-a', 'plain:tok-b']);
  });

  it('fails when no token can read the media, and 400s with no number', async () => {
    h.acceptedToken = 'none';
    expect((await get()).status).toBe(500);
    h.numbers = [];
    expect((await get()).status).toBe(400);
  });
});

describe('GET /api/whatsapp/media/[mediaId] for a member limited to some channels', () => {
  beforeEach(() => {
    h.numbers = [{ id: 'n1', is_default: true, created_at: '2026-01-01', access_token: 'tok-a' }];
    h.acceptedToken = 'plain:tok-a';
    h.tried = [];
    h.restricted = true;
  });

  it('is not found unless a message they can see carries the media', async () => {
    h.seen = [];
    expect((await get()).status).toBe(404);
    expect((await get('bytes=0-')).status).toBe(404);
    expect(h.tried).toEqual([]);
    h.seen = ['123'];
    expect((await get()).status).toBe(200);
    h.restricted = false;
  });

  it('is the same for everyone who sees only their own chats, not for owners and admins', async () => {
    h.restricted = false;
    h.visibility = 'assigned';
    h.seen = [];
    for (const role of ['agent', 'viewer']) {
      h.role = role;
      expect((await get()).status, role).toBe(404);
    }
    expect(h.tried).toEqual([]);
    h.seen = ['123'];
    expect((await get()).status).toBe(200);
    h.seen = [];
    for (const role of ['admin', 'owner']) {
      h.role = role;
      expect((await get()).status, role).toBe(200);
    }
    h.role = 'agent';
    h.visibility = 'all';
    expect((await get()).status).toBe(200);
  });
});

describe('GET /api/whatsapp/media/[mediaId] with a Range header', () => {
  beforeEach(() => {
    h.numbers = [{ id: 'n1', is_default: true, created_at: '2026-01-01', access_token: 'tok-a' }];
    h.acceptedToken = 'plain:tok-a';
    h.ranges = [];
    h.metaCuts = false;
  });
  const whole = async () => Object.fromEntries((await get()).headers);

  it('gives the whole file as before without a range, or with one it does not read', async () => {
    const headers = await whole();
    expect(headers).not.toHaveProperty('accept-ranges');
    for (const range of ['bytes=-5', 'bytes=0-1,2-2', 'items=0-1']) {
      const response = await get(range);
      expect([response.status, await response.text()]).toEqual([200, 'img']);
      expect(Object.fromEntries(response.headers)).toEqual(headers);
    }
    expect(h.ranges).toEqual([undefined, undefined, undefined, undefined]);
  });

  it.each([true, false])('gives one part with the same safe headers (Meta sends only the part: %s)', async (metaCuts) => {
    const headers = await whole();
    h.metaCuts = metaCuts;
    const response = await get('bytes=1-');
    expect([response.status, await response.text()]).toEqual([206, 'mg']);
    expect(Object.fromEntries(response.headers)).toEqual({ ...headers, 'accept-ranges': 'bytes', 'content-range': 'bytes 1-2/3', 'content-length': '2' });
    expect(h.ranges.at(-1)).toBe('bytes=1-');
  });

  it('answers 416 to a part past the end', async () => {
    const response = await get('bytes=3-');
    expect([response.status, response.headers.get('content-range'), await response.text()]).toEqual([416, 'bytes */3', '']);
  });
});
