import { describe, expect, it } from 'vitest';
import { LIST_V2_PARAMS, hasV2ListParams, isArchived, listOrder, listQueryParams, listSession, matchesInboxFilter, parseInboxFilter, parseListQuery, withoutSnoozed } from './inbox-filters';
const now = Date.parse('2026-10-24T12:00:00Z');
const conversation = {
  status: 'open' as const,
  unread_count: 0,
  last_customer_message_at: '2026-10-23T13:00:00Z',
  last_reply_at: null,
};
describe('operational inbox queues', () => {
  it('requires a newer customer message than a real reply', () => {
    expect(matchesInboxFilter(conversation, 'waiting', now)).toBe(true);
    expect(
      matchesInboxFilter(
        { ...conversation, last_reply_at: '2026-10-24T11:00:00Z' },
        'waiting',
        now
      )
    ).toBe(false);
    expect(
      matchesInboxFilter({ ...conversation, status: 'closed' }, 'waiting', now)
    ).toBe(false);
  });
  it('only expires waiting chats within a live two hour window', () => {
    expect(matchesInboxFilter(conversation, 'expiring-soon', now)).toBe(true);
    expect(
      matchesInboxFilter(conversation, 'expiring-soon', now + 3600000)
    ).toBe(false);
    expect(
      matchesInboxFilter(
        { ...conversation, last_customer_message_at: '2026-10-24T11:00:00Z' },
        'expiring-soon',
        now
      )
    ).toBe(false);
  });
  it('unassigned excludes closed chats and validates URL values', () => {
    expect(matchesInboxFilter(conversation, 'unassigned', now)).toBe(true);
    expect(
      matchesInboxFilter(
        { ...conversation, assigned_agent_id: 'agent' },
        'unassigned',
        now
      )
    ).toBe(false);
    expect(parseInboxFilter('bogus')).toBe('all');
  });
});

describe('Open includes legacy pending rows', () => {
  it('matches open and pending, never closed, and maps an old ?filter=pending link to Open', () => {
    expect(matchesInboxFilter(conversation, 'open', now)).toBe(true);
    expect(matchesInboxFilter({ ...conversation, status: 'pending' }, 'open', now)).toBe(true);
    expect(matchesInboxFilter({ ...conversation, status: 'closed' }, 'open', now)).toBe(false);
    expect(matchesInboxFilter({ ...conversation, status: 'pending' }, 'closed', now)).toBe(false);
    expect(parseInboxFilter('pending')).toBe('open');
    expect(parseInboxFilter('open')).toBe('open');
    expect(parseInboxFilter('closed')).toBe('closed');
  });
});

describe('my-team filter', () => {
  const base = { status: 'open' as const, unread_count: 0, last_customer_message_at: undefined };
  it('matches conversations assigned to a teammate only', () => {
    const team = new Set(['a', 'b']);
    expect(parseInboxFilter('my-team')).toBe('my-team');
    expect(matchesInboxFilter({ ...base, assigned_agent_id: 'a' }, 'my-team', 0, team)).toBe(true);
    expect(matchesInboxFilter({ ...base, assigned_agent_id: 'c' }, 'my-team', 0, team)).toBe(false);
    expect(matchesInboxFilter({ ...base, assigned_agent_id: undefined }, 'my-team', 0, team)).toBe(false);
    expect(matchesInboxFilter({ ...base, assigned_agent_id: 'a' }, 'my-team', 0)).toBe(false);
  });
});

describe('the Failed folder', () => {
  it('is a known filter and matches only the conversations whose last outbound message failed', () => {
    expect(parseInboxFilter('failed')).toBe('failed');
    const failedIds = new Set(['c1']);
    expect(matchesInboxFilter({ ...conversation, id: 'c1' }, 'failed', now, undefined, { failedIds })).toBe(true);
    expect(matchesInboxFilter({ ...conversation, id: 'c2' }, 'failed', now, undefined, { failedIds })).toBe(false);
    // Before the list loads nothing matches.
    expect(matchesInboxFilter({ ...conversation, id: 'c1' }, 'failed', now)).toBe(false);
  });
});

describe('the Instagram account list filter (?ig_account=)', () => {
  const ACCOUNT = 'AAAAAAAA-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  it('reads a valid id (lower-cased), none, and ignores junk', () => {
    expect(parseListQuery(new URLSearchParams({ ig_account: ACCOUNT })).instagramAccountId).toBe(ACCOUNT.toLowerCase());
    expect(parseListQuery(new URLSearchParams({ ig_account: 'none' })).instagramAccountId).toBe('none');
    for (const junk of ['abc', "x' OR 1=1", '', 'NONE'])
      expect(parseListQuery(new URLSearchParams({ ig_account: junk })).instagramAccountId).toBeNull();
    expect(parseListQuery(new URLSearchParams()).instagramAccountId).toBeNull();
  });
  it('round-trips through the URL and is left out when unset', () => {
    const base = parseListQuery(new URLSearchParams());
    expect(listQueryParams(base).has('ig_account')).toBe(false);
    const query = { ...base, scope: 'instagram' as const, instagramAccountId: ACCOUNT.toLowerCase() };
    expect(parseListQuery(listQueryParams(query))).toEqual(query);
    // Beside a number filter (the All view): both are kept.
    const both = { ...base, numberId: 'none', instagramAccountId: 'none' };
    expect(parseListQuery(listQueryParams(both))).toEqual(both);
  });
});

