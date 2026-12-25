// The console's customer tickets loader: the ticket list comes from the SOP app's live rows when they
// answer (workspace names joined from chat's own data by account id, through the platform role's
// functions), else from chat's projection; the support team's staff emails are kept only when the caller
// may see them; the team is null when the SOP app cannot be reached.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

const h = vi.hoisted(() => ({
  stats: null as unknown, tickets: null as unknown, team: null as unknown,
  tenants: vi.fn<(input: { search?: string | null; limit?: number }) => Promise<{ accountId: string; name: string }[]>>(async () => []),
}));
vi.mock('@/lib/db/prisma', () => ({
  getPlatformPrisma: () => ({
    $queryRaw: async (strings: TemplateStringsArray) => strings.join('').includes('crm_platform_support_tickets')
      ? [{ t: { new_unassigned: 1, open: 1, pending: 0, on_hold: 0, solved_today: 0, csat_pct_30d: null,
        workspaces: [{ account_id: A, name: 'Acme', open: 1 }],
        tickets: [{ ticket_key: 'CS-0001', account_id: A, account_name: 'Acme', ticket_status: 'open', assignee_name: 'Asha',
          handed_off_at: '2026-12-01T00:00:00Z', last_message_at: '2026-12-02T00:00:00Z' }] } }]
      : [{ h: { pending: 0, failed: 0, failed_events: [] } }],
  }),
}));
vi.mock('@/lib/support/link/stats', () => ({ fetchSopStats: async () => h.stats }));
vi.mock('@/lib/support/link/tickets', () => ({ fetchSopTickets: async () => h.tickets }));
vi.mock('@/lib/support/link/team', () => ({ fetchSopTeam: async () => h.team }));
vi.mock('./db', async (importOriginal) => ({ ...(await importOriginal<typeof import('./db')>()), platformTenants: h.tenants }));

import { loadPlatformSupportTickets } from './support-tickets';

const ENV = { SUPPORT_LINK_SECRET_OUT: 'o'.repeat(40), SUPPORT_LINK_URL: 'https://support.example.test' };
const live = (key: string, accountId: string) => ({ ticketKey: key, accountId, status: 'open', retestState: 'assigned', priority: 'normal',
  queue: 'Technical', assigneeName: 'Asha', retesterName: 'Ravi', testId: 'CON-PPL-01', createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z' });
const MEMBER = { ref: '44444444-4444-4444-8444-444444444444', name: 'Asha Rao', email: 'asha@staff.test', hubRole: 'tester', hubStatus: 'approved',
  supportRole: 'agent', tester: true, active: true, away: false, mfa: true, open: 2, retest: 1, solvedWeek: 5 };

beforeEach(() => {
  h.stats = null;
  h.tickets = null;
  h.team = null;
  h.tenants.mockImplementation(async ({ search }) => (search === B ? [{ accountId: B, name: 'Beta Ltd' }] : []));
});
afterEach(() => vi.clearAllMocks());

describe('loadPlatformSupportTickets', () => {
  it('lists the live rows with retest and test case, naming workspaces from chat data by account id', async () => {
    h.tickets = { tickets: [live('CS-0042', A), live('CS-0043', B), live('CS-0044', C)], truncated: false };
    const data = await loadPlatformSupportTickets(ENV);
    expect(data.ticketsSource).toBe('live');
    expect(data.tickets.map((t) => [t.ticketKey, t.accountName])).toEqual([['CS-0042', 'Acme'], ['CS-0043', 'Beta Ltd'], ['CS-0044', null]]);
    expect(data.tickets[0]).toMatchObject({ retestState: 'assigned', retesterName: 'Ravi', testId: 'CON-PPL-01', openedAt: '2026-12-01T00:00:00.000Z',
      lastActivityAt: '2026-12-03T00:00:00.000Z' });
    // Only the ids the projection did not name are looked up, each by exact id.
    expect(h.tenants.mock.calls.map((c) => c[0])).toEqual([{ search: B, limit: 1 }, { search: C, limit: 1 }]);
  });

  it('a failed name lookup leaves the id, never the list', async () => {
    h.tickets = { tickets: [live('CS-0043', B)], truncated: false };
    h.tenants.mockRejectedValue(new Error('db down'));
    const data = await loadPlatformSupportTickets(ENV);
    expect(data.tickets[0]).toMatchObject({ ticketKey: 'CS-0043', accountName: null });
  });

  it('falls back to the projection (no retest or test case) and no team when the SOP app is unreachable', async () => {
    const data = await loadPlatformSupportTickets(ENV);
    expect([data.source, data.ticketsSource, data.team]).toEqual(['projection', 'projection', null]);
    expect(data.tickets).toEqual([{ ticketKey: 'CS-0001', accountId: A, accountName: 'Acme', status: 'open', assigneeName: 'Asha',
      openedAt: '2026-12-01T00:00:00.000Z', lastActivityAt: '2026-12-02T00:00:00.000Z', retestState: null, retesterName: null, testId: null }]);
    expect(h.tenants).not.toHaveBeenCalled();
  });

  it('keeps staff emails only when the caller may see them (default: hidden)', async () => {
    h.team = { members: [MEMBER], generatedAt: '2026-12-08T00:00:00.000Z' };
    const hidden = await loadPlatformSupportTickets(ENV);
    expect(hidden.team?.members[0]).toMatchObject({ name: 'Asha Rao', email: null, supportRole: 'agent', mfa: true, retest: 1 });
    expect(JSON.stringify(hidden)).not.toContain('asha@staff.test');
    const shown = await loadPlatformSupportTickets(ENV, { includeEmails: true });
    expect(shown.team?.members[0].email).toBe('asha@staff.test');
  });
});
