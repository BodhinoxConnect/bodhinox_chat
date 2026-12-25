// v1.2-c: the public API refuses the CRM webhook events while WEBHOOK_CRM_EVENTS_ENABLED is off, and takes them while on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ written: [] as Record<string, unknown>[] }));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({
    accountId: 'acct',
    createdBy: 'user',
    db: {
      from() {
        const b: Record<string, unknown> = {};
        const write = (values: Record<string, unknown>) => { h.written.push(values); return b; };
        const result = async () => ({ data: { id: 'w1', events: ['message.received'], created_at: 'now', ...h.written.at(-1) }, error: null });
        return Object.assign(b, { select: () => b, eq: () => b, insert: write, update: write, single: result, maybeSingle: result });
      },
    },
  }),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ encrypt: (value: string) => `enc:${value}` }));

import { PATCH } from './[id]/route';
import { POST } from './route';

const request = (method: string, body: unknown) => new Request('http://localhost/api/v1/webhooks', { method, body: JSON.stringify(body) });
const events = ['message.received', 'contact.created'];
const calls = {
  POST: () => POST(request('POST', { url: 'https://hooks.example.com/x', events })),
  PATCH: () => PATCH(request('PATCH', { events }), { params: Promise.resolve({ id: 'w1' }) }),
};

beforeEach(() => { h.written.length = 0; });
afterEach(() => vi.unstubAllEnvs());

describe('/api/v1/webhooks and the CRM events', () => {
  it.each([['POST', 201], ['PATCH', 200]] as const)('%s answers 400 while off and %i while on', async (method, status) => {
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', '');
    const refused = await calls[method]();
    expect(refused.status).toBe(400);
    expect((await refused.json()).error.code).toBe('bad_request');
    expect(h.written).toEqual([]);
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    expect((await calls[method]()).status).toBe(status);
    expect(h.written[0].events).toEqual(events);
  });
});
