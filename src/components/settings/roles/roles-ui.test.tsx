// Settings › Roles (v3.2-b): the editor, the list and the member menu.
// No DOM here: a component is called as a function, its state lives in its own cells by call order, each effect runs once.
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cells: [] as unknown[],
  next: 0,
  ran: new Set<string>(),
  role: 'owner',
  answers: {} as Record<string, () => Response>,
  calls: [] as { url: string; method: string; body: unknown }[],
  asked: [] as { title: string; body?: unknown }[],
  yes: true,
  warnings: [] as [string, { action: { label: string; onClick: () => void } }][],
  errors: [] as string[],
  pushed: [] as string[],
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const cell = (initial: unknown) => {
    const cells = h.cells, i = h.next++;
    if (!(i in cells)) cells[i] = typeof initial === 'function' ? initial() : initial;
    return [cells, i] as const;
  };
  const useState = (initial: unknown) => {
    const [cells, i] = cell(initial);
    return [cells[i], (value: unknown) => { cells[i] = typeof value === 'function' ? value(cells[i]) : value; }];
  };
  const useRef = (initial: unknown) => { const [cells, i] = cell({ current: initial }); return cells[i]; };
  const useEffect = (run: () => void) => {
    if (h.ran.has(run.toString())) return;
    h.ran.add(run.toString());
    run();
  };
  const useCallback = (fn: unknown) => fn;
  const hooks = { useCallback, useEffect, useRef, useState };
  return { ...actual, default: { ...actual, ...hooks }, ...hooks };
});
vi.mock('next-intl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-intl')>();
  const messages = (await import('@app-messages')).default as Record<string, unknown>;
  return {
    ...actual,
    useTranslations: (namespace: string) => actual.createTranslator({ locale: 'en', messages, namespace } as never),
    useFormatter: () => actual.createFormatter({ locale: 'en' }),
  };
});
vi.mock('sonner', () => ({ toast: {
  success: vi.fn(), error: (text: string) => { h.errors.push(text); }, warning: (...args: never) => { h.warnings.push(args); },
} }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: (to: string) => { h.pushed.push(to); } }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async (options: { title: string; body?: unknown }) => { h.asked.push(options); return h.yes; } }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'me' }, accountId: 'a', accountRole: h.role, canManageMembers: true }) }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ formatWith: (iso: string) => iso }) }));
vi.mock('@/hooks/use-presence', () => ({ usePresence: () => ({ getPresence: () => 'offline', getRow: () => null, now: 0 }) }));
vi.mock('@/lib/presence-manual', () => ({ refreshManualAway: vi.fn(), useStatusV2Available: () => false }));
vi.mock('@/components/settings/numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [] }) }));
vi.mock('@/components/instagram/use-instagram-accounts', () => ({ useInstagramAccounts: () => [] }));
vi.mock('@/components/messenger/use-messenger-pages', () => ({ useMessengerPages: () => [] }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    h.calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : undefined });
    return h.answers[`${method} ${url}`]?.() ?? Response.json({ error: 'not found' }, { status: 404 });
  },
}));

import { FEATURE_PERMISSIONS } from '@/lib/auth/permissions';
import { AREAS } from '@/lib/auth/route-areas';
import { elements, find, labelled, text, type Drawn } from '@/test/drawn';
import { MembersTab } from '../members-tab';
import { TeamSection } from '../team-section';
import { RoleEditor } from './role-editor';
import type { PermissionsView, RoleView } from './role-model';
import { RolesSection } from './roles-section';
import { useCustomRolesOn } from './use-custom-roles-on';

