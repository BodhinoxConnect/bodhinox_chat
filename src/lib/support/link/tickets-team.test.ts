// The live ticket list and support team from the SOP support app (link/tickets.ts, link/team.ts): the
// requests are the contract's exact bodies, signed like the shared vectors; the answers are checked field
// by field (unknown and hostile keys never come through, bad rows are skipped); pages are followed; the
// answer is cached 30 s, also when unreachable; anything unexpected is null.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { signatureHeader, SIGNATURE_HEADER } from './sign';
import { fetchSopTickets, MAX_PAGES, parseSopTicket, parseSopTicketPage, resetTicketsCache, ticketsBody, TICKETS_CACHE_MS } from './tickets';
import { fetchSopTeam, parseSopTeam, parseSopTeamMember, resetTeamCache, TEAM_CACHE_MS } from './team';

type Row = Record<string, string>;
type Member = Record<string, string | boolean | number>;
const vectors = JSON.parse(readFileSync(join(process.cwd(), 'docs/support-link/test-vectors.json'), 'utf8')) as {
  secret: string; now: number;
  tickets_list: { raw_body: string; signature: string; next_page_raw_body: string; next_page_signature: string; ticket_keys: string[];
    never_keys: string[]; example_response: { tickets: Row[]; next_cursor: null } };
  team_list: { raw_body: string; signature: string; member_keys: string[]; never_keys: string[];
    example_response: { members: Member[]; generated_at: string } };
};
const ENV = { SUPPORT_LINK_SECRET_OUT: 'o'.repeat(40), SUPPORT_LINK_URL: 'https://support.example.test' };
const TL = vectors.tickets_list;
const TM = vectors.team_list;
const ROW = TL.example_response.tickets[0];
const MEMBER = TM.example_response.members[0];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const HOSTILE = { subject: 'card 4111', body: 'customer text', requester: { email: 'c@example.test' }, email: 'c@example.test',
  retest_note: 'staff only', notes: 'internal', password_hash: 'x', totp_secret: 'y', mfa_recovery: ['z'], sessions: ['s'], queues: ['q'], __proto__x: 1 };

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetTicketsCache();
  resetTeamCache();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('shared vectors', () => {
  it('signs the tickets and team bodies exactly as the support app expects', () => {
    expect(signatureHeader(TL.raw_body, vectors.secret, vectors.now)).toBe(TL.signature);
    expect(signatureHeader(TL.next_page_raw_body, vectors.secret, vectors.now)).toBe(TL.next_page_signature);
    expect(signatureHeader(TM.raw_body, vectors.secret, vectors.now)).toBe(TM.signature);
    expect(ticketsBody(null)).toBe(TL.raw_body);
    expect(ticketsBody(JSON.parse(TL.next_page_raw_body).cursor)).toBe(TL.next_page_raw_body);
  });
  it('reads the example answers with exactly the contract keys', () => {
    expect(Object.keys(ROW).sort()).toEqual([...TL.ticket_keys].sort());
    expect(Object.keys(MEMBER).sort()).toEqual([...TM.member_keys].sort());
    expect(parseSopTicketPage(TL.example_response)).toEqual({ nextCursor: null, tickets: [{
      ticketKey: 'CS-0042', accountId: ROW.account_id, status: 'open', retestState: 'assigned', priority: 'normal', queue: 'Technical',
      assigneeName: 'Asha', retesterName: 'Ravi', testId: 'CON-PPL-01', createdAt: ROW.created_at, updatedAt: ROW.updated_at }] });
    expect(parseSopTeam(TM.example_response)).toEqual({ generatedAt: TM.example_response.generated_at, members: [{
      ref: MEMBER.ref, name: 'Asha Rao', email: 'asha@staff.test', hubRole: 'tester', hubStatus: 'approved', supportRole: 'agent',
      tester: true, active: true, away: false, mfa: true, open: 2, retest: 1, solvedWeek: 5 }] });
  });
});

describe('ticket rows', () => {
  it('drops unknown and never-keys, whatever they hold', () => {
    const parsed = parseSopTicket({ ...ROW, ...HOSTILE });
    const text = JSON.stringify(parsed);
    for (const k of [...TL.never_keys, 'card 4111', 'customer text', 'c@example.test', 'staff only', 'internal']) expect(text).not.toContain(k);
    expect(Object.keys(parsed!).sort()).toEqual(['accountId', 'assigneeName', 'createdAt', 'priority', 'queue', 'retestState', 'retesterName',
      'status', 'testId', 'ticketKey', 'updatedAt']);
  });
  it('nulls a bad optional field and skips a row without its required fields', () => {
    expect(parseSopTicket({ ...ROW, retest_state: 'maybe', priority: 9, queue: 'x'.repeat(81), assignee_name: '<b>\u0000', retester_name: {},
      test_id: 'not a test', created_at: 'yesterday' })).toMatchObject({ retestState: null, priority: null, queue: null, assigneeName: '<b>',
      retesterName: null, testId: null, createdAt: null });
    for (const bad of [{ ...ROW, ticket_key: 'CS-1; DROP' }, { ...ROW, account_id: 'x' }, { ...ROW, status: 'deleted' }, { ...ROW, updated_at: 'never' },
      null, [], 'CS-0042']) expect(parseSopTicket(bad)).toBeNull();
    expect(parseSopTicket({ ...ROW, account_id: (ROW.account_id as string).toUpperCase() })?.accountId).toBe(ROW.account_id);
  });
  it('refuses a page that is not the shape, and caps a page at 100 rows', () => {
    for (const bad of [null, [], { tickets: {} }, { tickets: [], next_cursor: 5 }, { tickets: [], next_cursor: 'x'.repeat(201) }])
      expect(parseSopTicketPage(bad)).toBeNull();
    const many = Array.from({ length: 150 }, (_, i) => ({ ...ROW, ticket_key: `CS-${i + 1}` }));
    expect(parseSopTicketPage({ tickets: many, next_cursor: null })!.tickets).toHaveLength(100);
  });
});

