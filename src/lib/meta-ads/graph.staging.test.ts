import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCampaign, listAdAccounts, postCapiEvents, updateAdObject, uploadAdVideo } from './graph';
import { subscribePage } from '@/lib/instagram/graph';
import { StagingSendRefusedError } from '@/lib/runtime/staging-guard';

// v1.1-a: in staging no Meta Ads write (campaign, ad, status change, conversion event, upload) reaches Meta.

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));

const TOKEN = 'EAAG-test-only-token';
const fetchMock = vi.fn();
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ok({ id: '1234567890', success: true, data: [], events_received: 1 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Meta Ads in staging', () => {
  it('refuses every ad write before the request', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    await expect(createCampaign('123456', TOKEN, { name: 'Test', kind: 'whatsapp', status: 'PAUSED' })).rejects.toBeInstanceOf(StagingSendRefusedError);
    await expect(updateAdObject('123456', TOKEN, { status: 'ACTIVE' })).rejects.toBeInstanceOf(StagingSendRefusedError);
    await expect(postCapiEvents('123456', TOKEN, [{} as never])).rejects.toBeInstanceOf(StagingSendRefusedError);
    await expect(uploadAdVideo('123456', TOKEN, new Uint8Array([1]), 'a.mp4')).rejects.toBeInstanceOf(StagingSendRefusedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still reads, and still subscribes a Page to lead webhooks', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    await listAdAccounts(TOKEN);
    await subscribePage('123456', TOKEN, ['leadgen']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('production (APP_ENV unset) writes as before', async () => {
    vi.stubEnv('APP_ENV', '');
    await expect(updateAdObject('123456', TOKEN, { status: 'PAUSED' })).resolves.toEqual({ success: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