const stores = new Map<unknown, unknown[]>();
function draw(type: unknown, props: object = {}): Drawn[] {
  if (!stores.has(type)) stores.set(type, []);
  h.cells = stores.get(type)!;
  h.next = 0;
  return elements((type as (p: object) => ReactNode)(props));
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const permissions = Object.entries(FEATURE_PERMISSIONS).map(([key, minimum_role]) => ({ key, minimum_role }));
const all = Object.fromEntries(permissions.map(({ key }) => [key, true]));
const view: PermissionsView = {
  permissions, roles: ['viewer', 'agent', 'admin', 'owner'], matrix: { viewer: all, agent: all, admin: all, owner: all }, editable_roles: ['agent', 'viewer'],
};
const role = (over: Partial<RoleView> = {}): RoleView => ({
  id: 'r1', name: 'Sales', base_role: 'agent', access: Object.fromEntries(AREAS.map((area) => [area, 'agent'])) as RoleView['access'],
  restricted: [], members: 3, updated_at: '2026-12-26T10:00:00.123456Z', can_edit: true, ...over,
});

beforeEach(() => {
  stores.clear();
  h.ran.clear();
  Object.assign(h, { role: 'owner', answers: {}, calls: [], asked: [], yes: true, warnings: [], errors: [], pushed: [] });
  vi.stubGlobal('document', { getElementById: () => null });
  vi.stubGlobal('window', { setTimeout: () => 0 });
});

describe('the role editor', () => {
  const props = (over: object = {}) => ({
    start: role(), role: role(), view, limit: 20, isOwner: true, onClose: vi.fn(), onSaved: vi.fn(), onStale: vi.fn(), ...over,
  });
  const values = (drawn: Drawn[], label: string) => (find(drawn, 'SegmentedControl', labelled(label))?.props.options as { value: string }[]).map((o) => o.value);
  const pick = (drawn: Drawn[], label: string, value: string) => (find(drawn, 'SegmentedControl', labelled(label))!.props.onValueChange as (v: string) => void)(value);
  const submit = async (drawn: Drawn[]) => { await (find(drawn, 'form')!.props.onSubmit as () => Promise<void>)(); };
  const refusal = (drawn: Drawn[]) => text(find(drawn, 'p', (p) => p.role === 'alert')?.props.children);
  const typeName = (drawn: Drawn[], value: string) => (find(drawn, 'Input')!.props.onChange as (e: object) => void)({ target: { value } });

  it('does not offer a level or a feature above the base role, and lowers what was chosen when the base role goes down', () => {
    const p = props({ role: undefined, start: { name: '', base_role: 'admin', access: { contacts: 'admin' }, restricted: [] } });
    expect(values(draw(RoleEditor, p), 'Access to Contacts')).toEqual(['none', 'viewer', 'agent', 'admin']);
    expect(find(draw(RoleEditor, p), 'Switch', labelled('Export contacts'))!.props).toMatchObject({ checked: true, disabled: false });
    pick(draw(RoleEditor, p), 'Base role', 'agent');
    const drawn = draw(RoleEditor, p);
    expect(values(drawn, 'Access to Contacts')).toEqual(['none', 'viewer', 'agent']);
    expect(find(drawn, 'SegmentedControl', labelled('Access to Contacts'))!.props.value).toBe('agent');
    expect(find(drawn, 'Switch', labelled('Export contacts'))).toBeUndefined();
  });

  it('offers the Admin base role to the owner only, and no other base role once the role exists', () => {
    const fresh = { role: undefined, start: { name: '', base_role: 'agent' as const, access: {}, restricted: [] } };
    expect(values(draw(RoleEditor, props(fresh)), 'Base role')).toEqual(['viewer', 'agent', 'admin']);
    expect(values(draw(RoleEditor, props({ ...fresh, isOwner: false })), 'Base role')).toEqual(['viewer', 'agent']);
    stores.clear();
    expect(find(draw(RoleEditor, props()), 'SegmentedControl', labelled('Base role'))).toBeUndefined();
  });

  it('asks once before the members lose something, and not again after a refusal; the refusal keeps what was typed', async () => {
    const p = props();
    h.answers['PUT /api/account/roles/r1'] = () => Response.json({ error: { message: 'taken', code: 'name_taken' } }, { status: 409 });
    pick(draw(RoleEditor, p), 'Access to Contacts', 'none');
    pick(draw(RoleEditor, p), 'Access to Chats', 'none');
    pick(draw(RoleEditor, p), 'Access to Ads', 'viewer');
    typeName(draw(RoleEditor, p), 'Support');
    await submit(draw(RoleEditor, p));
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0].title).toBe('Change the role “Sales”?');
    expect(text(h.asked[0].body)).toBe('3 members lose access to Chats and Contacts at once.3 members can do less in Ads at once.');

    const refused = draw(RoleEditor, p);
    expect(refusal(refused)).toBe('Another role has this name. Choose a different one.');
    expect(find(refused, 'Input')!.props).toMatchObject({ value: 'Support', 'aria-invalid': true, 'aria-describedby': 'role-error' });
    expect(find(refused, 'SegmentedControl', labelled('Access to Contacts'))!.props.value).toBe('none');
    expect(p.onSaved).not.toHaveBeenCalled();

    const saved = role({ name: 'Helpers' });
    h.answers['PUT /api/account/roles/r1'] = () => Response.json({ role: saved });
    typeName(refused, 'Helpers');
    await submit(draw(RoleEditor, p));
    expect(h.asked).toHaveLength(1);
    expect(p.onSaved).toHaveBeenCalledWith(saved);
    expect(h.calls.at(-1)!.body).toMatchObject({ name: 'Helpers', access: { contacts: 'none', chats: 'none', ads: 'viewer', shop: 'agent' } });
  });

  it('sends nothing when the person says no, and does not ask for a role without members', async () => {
    h.yes = false;
    const p = props();
    pick(draw(RoleEditor, p), 'Access to Ads', 'none');
    await submit(draw(RoleEditor, p));
    expect(h.asked).toHaveLength(1);
    expect(h.calls).toEqual([]);

    stores.clear();
    h.asked = [];
    h.answers['PUT /api/account/roles/r1'] = () => Response.json({ role: role() });
    const empty = props({ role: role({ members: 0 }) });
    pick(draw(RoleEditor, empty), 'Access to Ads', 'none');
    await submit(draw(RoleEditor, empty));
    expect(h.asked).toEqual([]);
    expect(empty.onSaved).toHaveBeenCalled();
  });

  it('makes a role that was deleted meanwhile again as a new one', async () => {
    const p = props();
    h.answers['PUT /api/account/roles/r1'] = () => Response.json({ error: { message: 'x', code: 'role_not_found' } }, { status: 404 });
    h.answers['POST /api/account/roles'] = () => Response.json({ role: role({ id: 'r2' }) }, { status: 201 });
    typeName(draw(RoleEditor, p), 'Sales team');
    await submit(draw(RoleEditor, p));
    expect(refusal(draw(RoleEditor, p))).toBe('Someone deleted this role. Save again to make it as a new role.');
    expect(p.onStale).toHaveBeenCalled();
    await submit(draw(RoleEditor, p));
    expect(h.calls.at(-1)).toMatchObject({ method: 'POST', body: { name: 'Sales team', base_role: 'agent' } });
    expect(h.calls.at(-1)!.body).not.toHaveProperty('expected_updated_at');
  });

  it('sends when the role was opened, and says so when someone changed it since', async () => {
    const p = props({ role: role({ members: 0 }) });
    h.answers['PUT /api/account/roles/r1'] = () => Response.json({ error: { message: 'x', code: 'role_changed' } }, { status: 409 });
    typeName(draw(RoleEditor, p), 'Sales team');
    await submit(draw(RoleEditor, p));
    expect(h.calls.at(-1)!.body).toMatchObject({ name: 'Sales team', expected_updated_at: '2026-12-26T10:00:00.123456Z' });
    expect(refusal(draw(RoleEditor, p))).toBe('This role was changed after you opened it. Close it and open it again, then make your change.');
    expect(find(draw(RoleEditor, p), 'Input')!.props.value).toBe('Sales team');
    expect(p.onStale).toHaveBeenCalled();
    expect(p.onSaved).not.toHaveBeenCalled();
  });

  it('refuses an empty name and chats without contacts itself, and says when a role opens no page', async () => {
    const p = props({ role: undefined, start: { name: '', base_role: 'agent', access: {}, restricted: [] } });
    await submit(draw(RoleEditor, p));
    expect(refusal(draw(RoleEditor, p))).toBe('Enter a name.');
    typeName(draw(RoleEditor, p), 'Nobody');
    pick(draw(RoleEditor, p), 'Access to Contacts', 'none');
    await submit(draw(RoleEditor, p));
    expect(refusal(draw(RoleEditor, p))).toBe('A role with chats needs at least View on Contacts.');
    expect(h.calls).toEqual([]);
    expect(find(draw(RoleEditor, p), 'p', (x) => x.role === 'status')).toBeUndefined();
    stores.clear();
    const none = props({ role: undefined, start: { ...p.start, access: Object.fromEntries(AREAS.map((area) => [area, 'none'])) } });
    expect(text(find(draw(RoleEditor, none), 'p', (x) => x.role === 'status')!.props.children)).toBe('This role opens no page. You can still save it.');
  });

  it('names what a mixed change gives and takes away', async () => {
    const start = role({ base_role: 'admin', access: { ...role().access, contacts: 'viewer' }, restricted: ['commerce.checkout'] });
    const p = props({ start, role: start });
    h.yes = false;
    pick(draw(RoleEditor, p), 'Access to Contacts', 'admin');
    (find(draw(RoleEditor, p), 'Switch', labelled('Export contacts'))!.props.onCheckedChange as (on: boolean) => void)(false);
    (find(draw(RoleEditor, p), 'Switch', labelled('Send storefront links'))!.props.onCheckedChange as (on: boolean) => void)(true);
    await submit(draw(RoleEditor, p));
    expect(text(h.asked[0].body)).toBe('3 members can do more in Contacts at once.3 members get these features at once: Send storefront links.');
    (find(draw(RoleEditor, p), 'Switch', labelled('Send storefront links'))!.props.onCheckedChange as (on: boolean) => void)(false);
    pick(draw(RoleEditor, p), 'Access to Shop', 'viewer');
    await submit(draw(RoleEditor, p));
    expect(text(h.asked[1].body)).toBe('3 members can do less in Shop at once.3 members can do more in Contacts at once.'
      + 'A feature you turned off by hand comes back if you raise its area again later.');
  });

  it('sends one request for a double click on Save', async () => {
    const p = props({ role: undefined, start: { name: 'Sales', base_role: 'agent', access: {}, restricted: [] } });
    h.answers['POST /api/account/roles'] = () => Response.json({ role: role() }, { status: 201 });
    const drawn = draw(RoleEditor, p);
    await Promise.all([submit(drawn), submit(drawn)]);
    expect(h.calls).toHaveLength(1);
    expect(p.onSaved).toHaveBeenCalledTimes(1);
  });

  it('can save again after a failure without an answer', async () => {
    const p = props({ role: undefined, start: { name: 'Sales', base_role: 'agent', access: {}, restricted: [] } });
    h.answers['POST /api/account/roles'] = () => { throw new Error('offline'); };
    await submit(draw(RoleEditor, p));
    expect(refusal(draw(RoleEditor, p))).toBe('Could not save the change. Try again.');
    h.answers['POST /api/account/roles'] = () => Response.json({ role: role() }, { status: 201 });
    await submit(draw(RoleEditor, p));
    expect(p.onSaved).toHaveBeenCalledTimes(1);
  });

  it('shows a feature the workspace turned off for the base role as off', () => {
    const p = props({ view: { ...view, matrix: { ...view.matrix, agent: { ...all, 'campaigns.send': false } } } });
    expect(find(draw(RoleEditor, p), 'Switch', labelled('Send and schedule campaigns'))!.props).toMatchObject({ checked: false, disabled: true });
  });
});

