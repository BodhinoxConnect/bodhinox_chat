// A03 part 2 (233, 235, 236, 202): the settings screens. With the switch off nothing is drawn or asked; on, what they send and
// say. No DOM: a component is run as a function (src/test/hook-runner.ts) and what it drew is read (src/test/drawn.ts).
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  authFetch: vi.fn(), success: vi.fn(), error: vi.fn(), draft: { current: null as null | { dirty: boolean; save: () => Promise<unknown>; discard: () => void } },
  name: { data: null as unknown, failed: false, wanted: null as unknown }, reload: vi.fn(), saveName: vi.fn(), forget: vi.fn(),
}));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => ({
  ...(await original<typeof import('next-intl')>()),
  useTranslations: (ns: string) => Object.assign((key: string, values?: Record<string, unknown>) => `${ns}.${key}${values ? `:${Object.values(values).join()}` : ''}`,
    { rich: (key: string) => `${ns}.${key}` }),
}));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'acc', accountRole: 'owner', account: { name: 'Shop' }, user: { id: 'u' } }) }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ limited: true }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/hooks/use-customer-name', () => ({
  useCustomerName: (wanted: boolean) => { h.name.wanted = wanted; return { data: h.name.data, failed: h.name.failed, key: h.name.data ? 'acc:u' : null, reload: h.reload }; },
  saveCustomerName: h.saveName, forgetCustomerName: h.forget,
}));
vi.mock('./settings-draft', () => ({ useSettingsDraft: (_id: string, draft: never) => { h.draft.current = draft; } }));

import { elements, find, text, type Drawn } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { CustomerNameGroup } from './customer-name-group';
import { AgentNameCard } from './inbox/agent-name-card';
import { AssignmentModeCard, RouteToOwnerGroup } from './inbox/assignment-mode-card';
import { InviteMemberDialog } from './invite-member-dialog';
import { NotificationPreferences } from './notification-preferences';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const by = (drawn: Drawn[], id: string) => drawn.find((e) => e.props.id === id);
const calls = (method: string) => h.authFetch.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === method);
const body = (method: string, at = 0) => JSON.parse(calls(method)[at][1].body);
const inbox = { timezone: 'Asia/Kolkata', auto_assign_mode: 'off', auto_assign_method: 'round_robin', agent_visibility: 'assigned', close_reason_mode: 'ask' };

beforeEach(() => {
  for (const fn of [h.authFetch, h.success, h.error, h.saveName, h.forget, h.reload]) fn.mockReset();
  h.name.data = null;
  h.name.failed = false;
  h.draft.current = null;
});

describe('new chats to the contact\'s owner (233)', () => {
  const group = (view: ReturnType<typeof mount>) => {
    const drawn = elements(view.result()).find((e) => e.type === RouteToOwnerGroup)!;
    return { props: drawn.props as unknown as Parameters<typeof RouteToOwnerGroup>[0], inside: elements(RouteToOwnerGroup(drawn.props as never)) };
  };
  const open = async (extra: object, canEdit = true) => {
    h.authFetch.mockImplementation(async (_url: string, init?: RequestInit) =>
      json({ settings: { ...inbox, route_to_contact_owner: false, ...(init?.method === 'PUT' ? { route_to_contact_owner: true } : {}) }, ...extra }));
    const view = mount(() => AssignmentModeCard({ canEdit }));
    await view.settle();
    return view;
  };

  it('draws nothing while the server does not offer it', async () => {
    expect(group(await open({})).inside).toEqual([]);
  });

  it('saves only its own key, on the settings read again, and can be read but not changed by other members', async () => {
    const view = await open({ team_tools_available: true });
    const { props, inside } = group(view);
    expect(by(inside, 'route-to-contact-owner')!.props).toMatchObject({ checked: false, disabled: false });
    props.onChange(true);
    view.rerender();
    group(view).props.onChange(true); // still saving
    await view.settle();
    expect(calls('PUT')).toHaveLength(1);
    expect(body('PUT')).toEqual({ timezone: 'Asia/Kolkata', route_to_contact_owner: true });
    expect(group(view).props.on).toBe(true);
    expect(group(await open({ team_tools_available: true }, false)).props.disabled).toBe(true);
  });

  it('stays as it was when the save is refused', async () => {
    const view = await open({ team_tools_available: true });
    h.authFetch.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'PUT' ? json({ code: 'invalid_route_to_contact_owner' }, 400) : json({ settings: inbox })));
    group(view).props.onChange(true);
    await view.settle();
    expect(group(view).props.on).toBe(false);
    expect(h.error).toHaveBeenCalledWith('inboxSettings.assignment.saveFailed');
  });
});

