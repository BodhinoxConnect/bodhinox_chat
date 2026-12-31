// v3.2-b: which section Settings opens. The first page of a billing admin, and Roles while custom roles are off, on, or
// not known. The section itself is not drawn here.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  query: '', role: 'owner', access: null as unknown, access500: false, on: false as unknown, asked: 0, inbox: {},
  router: { replace: vi.fn(), push: vi.fn() },
}));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => ({ ...(await original<object>()), useTranslations: (namespace: string) => (key: string) => `${namespace}.${key}` }));
vi.mock('next/navigation', () => ({ useRouter: () => h.router, useSearchParams: () => new URLSearchParams(h.query), usePathname: () => '/settings' }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => {
  const admin = h.role === 'owner' || h.role === 'admin';
  return { accountId: 'a', accountRole: h.role, access: h.access, profileLoading: false, canEditSettings: admin, canManageMembers: admin };
} }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: null, refresh: () => {} }) }));
vi.mock('@/hooks/use-send-guard', () => ({ useSendGuard: () => null }));
vi.mock('@/lib/billing/client', async (original) => ({ ...(await original<object>()), usePlan: () => null }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('@/components/settings/settings-draft', async (original) => ({ ...(await original<object>()), useUnsavedSections: () => new Set() }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<object>()), authFetch: async (url: string) => {
  if (url === '/api/inbox/settings') return Response.json(h.inbox);
  if (url !== '/api/account/my-access') return Response.json({});
  h.asked++;
  return h.access500 ? Response.json({}, { status: 500 }) : Response.json({ custom_roles_enabled: h.on });
} }));

import { elements, find } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import DashboardPage from '../dashboard/page';
import SettingsPage from './page';

const Page = find(elements(SettingsPage()), 'SettingsPageInner')!.type as () => unknown;
const open = (tab?: string) => {
  h.query = tab ? `tab=${tab}` : '';
  const page = mount(Page);
  const now = () => elements(page.result());
  return { settle: page.settle, now, section: () => find(now(), 'SettingsSectionProvider')!.props.section, hidden: () => find(now(), 'SettingsRail')!.props.hidden as Set<string> };
};
const BILLING = { name: 'Billing admin', role: 'viewer', levels: { billing: 'admin', chats: null, settings: null, shop: null } };

beforeEach(() => {
  Object.assign(h, { query: '', role: 'owner', access: null, access500: false, on: false, asked: 0, inbox: {} });
  h.router.replace.mockReset();
  vi.stubGlobal('window', { location: { hash: '' }, setTimeout: () => 0 });
  vi.stubGlobal('document', { getElementById: () => null });
});

describe('the first page', () => {
  it('is Plan & billing for a role that opens nothing else, from Home and from Settings', async () => {
    Object.assign(h, { role: 'viewer', access: BILLING });
    const home = mount(DashboardPage);
    expect(find(elements(home.result()), 'Home')).toBeUndefined();
    expect(h.router.replace.mock.calls).toEqual([['/settings?tab=plan']]);
    const page = open();
    await page.settle();
    expect(page.section()).toBe('plan');
    expect(find(page.now(), 'BillingSection')).toBeDefined();
    expect(page.hidden().has('plan')).toBe(false);
    expect(page.hidden().has('workspace')).toBe(true);
  });

  it('stays the profile for another role without the workspace settings, and General and Home for a plain role', () => {
    Object.assign(h, { role: 'viewer', access: { ...BILLING, levels: { ...BILLING.levels, shop: 'viewer' } } });
    expect(open().section()).toBe('profile');
    expect(find(elements(mount(DashboardPage).result()), 'Home')).toBeDefined();
    for (const role of ['viewer', 'agent', 'admin', 'owner']) {
      Object.assign(h, { role, access: null });
      expect(open().section()).toBe('workspace');
      expect(find(elements(mount(DashboardPage).result()), 'Home')).toBeDefined();
    }
    expect(h.router.replace).not.toHaveBeenCalled();
  });
});

describe('Roles', () => {
  const team = (page: ReturnType<typeof open>) => find(page.now(), 'TeamSection')!.props.customRolesOn;

  it('with the switch off: no Roles, General for its address, and Team members as before from the first moment', async () => {
    const page = open('members');
    expect(team(page)).toBe(false);
    await page.settle();
    expect(team(page)).toBe(false);
    expect(page.hidden().has('roles')).toBe(true);
    const roles = open('roles');
    await roles.settle();
    expect(roles.section()).toBe('workspace');
    const permissions = open('permissions');
    await permissions.settle();
    expect(permissions.section()).toBe('members');
  });

  it('with the switch on: listed, and both addresses open it once the answer is here', async () => {
    h.on = true;
    for (const tab of ['roles', 'permissions']) {
      const page = open(tab);
      expect(find(page.now(), 'SettingsLoading')).toBeDefined();
      await page.settle();
      expect(page.section()).toBe('roles');
      expect(find(page.now(), 'RolesSection')).toBeDefined();
      expect(page.hidden().has('roles')).toBe(false);
    }
  });

  it('says so at its address when the answer cannot be read, and tries again', async () => {
    h.access500 = true;
    const page = open('roles');
    await page.settle();
    expect(h.asked).toBe(2);
    expect(page.section()).toBe('roles');
    const failed = find(page.now(), 'InlineError')!;
    expect(failed.props.message).toBe('Settings.customRoles.loadFailed');
    Object.assign(h, { access500: false, on: true });
    (failed.props.onRetry as () => void)();
    await page.settle();
    expect(find(page.now(), 'InlineError')).toBeUndefined();
    expect(find(page.now(), 'RolesSection')).toBeDefined();
    // Anywhere else nothing changes.
    h.access500 = true;
    const members = open('members');
    await members.settle();
    expect(find(members.now(), 'InlineError')).toBeUndefined();
    expect(members.hidden().has('roles')).toBe(true);
    expect(team(members)).toBe(false);
  });

  it('is not asked about for members who cannot manage it', async () => {
    h.role = 'agent';
    const page = open('roles');
    await page.settle();
    expect(h.asked).toBe(0);
    expect(page.section()).toBe('workspace');
  });
});

it('the search finds the name customers see only for members who have the card (A03, 235)', async () => {
  const found = async (role: string, inbox: object) => {
    Object.assign(h, { role, inbox });
    const page = open('profile');
    await page.settle();
    return (find(page.now(), 'SettingsSearch')!.props.entries as { id: string }[]).some((entry) => entry.id === 'customer-name');
  };
  expect(await found('agent', { team_tools_available: true })).toBe(true);
  expect(await found('viewer', { team_tools_available: true })).toBe(false);
  expect(await found('agent', {})).toBe(false);
});
