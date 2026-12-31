// A03 (195, 196, 207, 216): the logic of the list and menu screens. Without `findTools` the inbox is as before.
import React, { Fragment, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, channels } = vi.hoisted(() => ({ authFetch: vi.fn(), channels: { data: null as Record<string, unknown> | null } }));
vi.mock('@/lib/auth/client', () => ({ authFetch }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'acc', user: { id: 'me' } }) }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => channels }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams() }));

import en from '../../../messages/en.json';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { DEFAULT_INBOX_FILTERS, type SavedFilter } from '@/lib/inbox/saved-filters';
import { LAYOUT_CARDS, type InboxLayout } from '@/lib/inbox/inbox-layout';
import { SNIPPET_END, SNIPPET_START } from '@/lib/inbox/search-snippet';
import { moveCard } from './arrange-inbox-dialog';
import { ConversationList } from './conversation-list';
import { InboxFolderRail } from './inbox-folder-rail';
import { OrderedCards } from './ordered-cards';
import { groupedViews, VIEW_ERROR_CODES } from './saved-filters/saved-filters-menu';
import { groupViews, viewActions, viewFolders } from './saved-filters/view-groups';
import { InboxSearch } from './search/inbox-search';
import { RecordResults } from './search/record-results';
import { fetchRecords, type RecordSearchState } from './search/use-record-search';
import { inboxLayoutKey, inboxLayoutSnapshot, inboxStart, loadInboxLayout, resetInboxLayoutForTests, saveInboxLayout } from './use-inbox-layout';
import { parseOpenCounts } from './use-open-counts';

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const html = (node: ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={() => {}}><ConfirmProvider>{node}</ConfirmProvider></NextIntlClientProvider>);
const view = (id: string, over: Partial<SavedFilter> = {}): SavedFilter =>
  ({ id, name: id, filters: DEFAULT_INBOX_FILTERS, position: 0, created_at: '2027-01-01T00:00:00Z', shared: false, folder: null, is_default: false, mine: true, can_edit: true, ...over });
const VIEW_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const layout = (over: Partial<InboxLayout> = {}): InboxLayout => ({ hidden_sections: [], card_order: [], start: 'default', start_view_id: null, shortcuts: false, ...over });

beforeEach(() => {
  authFetch.mockReset();
  channels.data = null;
  resetInboxLayoutForTests();
});

describe('groups of saved views', () => {
  it('own ones, the team\'s, then folders by name, whatever the case', () => {
    const views = [view('a'), view('b', { shared: true }), view('c', { folder: 'VIP' }), view('d', { folder: 'Late', shared: true }), view('e', { folder: 'vip' })];
    expect(groupViews(views).map((g) => [g.kind, g.folder, g.views.map((v) => v.id).join('')])).toEqual([['mine', null, 'a'], ['team', null, 'b'], ['folder', 'Late', 'd'], ['folder', 'VIP', 'ce']]);
    expect(viewFolders(views)).toEqual(['Late', 'VIP']);
  });
  it('has headings only with something beside the own list, and one plain list without the switch', () => {
    const t = (key: string) => key;
    expect(groupedViews([view('a')], true, t).map((g) => g.title)).toEqual([undefined]);
    expect(groupedViews([view('a'), view('b', { shared: true }), view('c', { folder: 'VIP' })], true, t).map((g) => g.title)).toEqual(['onlyMe', 'team', 'VIP']);
    expect(groupedViews([view('b', { shared: true }), view('c', { folder: 'VIP' })], false, t)).toMatchObject([{ title: undefined, views: [{ id: 'b' }, { id: 'c' }] }]);
  });
});

describe('what a member may do with a view', () => {
  const agent = { canShare: true, canSetDefault: false }, admin = { canShare: true, canSetDefault: true }, viewer = { canShare: false, canSetDefault: false };
  it('a new one: shared by agents, never the default at once', () => {
    expect(viewActions(null, agent)).toEqual({ edit: true, share: true, pickTeam: true, setDefault: false, remove: false });
    expect(viewActions(null, viewer).share).toBe(false);
  });
  it('a maker who became a viewer still unshares and deletes', () => {
    expect(viewActions(view('a', { shared: true, can_edit: false }), viewer)).toEqual({ edit: false, share: true, pickTeam: false, setDefault: false, remove: true });
  });
  it('someone else\'s: an agent only copies; an admin renames, deletes and sets the default, and cannot make it private', () => {
    const other = view('a', { shared: true, mine: false, can_edit: false });
    expect(viewActions(other, agent)).toMatchObject({ edit: false, share: false, setDefault: false, remove: false });
    expect(viewActions({ ...other, can_edit: true }, admin)).toMatchObject({ edit: true, share: false, setDefault: true, remove: true });
  });
  it('the team default is closed to its own maker, unless an admin', () => {
    expect(viewActions(view('a', { shared: true, is_default: true, can_edit: false }), agent)).toMatchObject({ edit: false, share: false, remove: false });
    expect(viewActions(view('a', { shared: true, is_default: true }), admin)).toMatchObject({ edit: true, share: true, remove: true });
  });
  it('has a text for each refusal of the server', () => {
    expect(Object.keys(en.FindTools.views.errors).sort()).toEqual([...VIEW_ERROR_CODES].sort());
  });
});