describe('the agent name switch (235)', () => {
  const open = async (extra: object) => {
    h.authFetch.mockImplementation(async (_url: string, init?: RequestInit) => json({ settings: { ...inbox, show_agent_name: init?.method === 'PUT' }, ...extra }));
    const view = mount(() => AgentNameCard({ canEdit: true }));
    await view.settle();
    return view;
  };
  const toggle = (view: ReturnType<typeof mount>) => by(elements(view.result()), 'show-agent-name');

  it('draws nothing while the server does not offer it', async () => {
    expect((await open({})).result()).toBeNull();
  });
  it('saves at once, and the name is asked for again', async () => {
    const view = await open({ team_tools_available: true });
    (toggle(view)!.props.onCheckedChange as (on: boolean) => void)(true);
    await view.settle();
    expect(body('PUT')).toEqual({ timezone: 'Asia/Kolkata', show_agent_name: true });
    expect(toggle(view)!.props.checked).toBe(true);
    expect(h.forget).toHaveBeenCalledTimes(1);
  });
  it('goes back when it was not saved', async () => {
    const view = await open({ team_tools_available: true });
    h.authFetch.mockResolvedValue(json({ code: 'forbidden' }, 403));
    (toggle(view)!.props.onCheckedChange as (on: boolean) => void)(true);
    await view.settle();
    expect(toggle(view)!.props.checked).toBe(false);
    expect(h.error).toHaveBeenCalledWith('inboxSettings.error');
  });
});

describe('the member\'s own name for customers (235)', () => {
  const field = (view: ReturnType<typeof mount>) => by(elements(view.result()), 'profile-customer-name')!;
  const type = (view: ReturnType<typeof mount>, value: string) => {
    (field(view).props.onChange as (e: unknown) => void)({ target: { value } });
    view.rerender();
  };
  const data = { customer_name: 'Asha', fallback_name: 'Ashwini', shown: false, sent_name: null, text_limit: 4096 };

  it('draws nothing until the server knows a name, so also while the switch is off', () => {
    expect(mount(() => CustomerNameGroup()).result()).toBeNull();
    expect(h.draft.current!.dirty).toBe(false);
  });
  it('says so when the name could not be read, and tries again', () => {
    h.name.failed = true;
    const drawn = elements(mount(() => CustomerNameGroup()).result());
    expect(by(drawn, 'profile-customer-name')).toBeUndefined();
    (find(drawn, 'InlineError')!.props.onRetry as () => void)();
    expect(h.reload).toHaveBeenCalledTimes(1);
  });
  it('shows the stored name, the fallback, and that names are not shown now', () => {
    h.name.data = data;
    const view = mount(() => CustomerNameGroup());
    expect(field(view).props).toMatchObject({ value: 'Asha', placeholder: 'Ashwini', 'aria-describedby': 'profile-customer-name-hint' });
    expect(text(by(elements(view.result()), 'profile-customer-name-hint')!.props.children)).toContain('customerNameOff');
  });
  it('refuses a name the server would refuse without asking it, and says why at the field', async () => {
    vi.stubGlobal('document', { getElementById: () => null });
    h.name.data = data;
    const view = mount(() => CustomerNameGroup());
    type(view, 'Asha 24');
    expect(await h.draft.current!.save()).toBe(false);
    view.rerender();
    expect(h.saveName).not.toHaveBeenCalled();
    expect(field(view).props).toMatchObject({ 'aria-invalid': true, 'aria-describedby': 'profile-customer-name-error' });
    expect(find(elements(view.result()), 'SettingsRow')!.props.error).toBe('Settings.profile.customerNameInvalid:40');
    vi.unstubAllGlobals();
  });
  it('saves with Enter and with the bar; empty means the fallback', async () => {
    h.name.data = data;
    h.saveName.mockResolvedValue({});
    const view = mount(() => CustomerNameGroup());
    type(view, ' Asha R. ');
    const prevent = vi.fn();
    (field(view).props.onKeyDown as (e: unknown) => void)({ key: 'Enter', nativeEvent: {}, preventDefault: prevent });
    await view.settle();
    expect(prevent).toHaveBeenCalled();
    expect(h.saveName).toHaveBeenLastCalledWith('acc:u', 'Asha R.');
    type(view, '');
    await h.draft.current!.save();
    expect(h.saveName).toHaveBeenLastCalledWith('acc:u', '');
  });
  it('shows the name the server kept, not the one typed', async () => {
    h.name.data = data;
    h.saveName.mockImplementation(async () => { h.name.data = { ...data, customer_name: 'S. Kumar' }; });
    const view = mount(() => CustomerNameGroup());
    type(view, 'S.  Kumar');
    expect(await h.draft.current!.save()).toBe(true);
    view.rerender();
    expect(field(view).props.value).toBe('S. Kumar');
    expect(h.draft.current!.dirty).toBe(false);
  });
});