describe('fetchSopTickets', () => {
  it('follows next_cursor with signed contract bodies and caches 30 s', async () => {
    fetchMock.mockResolvedValueOnce(json({ tickets: [ROW], next_cursor: 'c1' }))
      .mockResolvedValueOnce(json({ tickets: [{ ...ROW, ticket_key: 'CS-0041' }, ROW], next_cursor: null }));
    const now = 1_000_000;
    const list = await fetchSopTickets(ENV, now);
    expect(list?.tickets.map((t) => t.ticketKey)).toEqual(['CS-0042', 'CS-0041']);
    expect(list?.truncated).toBe(false);
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1].body])).toEqual([
      ['https://support.example.test/link/v1/tickets', '{}'], ['https://support.example.test/link/v1/tickets', '{"cursor":"c1"}']]);
    expect(fetchMock.mock.calls[0][1].headers[SIGNATURE_HEADER]).toMatch(/^t=\d+,kid=k[0-9a-f]+,v1=[0-9a-f]{64}$/);
    await fetchSopTickets(ENV, now + TICKETS_CACHE_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('stops after MAX_PAGES and says so', async () => {
    fetchMock.mockImplementation(async () => json({ tickets: [ROW], next_cursor: 'more' }));
    const list = await fetchSopTickets(ENV);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_PAGES);
    expect(list?.truncated).toBe(true);
  });
  it('is null (and cached) when unreachable, refused, malformed or off; logs a code only', async () => {
    const now = 2_000_000;
    fetchMock.mockRejectedValueOnce(new Error('down with secret'));
    expect(await fetchSopTickets(ENV, now)).toBeNull();
    expect(await fetchSopTickets(ENV, now + 1000)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const answer of [json({ error: 'rate_limited' }, 429), json({ error: 'not_found' }, 404), json({ tickets: 'nope' }),
      new Response('not json', { status: 200 })]) {
      resetTicketsCache();
      fetchMock.mockResolvedValueOnce(answer);
      expect(await fetchSopTickets(ENV)).toBeNull();
    }
    resetTicketsCache();
    fetchMock.mockResolvedValueOnce(json({ tickets: [ROW], next_cursor: 'c1' })).mockResolvedValueOnce(json({ error: 'invalid' }, 422));
    expect(await fetchSopTickets(ENV)).toBeNull();
    resetTicketsCache();
    expect(await fetchSopTickets({ ...ENV, SUPPORT_LINK_ENABLED: 'false' })).toBeNull();
    const logged = (console.warn as unknown as ReturnType<typeof vi.fn>).mock.calls.flat().join(' ');
    expect(logged).not.toContain('secret');
    expect(logged).toMatch(/support-link: tickets (unreachable|refused http_\d+)/);
  });
});

describe('team', () => {
  it('drops password, MFA, session and queue material and unknown keys', () => {
    const parsed = parseSopTeamMember({ ...MEMBER, ...HOSTILE, email: MEMBER.email });
    const text = JSON.stringify(parsed);
    for (const k of [...TM.never_keys, 'card 4111', 'customer text']) expect(text).not.toContain(k);
    expect(Object.keys(parsed!)).toHaveLength(13);
  });
  it('nulls bad optional fields, zeroes bad counts and skips a member without ref or name', () => {
    expect(parseSopTeamMember({ ...MEMBER, email: 'not an email', hub_role: 'owner', hub_status: 1, support_role: 'root', tester: 'yes',
      mfa: 'true', open: -1, retest: 1.5, solved_week: '9' })).toMatchObject({ email: null, hubRole: null, hubStatus: null, supportRole: null,
      tester: false, mfa: false, open: 0, retest: 0, solvedWeek: 0 });
    for (const bad of [{ ...MEMBER, ref: 'x' }, { ...MEMBER, name: '' }, { ...MEMBER, name: 'n'.repeat(121) }, null, []])
      expect(parseSopTeamMember(bad)).toBeNull();
    expect(parseSopTeam({ members: {} })).toBeNull();
    expect(parseSopTeam({ members: Array.from({ length: 600 }, () => MEMBER) })!.members).toHaveLength(500);
  });
  it('posts exactly {} signed, caches 30 s, and is null when unreachable or off', async () => {
    fetchMock.mockResolvedValue(json(TM.example_response));
    const now = 3_000_000;
    expect((await fetchSopTeam(ENV, now))?.members).toHaveLength(1);
    expect([fetchMock.mock.calls[0][0], fetchMock.mock.calls[0][1].body]).toEqual(['https://support.example.test/link/v1/team', '{}']);
    await fetchSopTeam(ENV, now + TEAM_CACHE_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resetTeamCache();
    fetchMock.mockRejectedValueOnce(new Error('down'));
    expect(await fetchSopTeam(ENV, now)).toBeNull();
    resetTeamCache();
    fetchMock.mockResolvedValueOnce(json({ error: 'bad_signature' }, 401));
    expect(await fetchSopTeam(ENV)).toBeNull();
    resetTeamCache();
    expect(await fetchSopTeam({})).toBeNull();
  });
});