describe('the roles list', () => {
  const billing = { key: 'billing_admin', base_role: 'admin', access: role().access, restricted: [], can_create: true };
  const show = async (roles: RoleView[], canCreate = true, limit = 20) => {
    h.answers['GET /api/account/roles'] = () => Response.json({ roles, limit, templates: [{ ...billing, can_create: canCreate }] });
    h.answers['GET /api/account/permissions'] = () => Response.json(view);
    h.answers['GET /api/account/members'] = () => Response.json({ members: [
      { role: 'owner', custom_role: null }, { role: 'agent', custom_role: { id: 'r1' } }, { role: 'agent', custom_role: null }] });
    draw(RolesSection);
    await settle();
    return draw(RolesSection);
  };
  const actions = (drawn: Drawn[], name: string) => find(drawn, 'SettingsMoreMenu', (p) => p.label === `More actions for ${name}`)?.props.actions as
    { label: string; disabled: boolean; onSelect: () => void }[] | undefined;

  it('counts a member with a custom role under it, not under the built-in role, and says why a role in use stays', async () => {
    const drawn = await show([role({ members: 1 }), role({ id: 'r2', name: 'Spare', members: 0 })]);
    const rows = drawn.filter((e) => e.name === 'li').map((e) => text(e.props.children));
    expect(rows.slice(0, 4).map((row) => /(No members|\d+ members?)$/.exec(row)?.[0])).toEqual(['1 member', 'No members', '1 member', 'No members']);
    expect(rows[4]).toContain('Based on Agent · 1 member');
    expect(actions(drawn, 'Sales')!.at(-1)).toMatchObject({ label: 'Delete: 1 member still has this role', disabled: true });
    expect(actions(drawn, 'Spare')!.at(-1)).toMatchObject({ label: 'Delete', disabled: false });
  });

  it('gives an admin no way into a role based on admin', async () => {
    h.role = 'admin';
    const drawn = await show([role({ name: 'Billing', base_role: 'admin', can_edit: false }), role({ id: 'r2', name: 'Spare' })], false);
    expect(actions(drawn, 'Billing')).toBeUndefined();
    expect(find(drawn, 'button', (p) => p.id === 'role-r1')).toBeUndefined();
    expect(find(drawn, 'button', (p) => p.id === 'role-r2')).toBeDefined();
    expect(find(drawn, 'Button', (p) => p.id === 'roles-billing')).toBeUndefined();
    (find(drawn, 'Button', (p) => p.id === 'roles-new')!.props.onClick as () => void)();
    expect(find(draw(RolesSection), 'RoleEditor')!.props.isOwner).toBe(false);
  });

  it('opens the ready-made billing admin and a copy as new roles, and stops at the limit', async () => {
    const drawn = await show([role()]);
    (find(drawn, 'Button', (p) => p.id === 'roles-billing')!.props.onClick as () => void)();
    expect(find(draw(RolesSection), 'RoleEditor')!.props).toMatchObject({ role: undefined, start: { name: 'Billing admin', base_role: 'admin' } });
    actions(drawn, 'Sales')!.find((a) => a.label === 'Copy')!.onSelect();
    expect(find(draw(RolesSection), 'RoleEditor')!.props).toMatchObject({ role: undefined, start: { name: 'Sales (copy)', base_role: 'agent' } });
    stores.clear();
    h.ran.clear();
    expect(find(await show([role()], true, 1), 'Button', (p) => p.id === 'roles-new')!.props.disabled).toBe(true);
  });

  const rows = () => draw(RolesSection).filter((e) => e.name === 'li').slice(4).map((e) => text(e.props.children));

  it('shows a saved role in its place in the list, new or changed', async () => {
    await show([role(), role({ id: 'r2', name: 'Spare', members: 0 })]);
    const saved = (value: RoleView) => {
      (find(draw(RolesSection), 'Button', (p) => p.id === 'roles-new')!.props.onClick as () => void)();
      (find(draw(RolesSection), 'RoleEditor')!.props.onSaved as (r: RoleView) => void)(value);
      expect(find(draw(RolesSection), 'RoleEditor')).toBeUndefined();
    };
    saved(role({ id: 'r3', name: 'Billing', members: 0 }));
    expect(rows().map((row) => /^[A-Z][a-z]+(?=Based)/.exec(row)?.[0])).toEqual(['Billing', 'Sales', 'Spare']);
    saved(role({ name: 'Zeta' }));
    expect(rows().map((row) => /^[A-Z][a-z]+(?=Based)/.exec(row)?.[0])).toEqual(['Billing', 'Spare', 'Zeta']);
  });

  it('takes a deleted role off the list, and nothing when the person says no', async () => {
    const drawn = await show([role(), role({ id: 'r2', name: 'Spare', members: 0 })]);
    h.calls = [];
    h.yes = false;
    actions(drawn, 'Spare')!.at(-1)!.onSelect();
    await settle();
    expect(h.asked[0].title).toBe('Delete the role “Spare”?');
    expect(h.calls).toEqual([]);
    h.yes = true;
    h.answers['DELETE /api/account/roles/r2'] = () => Response.json({ ok: true });
    actions(drawn, 'Spare')!.at(-1)!.onSelect();
    await settle();
    expect(h.calls).toMatchObject([{ method: 'DELETE', url: '/api/account/roles/r2' }]);
    expect(rows()).toHaveLength(1);
  });

  it('keeps a role the server refuses to delete, says why and reads the list again', async () => {
    const drawn = await show([role({ id: 'r2', name: 'Spare', members: 0 })]);
    h.answers['DELETE /api/account/roles/r2'] = () => Response.json({ error: { message: 'x', code: 'role_in_use' } }, { status: 409 });
    h.answers['GET /api/account/roles'] = () => Response.json({ roles: [role({ id: 'r2', name: 'Spare', members: 1 })], limit: 20, templates: [] });
    actions(drawn, 'Spare')!.at(-1)!.onSelect();
    await settle();
    expect(h.errors).toEqual(['Members still have this role. Give them another role first.']);
    expect(rows()).toEqual([expect.stringContaining('1 member')]);
    expect(actions(draw(RolesSection), 'Spare')!.at(-1)!.disabled).toBe(true);
  });

  it('is offered only when the server says so, and asks nothing for other members', async () => {
    const seen = () => { h.cells = stores.get('hook') ?? []; stores.set('hook', h.cells); h.next = 0; };
    const read = useCustomRolesOn;
    const on = async (ask: boolean) => { seen(); read(ask); await settle(); seen(); return read(ask); };
    expect((await on(false)).on).toBe(false);
    expect(h.calls).toEqual([]);
    for (const [body, expected] of [[{ custom_roles_enabled: true }, true], [{ custom_roles_enabled: false }, false], [null, null]] as const) {
      stores.clear();
      h.ran.clear();
      if (body) h.answers['GET /api/account/my-access'] = () => Response.json(body);
      else delete h.answers['GET /api/account/my-access'];
      // Not readable is not "off": it says so, after a second try.
      h.calls = [];
      expect(await on(true)).toMatchObject({ on: expected, failed: expected === null });
      expect(h.calls).toHaveLength(expected === null ? 2 : 1);
    }
  });
});

