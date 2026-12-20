import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
import { CRM_TIMEOUT_MS, crmFetch } from './http';
import { hubspotAdapter } from './hubspot/adapter';

beforeEach(() => h.safeFetch.mockReset());
describe('crmFetch', () => {
  it.each(['http://api.hubapi.com/x', 'https://example.com/x', 'https://api.hubapi.com.evil.test/x', 'https://evil.test/api.hubapi.com', 'https://api.hubapi.com:8443/x',
    'https://user:pw@api.hubapi.com/x', 'https://api.hubapi.com@evil.test/x', 'not a url'])('refuses %s before any call', async (url) => {
    await expect(crmFetch(hubspotAdapter, url, { method: 'GET' })).rejects.toMatchObject({ kind: 'blocked' });
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
  it('calls an allowed host with a time limit and the body length', async () => {
    h.safeFetch.mockResolvedValue({ ok: true, status: 200, body: '{}' });
    await expect(crmFetch(hubspotAdapter, 'https://api.hubapi.com/x', { method: 'POST', body: 'é' })).resolves.toEqual({ status: 200, body: '{}' });
    expect(h.safeFetch.mock.calls[0][1].headers['Content-Length']).toBe('2');
    expect(h.safeFetch.mock.calls[0][2].timeoutMs).toBe(CRM_TIMEOUT_MS);
  });
  it('maps the failures of safeFetch', async () => {
    for (const [error, kind, code] of [['timeout', 'unavailable', 'unreachable'], ['network', 'unavailable', 'unreachable'], ['too_large', 'unavailable', 'bad_answer'], ['blocked', 'blocked', 'blocked']]) {
      h.safeFetch.mockResolvedValueOnce({ ok: false, error });
      await expect(crmFetch(hubspotAdapter, 'https://api.hubapi.com/x', { method: 'GET' }), error).rejects.toMatchObject({ kind, code });
    }
  });
});
