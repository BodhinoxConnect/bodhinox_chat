// v1.2-e: GET /api/v1/webhooks/samples/{event}: the scope it asks for, unknown events and the CRM switch.
import { afterEach, describe, expect, it, vi } from 'vitest';

const requireApiKey = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/api-context', () => ({ requireApiKey }));

import { forbidden } from '@/lib/api/v1/respond';
import { GET } from './samples/[event]/route';

const ctx = { accountId: 'acct', db: { from: () => { throw new Error('a sample reads nothing'); } } };
const get = (event: string) => GET(new Request(`http://localhost/api/v1/webhooks/samples/${event}`), { params: Promise.resolve({ event }) });

afterEach(() => { vi.unstubAllEnvs(); requireApiKey.mockReset(); });

describe('/api/v1/webhooks/samples/{event}', () => {
  it('answers the envelope under data, for webhooks:manage only', async () => {
    requireApiKey.mockResolvedValue(ctx);
    const response = await get('message.received');
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ event: 'message.received', account_id: 'acct', channel: 'whatsapp', data: { content_type: 'text' } });
    expect(requireApiKey.mock.calls[0][1]).toBe('webhooks:manage');
    requireApiKey.mockRejectedValue(forbidden('missing'));
    expect((await get('message.received')).status).toBe(403);
  });

  it('is 404 for an unknown event, and for a CRM event while its switch is off', async () => {
    requireApiKey.mockResolvedValue(ctx);
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', '');
    for (const event of ['nope', 'toString', 'contact.created']) expect((await get(event)).status, event).toBe(404);
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    expect((await get('contact.created')).status).toBe(200);
  });

  it('is 404 for the comment event while WEBHOOK_SOURCE_ENABLED is off (v3.2-d)', async () => {
    requireApiKey.mockResolvedValue(ctx);
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', '');
    expect((await get('instagram.comment_received')).status).toBe(404);
    vi.stubEnv('WEBHOOK_SOURCE_ENABLED', 'true');
    const response = await get('instagram.comment_received');
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ channel: 'instagram', data: { text: 'Sample comment' } });
  });

  it('is 404 for an event of AI phone calls while their switch is off (ca2-e)', async () => {
    requireApiKey.mockResolvedValue(ctx);
    vi.stubEnv('VOICE_AGENT_ENABLED', '');
    for (const event of ['voice_call.completed', 'voice_call.missed', 'voice_field.proposed']) expect((await get(event)).status, event).toBe(404);
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    const response = await get('voice_call.completed');
    expect(response.status).toBe(200);
    expect((await response.json()).data).not.toHaveProperty('channel');
  });

  it('is 404 for a ticket event while CUSTOMER_TICKETS_ENABLED is off (v2.2-e)', async () => {
    requireApiKey.mockResolvedValue(ctx);
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', '');
    for (const event of ['ticket.created', 'ticket.status_changed']) expect((await get(event)).status, event).toBe(404);
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
    expect((await get('ticket.created')).status).toBe(200);
  });
});