describe('website chat list filter (v1.2-w3)', () => {
  it('accepts channel=webchat only while the switch is on; never as a scope', () => {
    const params = new URLSearchParams({ channel: 'webchat' });
    expect(parseListQuery(params).channel).toBeNull();
    expect(parseListQuery(params, { webchat: false }).channel).toBeNull();
    expect(parseListQuery(params, { webchat: true }).channel).toBe('webchat');
    expect(parseListQuery(new URLSearchParams({ channel: 'instagram' }), { webchat: true }).channel).toBe('instagram');
    expect(parseListQuery(new URLSearchParams({ scope: 'webchat' }), { webchat: true }).scope).toBe('all');
  });
});

describe('Facebook Page list filter (v2.3-f)', () => {
  const PAGE = 'AAAAAAAA-1111-4111-8111-111111111111';
  it('round-trips, narrows the list, and ignores junk', () => {
    const base = parseListQuery(new URLSearchParams());
    expect(base).not.toHaveProperty('messengerPageId');
    expect(parseListQuery(new URLSearchParams({ messenger_page: "x' OR 1=1" }))).toEqual(base);
    const query = { ...base, channel: 'messenger' as const, messengerPageId: PAGE.toLowerCase() };
    expect(parseListQuery(listQueryParams(query), { messenger: true })).toEqual(query);
    expect(listSession(query, false)).toBe('all');
  });
  it('is kept while Messenger is switched off, so it never widens to other channels', () => {
    expect(parseListQuery(new URLSearchParams({ channel: 'messenger', messenger_page: PAGE }))).toMatchObject({ channel: null, messengerPageId: PAGE.toLowerCase() });
  });
});

describe('Spam view (spam-a)', () => {
  const spam = { ...conversation, unread_count: 1, spam_at: '2026-10-24T11:00:00Z' };
  it('holds a spam chat and nothing else does', () => {
    for (const filter of ['all', 'open', 'unread', 'unassigned', 'waiting'] as const)
      expect(matchesInboxFilter(spam, filter, now, undefined, { spamOn: true }), filter).toBe(false);
    expect(matchesInboxFilter(spam, 'spam', now, undefined, { spamOn: true })).toBe(true);
    expect(matchesInboxFilter(conversation, 'spam', now, undefined, { spamOn: true })).toBe(false);
  });
  it('means nothing while the switch is off', () => {
    for (const filter of ['all', 'open', 'unread', 'closed', 'unassigned', 'waiting'] as const)
      expect(matchesInboxFilter(spam, filter, now), filter).toBe(matchesInboxFilter({ ...spam, spam_at: null }, filter, now));
    expect(matchesInboxFilter(spam, 'spam', now)).toBe(false);
  });
});

describe('From ads view (ie-d)', () => {
  it('is a known filter and holds only chats with an ad referral, never a spam chat', () => {
    expect(parseInboxFilter('from-ads')).toBe('from-ads');
    const ad = { ...conversation, ad_referral_at: '2026-10-24T11:00:00Z' };
    expect(matchesInboxFilter(ad, 'from-ads', now)).toBe(true);
    expect(matchesInboxFilter(conversation, 'from-ads', now)).toBe(false);
    expect(matchesInboxFilter({ ...ad, spam_at: '2026-10-24T11:00:00Z' }, 'from-ads', now, undefined, { spamOn: true })).toBe(false);
  });
});