describe('Team members', () => {
  const member = { user_id: 'u1', full_name: 'Asha', email: null, avatar_url: null, role: 'agent', joined_at: null, custom_role: null };
  const show = async (customRolesOn: boolean) => {
    h.answers['GET /api/account/members'] = () => Response.json({ members: [member] });
    h.answers['GET /api/account/invitations'] = () => Response.json({ invitations: [] });
    h.answers['GET /api/account/roles'] = () => Response.json({ roles: [role(), role({ id: 'r9', name: 'Billing', base_role: 'admin', can_edit: false })] });
    const props = { customRolesOn, inviteOpen: false, onInviteOpenChange: () => {} };
    draw(MembersTab, props);
    await settle();
    return () => draw(MembersTab, props);
  };
  const items = (drawn: Drawn[]) => drawn.filter((e) => e.name === 'SelectItem').map((e) => text(e.props.children));

  it('keeps the menu, the requests and the Permissions tab as they were with the switch off', async () => {
    expect(items((await show(false))())).toEqual(['Admin', 'Agent', 'Viewer']);
    expect(h.calls.map((c) => c.url)).toEqual(['/api/account/members', '/api/account/invitations']);
    const tabs = (props: object) => { stores.clear(); return draw(TeamSection, props).filter((e) => e.name === 'TabsTrigger').map((e) => e.props.value); };
    expect(tabs({})).toEqual(['members', 'groups', 'permissions']);
    expect(tabs({ customRolesOn: true })).toEqual(['members', 'groups']);
  });

  it('lists the custom roles this person may give, gives one, and says that API keys keep working', async () => {
    const page = await show(true);
    expect(items(page())).toEqual(['Admin', 'Agent', 'Viewer', 'Sales']);
    h.answers['PATCH /api/account/members/u1'] = () => Response.json({ ok: true, custom_role_id: 'r1', role: 'viewer', active_api_keys: 2 });
    (find(page(), 'Select')!.props.onValueChange as (v: string) => void)('r1');
    await settle();
    expect(h.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { custom_role_id: 'r1' } });
    expect(find(page(), 'Select')!.props.value).toBe('r1');
    expect(h.warnings[0][0]).toBe('Asha made 2 API keys. They keep working with the new role. Delete what is no longer needed.');
    h.warnings[0][1].action.onClick();
    expect(h.pushed).toEqual(['/settings?tab=api']);
  });

  it('says that API keys keep working after a change to a built-in role too, and nothing without keys', async () => {
    const page = await show(false);
    for (const [next, keys] of [['viewer', 0], ['admin', 1]] as const) {
      h.answers['PATCH /api/account/members/u1'] = () => Response.json({ ok: true, active_api_keys: keys });
      (find(page(), 'Select')!.props.onValueChange as (v: string) => void)(next);
      await settle();
      expect(h.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { role: next } });
      expect(h.warnings).toHaveLength(keys);
    }
    expect(h.warnings[0][0]).toBe('Asha made 1 API key. It keeps working with the new role. Delete what is no longer needed.');
  });

  it('keeps the old role and shows the reason when the server refuses', async () => {
    const page = await show(true);
    h.answers['PATCH /api/account/members/u1'] = () => Response.json({ error: 'Role not found', code: 'role_not_found' }, { status: 404 });
    (find(page(), 'Select')!.props.onValueChange as (v: string) => void)('r1');
    await settle();
    expect(h.errors).toEqual(['Role not found']);
    expect(find(page(), 'Select')!.props.value).toBe('agent');
  });
});