describe('the alert for an assigned chat (236)', () => {
  const pref = (event: string, in_app = true) => ({ event, in_app, email: false, push: false });
  const open = async (extra: object, events: ReturnType<typeof pref>[]) => {
    h.authFetch.mockImplementation(async (url: string) => (url === '/api/notifications/preferences' ? json({
      preferences: events, email_available: true, push_available: true, quiet_hours: { enabled: false, start: '22:00', end: '07:00', time_zone: 'UTC', allow_mentions: true }, ...extra,
    }) : json({}, 404)));
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    const view = mount(() => NotificationPreferences({}));
    await view.settle();
    vi.unstubAllGlobals();
    return elements(view.result());
  };
  const switches = (drawn: Drawn[], event: string) => drawn.filter((e) => String(e.props['aria-label']).endsWith(`NotificationEvents.${event}.label`)).map((e) => e.props);

  it('shows its in-app switch on and fixed, and lets email and push change', async () => {
    const drawn = await open({ in_app_fixed: ['conversation_assigned'] }, [pref('assigned_message'), pref('conversation_assigned', false)]);
    const [inApp, email, push] = switches(drawn, 'conversation_assigned');
    expect(inApp).toMatchObject({ checked: true, disabled: true, 'aria-describedby': 'in-app-fixed-conversation_assigned' });
    expect(text(by(drawn, 'in-app-fixed-conversation_assigned')!.props.children)).toBe('NotificationPreferences.inAppAlways');
    expect([email.disabled, push.disabled, email.checked]).toEqual([false, false, false]);
    expect(switches(drawn, 'assigned_message').map((p) => p.disabled)).toEqual([false, false, false]);
  });
  it('fixes nothing while the answer names no fixed event', async () => {
    const drawn = await open({}, [pref('assigned_message', false)]);
    expect(switches(drawn, 'assigned_message')[0]).toMatchObject({ checked: false, disabled: false });
    expect(drawn.some((e) => String(e.props.id).startsWith('in-app-fixed'))).toBe(false);
  });
});

