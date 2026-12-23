import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: vi.fn(), read: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<typeof import('@/lib/auth/account')>()), requireRole: h.role }));
vi.mock('@/lib/whatsapp/sent-templates', () => ({ MAX_SENT_NAMES: 100, readSentTemplates: h.read }));
import { UnauthorizedError } from '@/lib/auth/account';
import { GET } from './route';

const id = randomUUID();
const get = (query: string) => GET(new Request(`http://localhost/api/whatsapp/templates/sent?${query}`));

describe('GET /api/whatsapp/templates/sent', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.role.mockResolvedValue({ userId: 'u', accountId: 'a', role: 'viewer' });
    h.read.mockResolvedValue([{ id: 't' }]);
  });

  it('reads for the signed-in member, once per name', async () => {
    const res = await get(`conversation=${id}&name=a&name=b&name=a`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ templates: [{ id: 't' }] });
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(h.read).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a', userId: 'u', role: 'viewer' }), { conversation: id }, ['a', 'b']);
    await get(`broadcast=${id}&name=a`);
    expect(h.read).toHaveBeenLastCalledWith(expect.anything(), { broadcast: id }, ['a']);
  });

  it('refuses a malformed request and a visitor without a session', async () => {
    const many = Array.from({ length: 101 }, (_, i) => `name=n${i}`).join('&');
    for (const query of ['name=a', `conversation=${id}`, 'conversation=x&name=a', `conversation=${id}&broadcast=${id}&name=a`, `conversation=${id}&${many}`])
      expect((await get(query)).status, query.slice(0, 60)).toBe(400);
    h.role.mockRejectedValue(new UnauthorizedError());
    expect((await get(`conversation=${id}&name=a`)).status).toBe(401);
    expect(h.read).not.toHaveBeenCalled();
  });
});
