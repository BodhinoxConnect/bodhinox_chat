// v2.4-e2: the grid's PUT body shape, which posts become tiles, and the refresh job's outcomes without a database.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  settings: [] as unknown[], secret: null as unknown, token: 'tok' as string | null, list: vi.fn(), config: vi.fn(),
  writes: [] as string[], tokenInvalid: vi.fn(), instagram: true, updated: 1,
}));
vi.mock('@/lib/instagram/config', () => ({ instagramConfig: h.config }));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), getEntitlements: async () => ({ features: { instagram: h.instagram } }),
}));
vi.mock('@/lib/instagram/connection', () => ({
  asWorker: async (_id: string, work: (tx: unknown) => unknown) => work({
    $queryRaw: async () => h.settings,
    $executeRaw: async (sql: TemplateStringsArray) => {
      const text = sql.join('?').replace(/\s+/g, ' ').trim();
      h.writes.push(text);
      return text.startsWith('UPDATE shop_link_page_grid_settings SET refreshed_at') ? h.updated : 1;
    },
  }),
  loadAccountSecretTx: async () => h.secret,
  readToken: () => h.token,
}));
vi.mock('@/lib/instagram/graph', () => ({
  listMediaPage: h.list, onConnection: (_kind: unknown, run: () => unknown) => run(), isMetaTokenInvalid: h.tokenInvalid,
}));

import type { InstagramMedia } from '@/lib/instagram/graph';
import { parseLinkPageGrid, refreshLinkPageGrid, selectGridTiles } from './link-page-grid';
import { linkKey } from './link-page-keys';
import { StoreError } from './store-settings';

const ACCOUNT = '0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f';
const media = (n: number, patch: Partial<InstagramMedia> = {}): InstagramMedia => ({
  id: `17900000${String(n).padStart(4, '0')}`, caption: 'secret caption', mediaType: 'IMAGE', previewUrl: `https://cdn.test/${n}.jpg`,
  permalink: `https://www.instagram.com/p/${n}/`, timestamp: '2026-12-01T00:00:00.000Z', isReel: false, ...patch,
});
const field = (fn: () => unknown) => { try { fn(); } catch (error) { return error instanceof StoreError ? (error.detail as { field?: string }).field : 'other'; } return null; };

beforeEach(() => {
  vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
  h.config.mockReturnValue({});
  h.settings = [{ enabled: true, instagram_account_id: ACCOUNT, web_form_id: null, refreshed_at: null, error_code: null }];
  h.secret = { id: ACCOUNT, ig_user_id: '1789', status: 'active', access_token_enc: 'x', connection_kind: 'instagram_login' };
  h.token = 'tok';
  h.instagram = true;
  h.updated = 1;
  h.writes = [];
  h.tokenInvalid.mockReturnValue(false);
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

describe('parseLinkPageGrid', () => {
  it('takes a valid body and lower-cases ids', () => {
    const input = parseLinkPageGrid({ enabled: true, instagram_account_id: ACCOUNT.toUpperCase(), web_form_id: null,
      targets: { '123': linkKey('https://x.test'), '456': `p-${ACCOUNT}`, '789': null } });
    expect(input).toEqual({ enabled: true, instagramAccountId: ACCOUNT, webFormId: null,
      targets: { '123': linkKey('https://x.test'), '456': `p-${ACCOUNT}`, '789': null } });
    expect('webFormId' in parseLinkPageGrid({ enabled: false })).toBe(false);
  });

  it('refuses more than 12 targets, bad media ids, post or shop keys and malformed fields', () => {
    const thirteen = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [String(i + 1), null]));
    expect(field(() => parseLinkPageGrid({ enabled: true, targets: thirteen }))).toBe('targets');
    expect(field(() => parseLinkPageGrid({ enabled: true, targets: { 'abc': null } }))).toBe('targets');
    expect(field(() => parseLinkPageGrid({ enabled: true, targets: { '1': 'shop' } }))).toBe('targets.1');
    expect(field(() => parseLinkPageGrid({ enabled: true, targets: { '1': 't-1' } }))).toBe('targets.1');
    expect(field(() => parseLinkPageGrid({ enabled: true, targets: { '1': 'https://evil.test' } }))).toBe('targets.1');
    expect(field(() => parseLinkPageGrid({ enabled: 'yes' }))).toBe('enabled');
    expect(field(() => parseLinkPageGrid({ enabled: true, instagram_account_id: 'x' }))).toBe('instagram_account_id');
    expect(field(() => parseLinkPageGrid({ enabled: true, web_form_id: 5 }))).toBe('web_form_id');
    expect(field(() => parseLinkPageGrid([]))).toBe('body');
  });
});