describe('Archived view (v3.0-a)', () => {
  const at = (hour: number) => `2026-10-24T${String(hour).padStart(2, '0')}:00:00Z`;
  const closed = { ...conversation, id: 'c1', status: 'closed' as const, unread_count: 1, resolved_at: at(8) };
  const archived = { ...closed, archived_at: at(9) };
  it('counts a chat as archived only while it is resolved and was not resolved again since', () => {
    expect(isArchived(closed)).toBe(false);
    expect(isArchived({ ...archived, status: 'open' })).toBe(false);
    expect(isArchived({ ...archived, archived_at: at(7) })).toBe(false);
    expect(isArchived({ ...archived, archived_at: at(8) })).toBe(true);
    expect(isArchived(archived)).toBe(true);
    expect(isArchived({ ...archived, resolved_at: null })).toBe(true);
  });
  it('holds an archived chat and no other view does', () => {
    const folders = { archiveOn: true, labelsByConversation: new Map([['c1', new Set(['11111111-1111-4111-8111-111111111111'])]]) };
    for (const filter of ['all', 'closed', 'unread', 'lifecycle-resolved', 'label-11111111-1111-4111-8111-111111111111'] as const) {
      expect(matchesInboxFilter(archived, filter, now, undefined, folders), filter).toBe(false);
      expect(matchesInboxFilter(closed, filter, now, undefined, folders), filter).toBe(true);
    }
    expect(matchesInboxFilter(archived, 'archived', now, undefined, folders)).toBe(true);
    expect(matchesInboxFilter(closed, 'archived', now, undefined, folders)).toBe(false);
  });
  it('means nothing while the switch is off, and never holds a spam chat', () => {
    expect(matchesInboxFilter(archived, 'all', now)).toBe(true);
    expect(matchesInboxFilter(archived, 'archived', now)).toBe(false);
    expect(matchesInboxFilter({ ...archived, spam_at: at(9) }, 'archived', now, undefined, { spamOn: true, archiveOn: true })).toBe(false);
  });
  it('is a known filter', () => {
    expect(parseInboxFilter('archived')).toBe('archived');
  });
});

describe('list filters v2 (v3.0-b)', () => {
  const ID = 'AAAAAAAA-aaaa-4aaa-8aaa-aaaaaaaaaaaa', id = ID.toLowerCase();
  const parse = (params: Record<string, string>, filtersV2 = true) => parseListQuery(new URLSearchParams(params), { filtersV2 });
  const NONE = { lastFrom: null, lastTo: null, campaign: null, customField: null, lastReplyBy: null };
  const FULL = { lm_from: '2027-01-01', lm_to: '2027-01-31', campaign: 'any', cf: ID, cf_op: 'contains', cf_v: ' Pune ', last_by: 'team' };

  it('reads nothing new unless the caller passes the switch', () => {
    expect(parse(FULL, false)).toMatchObject(NONE);
    expect(parseListQuery(new URLSearchParams(FULL))).toMatchObject(NONE);
    expect(parse({})).toMatchObject(NONE);
  });
  it('reads real calendar days, and swaps a reversed range', () => {
    expect(parse({ lm_from: '2028-02-29', lm_to: '2028-03-01' })).toMatchObject({ lastFrom: '2028-02-29', lastTo: '2028-03-01' });
    for (const junk of ['2027-02-30', '27-1-1', '0000-01-01', "2027-01-01'; DROP TABLE x", '2027-01-01T00:00:00Z', ''])
      expect(parse({ lm_from: junk }).lastFrom, junk).toBeNull();
    expect(parse({ lm_from: '2027-03-07', lm_to: '2027-03-01' })).toMatchObject({ lastFrom: '2027-03-01', lastTo: '2027-03-07' });
    expect(parse({ lm_to: '2027-03-01' })).toMatchObject({ lastFrom: null, lastTo: '2027-03-01' });
  });
  it('reads any campaign or one id, and who replied last', () => {
    expect(parse({ campaign: 'any' }).campaign).toBe('any');
    expect(parse({ campaign: ID }).campaign).toBe(id);
    expect(parse({ campaign: 'all' }).campaign).toBeNull();
    expect(parse({ last_by: 'customer' }).lastReplyBy).toBe('customer');
    expect(parse({ last_by: 'bot' }).lastReplyBy).toBeNull();
  });
  it('reads one custom field condition', () => {
    expect(parse({ cf: ID, cf_v: ' Pune ' }).customField).toEqual({ id, op: 'is', value: 'Pune' });
    expect(parse({ cf: ID, cf_op: 'nope', cf_v: 'x' }).customField).toEqual({ id, op: 'is', value: 'x' });
    expect(parse({ cf: ID, cf_op: 'set', cf_v: 'x' }).customField).toEqual({ id, op: 'set', value: '' });
    expect(parse({ cf: ID, cf_op: 'contains', cf_v: '  ' }).customField).toBeNull();
    expect(parse({ cf: ID }).customField).toBeNull();
    expect(parse({ cf: 'city', cf_v: 'x' }).customField).toBeNull();
    expect(parse({ cf: ID, cf_v: 'x'.repeat(300) }).customField?.value).toHaveLength(200);
  });
  it('round-trips, and writes no new key for a query without them', () => {
    for (const params of [FULL, { cf: ID, cf_op: 'set' }, { cf: ID, cf_v: 'a&b=c' }, {}] as Record<string, string>[]) {
      const query = parse(params);
      expect(parseListQuery(listQueryParams(query), { filtersV2: true })).toEqual(query);
    }
    expect(listQueryParams(parse({ filter: 'open', q: 'hi', session: 'active' })).toString()).toBe('filter=open&q=hi&session=active');
  });
  it('knows a query that carries one of them', () => {
    for (const name of LIST_V2_PARAMS) expect(hasV2ListParams(new URLSearchParams({ [name]: 'x' })), name).toBe(true);
    expect(hasV2ListParams(new URLSearchParams('filter=blocked'))).toBe(true);
    expect(hasV2ListParams(new URLSearchParams('filter=open&q=campaign&tags=x&session=active'))).toBe(false);
  });
  it('Blocked follows the contact', () => {
    expect(parseInboxFilter('blocked')).toBe('blocked');
    expect(matchesInboxFilter({ ...conversation, contact_blocked: true }, 'blocked', now)).toBe(true);
    expect(matchesInboxFilter({ ...conversation, contact_blocked: true }, 'all', now)).toBe(true);
    expect(matchesInboxFilter(conversation, 'blocked', now)).toBe(false);
  });
});