describe('what the inbox opens on', () => {
  const views = [view('a'), view(VIEW_ID), view('team', { shared: true, is_default: true })];
  it('the member\'s choice, else the team default, else all chats', () => {
    expect(inboxStart(null, [])).toEqual({ kind: 'all' });
    expect(inboxStart(null, views)).toMatchObject({ kind: 'view', view: { id: 'team' } });
    expect(inboxStart(layout({ start: 'all' }), views)).toEqual({ kind: 'all' });
    expect(inboxStart(layout({ start: 'mine' }), views)).toEqual({ kind: 'mine' });
    expect(inboxStart(layout({ start: 'view', start_view_id: VIEW_ID }), views)).toMatchObject({ view: { id: VIEW_ID } });
  });
  it('a chosen view that is gone counts as the default', () => {
    expect(inboxStart(layout({ start: 'view', start_view_id: VIEW_ID }), [views[2]])).toMatchObject({ view: { id: 'team' } });
    expect(inboxStart(layout({ start: 'view', start_view_id: VIEW_ID }), [views[0]])).toEqual({ kind: 'all' });
  });
});

describe('the stored layout', () => {
  const key = inboxLayoutKey('acc', 'me');
  it('is read once, and a save keeps the parts it was not given', async () => {
    authFetch.mockResolvedValueOnce(answer({ layout: layout({ shortcuts: true, hidden_sections: ['tags'] }) }));
    await Promise.all([loadInboxLayout(key), loadInboxLayout(key)]);
    await loadInboxLayout(key);
    expect(authFetch).toHaveBeenCalledTimes(1);
    authFetch.mockImplementationOnce(async (_url: string, init: { body: string }) => answer(JSON.parse(init.body)));
    expect(await saveInboxLayout(key, { start: 'mine' })).toBe(true);
    expect(JSON.parse(authFetch.mock.calls[1][1].body)).toEqual({ layout: layout({ shortcuts: true, hidden_sections: ['tags'], start: 'mine' }) });
    expect(inboxLayoutSnapshot(key)?.layout?.start).toBe('mine');
    expect(inboxLayoutSnapshot(inboxLayoutKey('other', 'me'))).toBeNull();
  });
  it('is not written over when it could not be read, and stays as it was after a refused save', async () => {
    authFetch.mockResolvedValue(answer({}, 500));
    expect(await saveInboxLayout(key, { start: 'mine' })).toBe(false);
    expect(authFetch.mock.calls.every(([, init]) => init.method === undefined)).toBe(true);
    expect(inboxLayoutSnapshot(key)?.state).toBe('failed');
    authFetch.mockResolvedValueOnce(answer({ layout: null }));
    await loadInboxLayout(key);
    expect(await saveInboxLayout(key, { start: 'mine' })).toBe(false);
    expect(inboxLayoutSnapshot(key)).toMatchObject({ layout: null, state: 'loaded' });
  });
  it('a slow read never undoes a save', async () => {
    authFetch.mockResolvedValueOnce(answer({ layout: null }));
    await loadInboxLayout(key);
    let late!: (r: Response) => void;
    authFetch.mockReturnValueOnce(new Promise<Response>((r) => (late = r)));
    const reading = loadInboxLayout(key, true);
    authFetch.mockResolvedValueOnce(answer({ layout: layout({ start: 'mine' }) }));
    const saving = saveInboxLayout(key, { start: 'mine' });
    late(answer({ layout: layout({ start: 'all' }) }));
    await Promise.all([reading, saving]);
    expect(inboxLayoutSnapshot(key)?.layout?.start).toBe('mine');
  });
});

describe('the cards beside the chat', () => {
  it('move one place, not past an end', () => {
    expect(moveCard(['tags', 'notes', 'crm'], 'notes', -1)).toEqual(['notes', 'tags', 'crm']);
    expect(moveCard(['tags', 'notes', 'crm'], 'crm', 1)).toEqual(['tags', 'notes', 'crm']);
  });
  it('the elements themselves move; one that is not shown leaves no hole, an unknown one goes last', () => {
    const cards = (order: readonly string[]) => renderToStaticMarkup(
      <OrderedCards order={order}><p key="new">new</p><Fragment key="tags"><i /><b>tags</b></Fragment>{false && <p key="tasks" />}<p key="notes">notes</p><p key="crm">crm</p></OrderedCards>);
    expect(cards(['crm', 'tasks', 'tags', 'notes'])).toBe('<p>crm</p><i></i><b>tags</b><p>notes</p><p>new</p>');
    expect(cards(LAYOUT_CARDS)).toBe('<i></i><b>tags</b><p>notes</p><p>crm</p><p>new</p>');
  });
});