describe('an invite by email (202)', () => {
  const open = (emailAvailable?: boolean) => mount(() => InviteMemberDialog({ open: true, onOpenChange: vi.fn(), onCreated: vi.fn(), emailAvailable }));
  const drawn = (view: ReturnType<typeof mount>) => elements(view.result());
  const type = (view: ReturnType<typeof mount>, value: string) => {
    (by(drawn(view), 'invite-email')!.props.onChange as (e: unknown) => void)({ target: { value } });
    view.rerender();
  };
  const create = async (view: ReturnType<typeof mount>) => {
    (drawn(view).find((e) => e.props.children === 'Settings.invite.generateLink')!.props.onClick as () => void)();
    await view.settle();
  };
  const made = (email?: object) => json({ url: 'https://app.test/join/x', expiresInDays: 7, ...(email ? { email } : {}) }, 201);
  const result = (view: ReturnType<typeof mount>) => drawn(view).find((e) => 'data-invite-email' in e.props)?.props;

  it('has no field, and sends as before, while the server does not offer it', async () => {
    h.authFetch.mockImplementation(async () => made());
    const view = open();
    expect(by(drawn(view), 'invite-email')).toBeUndefined();
    await create(view);
    expect(body('POST')).toEqual({ role: 'agent', expiresInDays: 7 });
    expect(result(view)).toBeUndefined();
  });
  it('sends one address and says that the email went out', async () => {
    h.authFetch.mockImplementation(async () => made({ sent: true }));
    const view = open(true);
    type(view, ' ravi@example.com ');
    await create(view);
    expect(body('POST')).toMatchObject({ send_to_email: 'ravi@example.com' });
    expect(result(view)).toMatchObject({ role: 'status', 'data-invite-email': 'sent' });
  });
  it.each([['failed', 'emailNotSent'], ['unavailable', 'emailNotSent'], ['limit', 'emailLimit']])('keeps the link and says so when the email was not sent (%s)', async (code, key) => {
    h.authFetch.mockImplementation(async () => made({ sent: false, code }));
    const view = open(true);
    type(view, 'ravi@example.com');
    await create(view);
    expect(result(view)).toMatchObject({ role: 'alert', children: `Settings.invite.${key}` });
    expect(drawn(view).some((e) => e.props.value === 'https://app.test/join/x')).toBe(true);
  });
  it('keeps the form at a wrong address; typing clears the error', async () => {
    h.authFetch.mockImplementation(async () => json({ error: 'x', code: 'invalid_email' }, 400));
    const view = open(true);
    type(view, 'ravi@');
    await create(view);
    expect(by(drawn(view), 'invite-email')!.props).toMatchObject({ value: 'ravi@', 'aria-invalid': true, 'aria-describedby': 'invite-email-error' });
    expect(h.error).not.toHaveBeenCalled();
    type(view, 'ravi@example.com');
    expect(by(drawn(view), 'invite-email-error')).toBeUndefined();
  });
  it('forgets the last invite and its address at Done', async () => {
    h.authFetch.mockImplementation(async () => made({ sent: true }));
    const view = open(true);
    type(view, 'ravi@example.com');
    await create(view);
    (drawn(view).find((e) => e.props.children === 'Settings.invite.done')!.props.onClick as () => void)();
    view.rerender();
    expect(result(view)).toBeUndefined();
    expect(by(drawn(view), 'invite-email')!.props.value).toBe('');
  });
  it.each<[string, () => Response | null, number]>([
    ['made', () => made({ sent: true }), 1], ['refused', () => json({ error: 'x', code: 'invalid_email' }, 400), 0], ['failed', () => json({ error: 'x' }, 500), 0], ['lost', () => null, 0],
  ])('an answer that comes after the window was closed changes nothing in the next one (%s)', async (_name, response, created) => {
    let answer: (value: Response) => void = () => {}, lose: (error: Error) => void = () => {};
    h.authFetch.mockImplementation(() => new Promise((resolve, reject) => { answer = resolve; lose = reject; }));
    const onCreated = vi.fn();
    const view = mount(() => InviteMemberDialog({ open: true, onOpenChange: vi.fn(), onCreated, emailAvailable: true }));
    type(view, 'ravi@example.com');
    await create(view);
    (drawn(view).find((e) => e.props.children === 'Settings.invite.cancel')!.props.onClick as () => void)();
    view.rerender();
    type(view, 'asha@example.com');
    const late = response();
    if (late) answer(late); else lose(new Error('offline'));
    await view.settle();
    expect(result(view)).toBeUndefined();
    expect(drawn(view).some((e) => e.props.value === 'https://app.test/join/x')).toBe(false);
    expect(by(drawn(view), 'invite-email')!.props).toMatchObject({ value: 'asha@example.com', 'aria-invalid': undefined });
    expect(h.error).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledTimes(created);
  });
  it('a late answer does not end the waiting of the next invite', async () => {
    const answers: ((value: Response) => void)[] = [];
    h.authFetch.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    const view = open(true);
    const button = () => drawn(view).find((e) => e.name === 'Button' && e.props.disabled !== undefined)!.props;
    await create(view);
    (drawn(view).find((e) => e.props.children === 'Settings.invite.cancel')!.props.onClick as () => void)();
    view.rerender();
    expect(button().disabled).toBe(false);
    await create(view);
    answers[0](made());
    await view.settle();
    expect(button().disabled).toBe(true);
    answers[1](made());
    await view.settle();
    expect(drawn(view).some((e) => e.props.value === 'https://app.test/join/x')).toBe(true);
  });
  it('asks for no address when the field stays empty', async () => {
    h.authFetch.mockImplementation(async () => made());
    const view = open(true);
    await create(view);
    expect(body('POST')).not.toHaveProperty('send_to_email');
  });
});

it('is drawn with real texts too', async () => {
  // The texts themselves are checked by src/i18n; here only that the group renders in a page.
  const html = renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={{}}><RouteToOwnerGroup on available disabled={false} onChange={() => {}} /></NextIntlClientProvider>);
  expect(html).toContain('aria-checked="true"');
});