describe("the member's snoozed chats in the list", () => {
  const chats = [{ id: 'asleep' }, { id: 'awake' }, { id: 'reminded' }];
  const reminders = [
    { conversation_id: 'asleep', kind: 'snooze', remind_at: '2026-10-25T12:00:00Z' },
    { conversation_id: 'awake', kind: 'snooze', remind_at: '2026-10-24T11:00:00Z' },
    { conversation_id: 'reminded', kind: 'reminder', remind_at: '2026-10-25T12:00:00Z' },
  ];
  const listed = (filter: string, activeId?: string) => withoutSnoozed(chats, filter, reminders, now, activeId).map((c) => c.id);
  it('stay in Archived and Reminders, as the server counts them', () => {
    expect(listed('archived')).toEqual(['asleep', 'awake', 'reminded']);
    expect(listed('reminders')).toEqual(['asleep', 'awake', 'reminded']);
  });
  it('leave every other view until they wake, except the open chat', () => {
    for (const filter of ['all', 'closed', 'favourites', 'spam']) expect(listed(filter)).toEqual(['awake', 'reminded']);
    expect(listed('all', 'asleep')).toEqual(['asleep', 'awake', 'reminded']);
  });
});

describe('All chats leaves out the older ones only while nothing narrows the list', () => {
  const all = parseListQuery(new URLSearchParams());
  const id = '11111111-1111-4111-8111-111111111111';
  it('asks for the open windows in plain All, whatever the channel', () => {
    expect(listSession(all, false)).toBe('current');
    expect(listSession({ ...all, scope: 'instagram', channel: 'whatsapp' }, false)).toBe('current');
  });
  it.each<[string, Partial<typeof all>]>([
    ['a folder', { filter: 'open' }], ['a number', { numberId: id }], ['no number', { numberId: 'none' }],
    ['an Instagram account', { instagramAccountId: id }], ['a teammate', { agent: { memberId: id, mode: 'handled' } }],
    ['a tag', { tagIds: [id] }], ['a company', { company: 'Acme' }], ['consent', { consent: 'none' }], ['a search', { search: 'asha' }],
    ['a first day', { lastFrom: '2026-12-01' }], ['a last day', { lastTo: '2026-12-01' }], ['a campaign', { campaign: 'any' }],
    ['a custom field', { customField: { id, op: 'is', value: 'x' } }], ['who replied last', { lastReplyBy: 'agent' as never }],
  ])('looks through every chat with %s', (_, picked) => {
    expect(listSession({ ...all, ...picked }, false)).toBe('all');
  });
  it('looks through every chat in a saved view, and keeps a session that was picked', () => {
    expect(listSession({ ...all, channel: 'whatsapp' }, true)).toBe('all');
    for (const session of ['active', 'expired'] as const) expect(listSession({ ...all, session, tagIds: [id] }, true)).toBe(session);
  });
});

describe('A01 list sort', () => {
  it('is read only while the chat tools are on, and newest is the default', () => {
    const parse = (value: string, chatTools = true) => parseListQuery(new URLSearchParams(value), { chatTools });
    for (const sort of ['oldest', 'waiting', 'open'] as const) {
      expect(parse(`sort=${sort}`).sort).toBe(sort);
      expect(listOrder(parse(`sort=${sort}&session=active`))).toBe(sort);
      expect(listQueryParams(parse(`sort=${sort}`)).toString()).toBe(`sort=${sort}`);
      expect(parse(`sort=${sort}`, false)).not.toHaveProperty('sort');
    }
    for (const value of ['', 'sort=newest', 'sort=random']) expect(parse(value)).not.toHaveProperty('sort');
    expect([listOrder(parse('')), listOrder(parse('session=active'))]).toEqual(['recent', 'window']);
  });
});
