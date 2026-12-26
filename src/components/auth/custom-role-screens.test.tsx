// v3.2-b: screens that mix areas, seen by a member with a custom role and by one with a plain role (nothing changes there).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch: h.authFetch }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams('channel=instagram'), usePathname: () => '/',
}));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: { enabled: ['whatsapp', 'instagram'], channels: {} } }) }));
vi.mock('@/components/ui/dropdown-menu', async (original) => ({
  ...(await original<object>()), DropdownMenuItem: ({ children }: { children: ReactNode }) => <div role="menuitem">{children}</div>,
}));

import CommentsPage from '@/app/(dashboard)/instagram/comments/page';
import { AreaLink } from '@/components/auth/area-link';
import { AutomationBasics } from '@/components/automation/automation-basics';
import { Step1ChooseTemplate } from '@/components/broadcasts/step1-choose-template';
import { rowOffers } from '@/components/commerce/orders/order-row-offers';
import { MessageMenuItem } from '@/components/contacts/message-menu-item';
import { InstagramCommentAccounts, type InstagramStatus } from '@/components/instagram/comment-accounts';
import { limitable } from '@/components/settings/inbox/assignment-mode-card';
import { SettingsOverview } from '@/components/settings/settings-overview';
import { loadGeneral } from '@/components/settings/workspace-section';
import { LeadTaskList } from '@/components/tasks/lead-tasks';
import type { LeadTaskDto } from '@/components/tasks/task-form';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { NoAccess } from '@/components/auth/no-access';
import { AuthContext, type AuthContextValue } from '@/hooks/use-auth';
import { useAreaAccess } from '@/hooks/use-area';
import { useFeature } from '@/hooks/use-feature';
import { useWorkspaceTime, WorkspaceTimeZoneProvider } from '@/hooks/use-workspace-time';
import type { MemberAccess } from '@/lib/auth/member-access';
import { areaOfPage } from '@/lib/auth/page-areas';
import type { AccountRole } from '@/lib/auth/roles';
import { allowedActions } from '@/lib/commerce/order-state';
import en from '../../../messages/en.json';

const custom = (levels: MemberAccess['levels'], more: Partial<MemberAccess> = {}): MemberAccess => ({ name: 'Shop', role: 'viewer', levels, ...more });
const render = (access: MemberAccess | null, node: ReactNode, accountRole: AccountRole = access ? 'viewer' : 'admin') => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <AuthContext.Provider value={{ accountId: 'a', accountRole, access, loading: false, profileLoading: false, defaultCurrency: 'INR' } as AuthContextValue}>{node}</AuthContext.Provider>
  </NextIntlClientProvider>,
);
const CLOSED = 'Your role has no access to this part. Ask the workspace owner.';

beforeEach(() => h.authFetch.mockReset());

it('time zone: comes with the role, so a role without chats does not fall back to India time', () => {
  const Zone = () => { const { timeZone, loaded } = useWorkspaceTime(); return <>{`${timeZone} ${loaded}`}</>; };
  const zone = (access: MemberAccess | null) => render(access, <WorkspaceTimeZoneProvider><Zone /></WorkspaceTimeZoneProvider>);
  expect(zone(custom({ chats: null }, { timeZone: 'Europe/Madrid' }))).toBe('Europe/Madrid true');
  expect(zone(null)).toBe('Asia/Kolkata false');
});

it('general: reads the workspace without the inbox settings when chats is closed', async () => {
  h.authFetch.mockImplementation(async (url: string) => (url === '/api/account/workspace' ? Response.json({ can_edit: true }) : Response.json({ settings: { timezone: 'UTC' } })));
  expect(await loadGeneral(false)).toEqual([{ can_edit: true }, null]);
  expect(h.authFetch.mock.calls.map(([url]) => url)).toEqual(['/api/account/workspace']);
  expect((await loadGeneral(true))[1]).toEqual({ settings: { timezone: 'UTC' } });
});

it('Instagram: says so where the channels area is closed, and saves on the account only with its level', () => {
  const role = custom({ automation: 'admin', channels: null });
  expect(render(role, <CommentsPage />)).toContain(CLOSED);
  expect(render(role, <AutomationBasics />)).toContain(CLOSED);
  for (const page of [<CommentsPage key="c" />, <AutomationBasics key="b" />]) expect(render(null, page)).not.toContain(CLOSED);
  const status = { enabled: true, accounts: [{ id: 'i', username: 'shop', status: 'connected', missingScopes: { comments: ['x'] } }] } as unknown as InstagramStatus;
  const accounts = (canEditChannel?: boolean) => render(null, <InstagramCommentAccounts status={status} failed={false} canEdit canEditChannel={canEditChannel} onRetry={() => {}} />);
  expect(accounts(false)).not.toContain('href=');
  expect(accounts()).toContain('href=');
});

it('message on a contact follows the chats level', () => {
  const item = <MessageMenuItem contactId="c" />;
  expect(render(custom({ contacts: 'admin', chats: 'viewer' }), item)).toBe('');
  expect(render(custom({ contacts: 'viewer', chats: 'agent' }), item)).toContain('menuitem');
  expect(render(null, item, 'agent')).toContain('menuitem');
  expect(render(null, item, 'viewer')).toBe('');
});