describe('the list and the rail', () => {
  const list = () => html(<ConversationList activeConversationId={null} onSelect={() => {}} conversations={[]} onConversationsLoaded={() => {}}
    onConversationsAppended={() => {}} onConversationsChanged={() => {}} />);
  it('offers to arrange the inbox only with the switch', () => {
    expect(list()).not.toContain('data-arrange-open');
    channels.data = { enabled: ['whatsapp'], channels: {}, findTools: true };
    expect(list()).toContain('data-arrange-open');
  });
  it('the rail names each folder once, and has no foot button without the switch', () => {
    const item = (key: string, group?: string) => ({ key, label: key, selected: false, group, onOptions: () => {}, optionsLabel: `Options for view ${key}` });
    const rail = (arrange?: { label: string; onOpen: () => void }) => html(<InboxFolderRail label="Folders" collapsed={false} onCollapsedChange={() => {}} collapseLabel="c" expandLabel="e" arrange={arrange}
      sections={[{ key: 'views', title: 'Views', defaultFolded: false, items: [item('a', 'Whole team'), item('b', 'VIP'), item('c', 'VIP')] }]} />);
    expect(rail().match(/data-rail-group-title/g)).toHaveLength(2);
    expect(rail()).toContain('aria-label="Options for view a"');
    expect(rail()).not.toContain('data-arrange-open');
    expect(rail({ label: 'Arrange inbox', onOpen: () => {} })).toContain('aria-label="Arrange inbox"');
  });
});

describe('open chats of each member', () => {
  it('reads the answer and leaves out what is malformed', () => {
    expect([...parseOpenCounts({ members: [{ user_id: 'a', open: 12, limit: 20 }, { user_id: 'b', open: 0, limit: null }, { open: 1 }, null] })])
      .toEqual([['a', { open: 12, limit: 20 }], ['b', { open: 0, limit: null }]]);
    expect(parseOpenCounts({ error: 'no' }).size).toBe(0);
  });
});

describe('people, notes and tickets in the search', () => {
  const signal = new AbortController().signal;
  it('each refusal has its own line; nothing to search for is no hit', async () => {
    const failure = async (status: number) => { authFetch.mockResolvedValueOnce(answer({}, status)); return fetchRecords('a b', signal); };
    expect(await failure(503)).toEqual({ ok: false, failure: 'timeout' });
    expect(await failure(429)).toEqual({ ok: false, failure: 'rate_limited' });
    expect(await failure(500)).toEqual({ ok: false, failure: 'error' });
    expect(await failure(400)).toEqual({ ok: true, result: { people: [], notes: [], tickets: [] } });
    expect(authFetch.mock.calls[0][0]).toBe('/api/inbox/search/records?q=a+b');
    vi.stubGlobal('navigator', { onLine: false });
    authFetch.mockRejectedValueOnce(new TypeError('failed'));
    expect(await fetchRecords('x', signal)).toEqual({ ok: false, failure: 'offline' });
    vi.unstubAllGlobals();
    const typedOver = new AbortController();
    typedOver.abort();
    authFetch.mockRejectedValueOnce(new DOMException('gone', 'AbortError'));
    await expect(fetchRecords('x', typedOver.signal)).rejects.toThrow();
  });
  const show = (search: RecordSearchState) => html(<RecordResults search={search} onOpen={() => {}} />);
  it('shows the groups that have hits, the snippet as text', () => {
    const page = show({ status: 'ready', result: {
      people: [{ contact_id: 'p', conversation_id: 'c1', channel: 'whatsapp', contact_name: '+971500000000', phone: '+971500000000', email: 'asha@example.test', username: null }],
      notes: [{ note_id: 'n', kind: 'chat', conversation_id: 'c2', contact_name: 'Asha', snippet: `<b>call ${SNIPPET_START}back${SNIPPET_END}`, created_at: null }], tickets: [],
    } });
    expect(page).toContain('People');
    expect(page).toContain('asha@example.test');
    expect(page.match(/\+971500000000/g)).toHaveLength(1);
    expect(page).toContain('&lt;b&gt;call ');
    expect(page).toMatch(/<mark[^>]*>back<\/mark>/);
    expect(page).not.toContain('Tickets');
    const ticket = show({ status: 'ready', result: { people: [], notes: [], tickets: [{ ticket_id: 't', number: 1204, subject: 'Late order', status: 'open', conversation_id: 'c3', contact_name: null }] } });
    expect(ticket).toContain('#1204');
    expect(ticket).toContain('Unknown contact');
  });
  it('a failure is one line with Retry; idle is nothing', () => {
    expect(show({ status: 'failed', failure: 'timeout', retry: () => {} })).toContain(en.FindTools.search.failed.timeout);
    expect(show({ status: 'idle' })).toBe('');
  });
  it('the search window names them only with the switch', () => {
    expect(html(<InboxSearch onOpen={() => {}} />)).not.toContain(en.FindTools.search.hint);
    expect(html(<InboxSearch onOpen={() => {}} onOpenChat={() => {}} />)).toContain(en.FindTools.search.hint);
  });
});
