import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as unknown[], reads: 0, send: vi.fn(), once: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, work: (tx: unknown) => unknown) => work({ $queryRaw: async () => { h.reads++; return h.rows; } }) }));
vi.mock('@/lib/data/admin', () => ({ createAdminClient: () => 'db' }));
vi.mock('@/lib/jobs/dispatch', () => ({ dispatchOnce: h.once }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.send }));

import { handleTicketEventJob, ticketWebhookData, type TicketWebhookRow } from './webhook-events';

const A = '11111111-1111-4111-8111-111111111111', T = '33333333-3333-4333-8333-333333333333', E = '55555555-5555-4555-8555-555555555555';
const at = new Date('2027-01-02T03:04:05Z');
const ticket: TicketWebhookRow = { id: T, number: 7, status: 'closed', priority: 'high', contact_id: 'c', conversation_id: null, assigned_to: 'u', team_id: null, due_at: null, created_at: at, solved_at: at };

beforeEach(() => {
  vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
  h.rows = [{ ...ticket, from_value: 'open', to_value: 'solved' }];
  h.reads = 0;
  h.once.mockImplementation(async (_a: string, _k: string, run: () => unknown) => run());
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe('ticket webhooks (v2.2-e)', () => {
  it('carry an allow-list of ids, words and times, never the text', () => {
    const data = ticketWebhookData({ ...ticket, subject: 'secret', description: 'secret' } as TicketWebhookRow, { previousStatus: 'open' });
    expect(Object.keys(data).sort()).toEqual(['assigned_to_user_id', 'contact_id', 'conversation_id', 'created_at', 'due_at', 'number', 'previous_status', 'priority', 'solved_at', 'status', 'team_id', 'ticket_id']);
    expect(JSON.stringify(data)).not.toContain('secret');
    expect(ticketWebhookData(ticket)).not.toHaveProperty('previous_status');
  });

  it('a status change is told as it happened, once per change', async () => {
    await handleTicketEventJob(A, { ticketId: T, eventId: E, kind: 'status_changed' });
    expect(h.once.mock.calls[0].slice(0, 2)).toEqual([A, `ticket-event:${E}:webhook`]);
    expect(h.send).toHaveBeenCalledWith('db', A, 'ticket.status_changed', expect.objectContaining({ ticket_id: T, status: 'solved', previous_status: 'open' }));
  });

  it('a new ticket is told as open', async () => {
    h.rows = [{ ...ticket, from_value: null, to_value: null }];
    await handleTicketEventJob(A, { ticketId: T, eventId: E, kind: 'created' });
    expect(h.send).toHaveBeenCalledWith('db', A, 'ticket.created', expect.objectContaining({ status: 'open' }));
    expect(h.send.mock.calls[0][3]).not.toHaveProperty('previous_status');
  });

  it('reads and sends nothing while the switch is off, and sends nothing for a ticket that is gone', async () => {
    h.rows = [];
    await handleTicketEventJob(A, { ticketId: T, eventId: E, kind: 'created' });
    expect(h.reads).toBe(1);
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', '1');
    await handleTicketEventJob(A, { ticketId: T, eventId: E, kind: 'created' });
    expect(h.reads).toBe(1);
    expect(h.once).not.toHaveBeenCalled();
  });

  it('refuses a payload it does not know', async () => {
    for (const payload of [{}, { ticketId: T, eventId: E, kind: 'solved' }, { ticketId: 'x', eventId: E, kind: 'created' }, { ticketId: T, kind: 'created' }])
      await expect(handleTicketEventJob(A, payload)).rejects.toThrow('Invalid ticket event payload');
  });
});