it('features taken away by hand lose their button; a plain role never does', () => {
  const Can = () => <>{String(useFeature('contacts.export'))}</>;
  expect(render(custom({ contacts: 'admin' }, { features: [] }), <Can />)).toBe('false');
  expect(render(custom({ contacts: 'admin' }, { features: ['contacts.export'] }), <Can />)).toBe('true');
  // Not known (my-access could not be read): the level decides, as the server will.
  expect(render(custom({ contacts: 'viewer' }), <Can />)).toBe('true');
  expect(render(null, <Can />)).toBe('true');

  const paid = { status: 'paid', source: 'chat', items: [], priced_at: 'x', conversation_id: 'c' } as never;
  const who = { canAct: true, canAdmin: true };
  expect(allowedActions(paid, who)).toContain('cancel_and_refund');
  expect(allowedActions(paid, { ...who, canRefund: false })).not.toContain('cancel_and_refund');
  expect(rowOffers(paid, who).menu).toContain('refund');
  expect(rowOffers(paid, { ...who, canRefund: false }).menu).not.toContain('refund');
});

const task = (over: Partial<LeadTaskDto>): LeadTaskDto => ({
  id: 't', kind: 'manual', title: 'Call', note: null, status: 'open', due_at: null, remind_at: null, assigned_to: null, created_by: 'me',
  contact_id: null, contact_name: null, deal_id: null, deal_title: null, conversation_id: null, appointment_id: null, ...over,
});
it('a task of a booking is ticked off only with the appointments level', () => {
  const list = (access: MemberAccess | null, over = {}) => render(access, <LeadTaskList tasks={[task(over)]} canWrite onEdit={() => {}} />, 'agent');
  const booking = { appointment_id: 'b' };
  expect(list(custom({ tasks: 'agent', appointments: 'viewer' }), booking)).not.toContain('Mark done');
  expect(list(custom({ tasks: 'agent', appointments: 'viewer' }))).toContain('Mark done');
  expect(list(custom({ tasks: 'agent', appointments: 'agent' }, { features: ['appointments.manage'] }), booking)).toContain('Mark done');
  expect(list(custom({ tasks: 'agent', appointments: 'agent' }, { features: [] }), booking)).not.toContain('Mark done');
  expect(list(null, booking)).toContain('Mark done');
});

it('links to a closed area are text, or gone when they are only an action', () => {
  const role = custom({ chats: null, shop: 'admin' });
  const name = <AreaLink href="/inbox?c=1" className="font-medium text-primary hover:underline">Asha</AreaLink>;
  expect(render(role, name)).toBe('<span class="font-medium">Asha</span>');
  expect(render(role, <AreaLink hide href="/inbox?c=1">Open chat</AreaLink>)).toBe('');
  expect(render(null, name)).toBe('<a class="font-medium text-primary hover:underline" href="/inbox?c=1">Asha</a>');
  expect(render(role, <GroupedListRow title="Order" href="/commerce/orders/1" />)).toContain('href=');
  expect(render(role, <GroupedListRow title="Chat" href="/inbox?c=1" />)).not.toMatch(/href=|chevron/);
});

it('a campaign without the templates area says so', () => {
  const step = <Step1ChooseTemplate selectedTemplate={null} onSelect={() => {}} onNext={() => {}} onBack={() => {}} />;
  expect(render(custom({ campaigns: 'agent', templates: null }), step)).toContain(CLOSED);
  // The way back to the kind of campaign stays.
  expect(render(custom({ campaigns: 'agent', templates: null }), step)).toMatch(/<button[^>]*>Back<\/button>/);
  expect(render(null, step)).not.toContain(CLOSED);
});

it('Home is closed only for a role with nothing but Plan & billing', () => {
  const Home = () => <>{String(useAreaAccess().isOpen('/dashboard'))}</>;
  expect(render(custom({ billing: 'admin', chats: null, shop: null }), <Home />)).toBe('false');
  expect(render(custom({ billing: 'admin', chats: null, shop: 'viewer' }), <Home />)).toBe('true');
  expect(render(custom({ billing: null, chats: null, shop: null }), <Home />)).toBe('true');
  // The levels could not be read: Home stays.
  expect(render(custom({ chats: 'viewer' }, { name: null }), <Home />)).toBe('true');
  expect(render(null, <Home />)).toBe('true');
});

it('the closed page has a heading, and Currency belongs to settings', () => {
  expect(render(null, <NoAccess />)).toMatch(/<h1[^>]*>You do not have access to this page/);
  expect(render(null, <NoAccess heading="h2" />)).toContain('<h2');
  expect(areaOfPage('/settings?tab=deals')).toBe('settings');
});

it('a long role name is cut, and stays readable as a hint', () => {
  const name = 'Marketing and customer care, evenings and weekends only';
  const html = render(custom({}, { name }), <ConfirmProvider><SettingsOverview onSelect={() => {}} /></ConfirmProvider>);
  expect(html).toContain(`<span class="truncate" title="${name}">${name}</span>`);
  expect(html).toContain('max-w-[45%]');
  expect(render(null, <ConfirmProvider><SettingsOverview onSelect={() => {}} /></ConfirmProvider>)).not.toContain('max-w-[45%]');
});

it('only the owner sets the chat limit of a member whose role is based on admin', () => {
  const members = [{ user_id: 'plain', role: 'agent' }, { user_id: 'based', role: 'agent', custom_role: { id: 'r', name: 'x', base_role: 'admin' } }, { user_id: 'v', role: 'viewer' }] as Parameters<typeof limitable>[0];
  expect(limitable(members, 'admin').map((m) => m.user_id)).toEqual(['plain']);
  expect(limitable(members, 'owner').map((m) => m.user_id)).toEqual(['plain', 'based']);
});