describe('selectGridTiles', () => {
  it('keeps the first 12 posts that have an https image and an Instagram link', () => {
    const list = [media(0, { previewUrl: null }), media(1, { permalink: null }), media(2, { permalink: 'https://evil.test/p/2' }),
      ...Array.from({ length: 14 }, (_, i) => media(i + 3))];
    const tiles = selectGridTiles(list);
    expect(tiles).toHaveLength(12);
    expect(tiles[0]).toEqual({ mediaId: media(3).id, previewUrl: 'https://cdn.test/3.jpg', permalink: 'https://www.instagram.com/p/3/', takenAt: '2026-12-01T00:00:00.000Z' });
    expect(JSON.stringify(tiles)).not.toContain('secret caption');
  });
});

describe('refreshLinkPageGrid', () => {
  it('does nothing, and calls nobody, while the switch is off or Instagram is not configured', async () => {
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'false');
    expect(await refreshLinkPageGrid(ACCOUNT)).toBe('off');
    vi.stubEnv('LINK_PAGE_V2_ENABLED', 'true');
    h.config.mockReturnValue(null);
    expect(await refreshLinkPageGrid(ACCOUNT)).toBe('off');
    expect(h.list).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  });

  it('clears the tiles when the grid is off or has no account', async () => {
    h.settings = [{ enabled: false, instagram_account_id: ACCOUNT }];
    expect(await refreshLinkPageGrid(ACCOUNT)).toBe('cleared');
    expect(h.writes[0]).toMatch(/^DELETE FROM shop_link_page_grid /);
    expect(h.list).not.toHaveBeenCalled();
  });

  it('replaces the tiles and marks the refresh', async () => {
    h.list.mockResolvedValue({ media: Array.from({ length: 3 }, (_, i) => media(i)), next: null });
    expect(await refreshLinkPageGrid(ACCOUNT)).toBe('refreshed');
    expect(h.list).toHaveBeenCalledWith('1789', 'tok');
    expect(h.writes.filter((w) => w.startsWith('INSERT INTO shop_link_page_grid'))).toHaveLength(3);
    expect(h.writes.some((w) => w.startsWith('DELETE FROM shop_link_page_grid') && w.includes('NOT (media_id = ANY'))).toBe(true);
    // The mark comes first and names the account read, so a switch meanwhile writes nothing.
    expect(h.writes[0]).toContain('refreshed_at=now(), error_code=NULL');
    expect(h.writes[0]).toContain('instagram_account_id=?::uuid');
  });

  it('writes no tiles when the admin chose another account during the fetch', async () => {
    h.list.mockResolvedValue({ media: [media(0)], next: null });
    h.updated = 0;
    expect(await refreshLinkPageGrid(ACCOUNT)).toBe('superseded');
    expect(h.writes).toHaveLength(1);
  });

  it('calls nobody when the plan no longer includes Instagram', async () => {
    h.instagram = false;
    expect(await refreshLinkPageGrid(ACCOUNT)).toBe('no_feature');
    expect(h.list).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  });

  it('writes the error and keeps the tiles for a disconnected account or an invalid token, without throwing', async () => {
    h.secret = { ...(h.secret as object), status: 'disconnected' };
    expect(await refreshLinkPageGrid(ACCOUNT)).toBe('instagram_disconnected');
    h.secret = { ...(h.secret as object), status: 'active' };
    h.token = null;
    expect(await refreshLinkPageGrid(ACCOUNT)).toBe('instagram_token_invalid');
    h.token = 'tok';
    h.list.mockRejectedValue(new Error('OAuthException'));
    h.tokenInvalid.mockReturnValue(true);
    expect(await refreshLinkPageGrid(ACCOUNT)).toBe('instagram_token_invalid');
    expect(h.writes.every((w) => w.startsWith('UPDATE shop_link_page_grid_settings SET error_code=') && w.includes('instagram_account_id='))).toBe(true);
  });

  it('rethrows a throttle or outage so the job retries, logging the category only', async () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.list.mockRejectedValue(new RangeError('rate limited for tok'));
    await expect(refreshLinkPageGrid(ACCOUNT)).rejects.toThrow(RangeError);
    expect(JSON.stringify(log.mock.calls)).not.toContain('tok');
    expect(h.writes).toEqual([]);
    log.mockRestore();
  });
});
