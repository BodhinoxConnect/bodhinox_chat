import { afterEach, expect, it, vi } from 'vitest';
import { getWabaCatalogs, listWabaPhoneNumbers, subscribeWabaToApp } from './meta-api';
import { WHATSAPP_GRAPH_BASE } from './graph-version';

// These calls carry the workspace's access token, so a `paging.next` link is
// followed only when it points back at the Graph API, and a WABA id that is
// not a plain number never reaches a URL.

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
afterEach(() => vi.unstubAllGlobals());

it('follows phone-number pages on the Graph host and stops at any other host', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(json({ data: [{ id: '1' }], paging: { next: `${WHATSAPP_GRAPH_BASE}/222/phone_numbers?after=A` } }))
    .mockResolvedValueOnce(json({ data: [{ id: '2' }], paging: { next: 'https://evil.test/steal' } }));
  vi.stubGlobal('fetch', fetch);
  const numbers = await listWabaPhoneNumbers({ wabaId: '222', accessToken: 'TOKEN' });
  expect(numbers.map((n) => n.id)).toEqual(['1', '2']);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls.every(([url]) => String(url).startsWith(`${WHATSAPP_GRAPH_BASE}/`))).toBe(true);
});

it('does not follow a catalogue page link to another host', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(json({ data: [{ id: 'c1', name: 'Shop' }], paging: { next: 'http://169.254.169.254/' } }));
  vi.stubGlobal('fetch', fetch);
  expect(await getWabaCatalogs({ wabaId: '222', accessToken: 'TOKEN' })).toEqual([{ id: 'c1', name: 'Shop' }]);
  expect(fetch).toHaveBeenCalledOnce();
});

it('refuses a WABA id that is not a plain number before any request', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const wabaId of ['../me', '222/../../x', '222?x=1', '']) {
    await expect(listWabaPhoneNumbers({ wabaId, accessToken: 'TOKEN' })).rejects.toThrow();
    await expect(subscribeWabaToApp({ wabaId, accessToken: 'TOKEN' })).rejects.toThrow();
  }
  expect(fetch).not.toHaveBeenCalled();
});
