// The browser side of custom roles (v3.2-a): the screen's area decides what useAuth, useCan and RequireRole answer, a
// closed area shows the message, and nothing changes for a member without a custom role.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', async (orig) => ({ ...(await orig<typeof import('@/lib/auth/client')>()), authFetch: h.authFetch }));

import { NoAccess } from '@/components/auth/no-access';
import { RequireRole } from '@/components/auth/require-role';
import { memberRole } from '@/components/settings/members-tab';
import { RoleChip } from '@/components/workspaces/role-chip';
import { AuthContext, fetchAccess, useAuth, type AuthContextValue } from '@/hooks/use-auth';
import { AreaScope, useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import type { MemberAccess } from '@/lib/auth/member-access';
import type { AccountRole } from '@/lib/auth/roles';
import en from '../../messages/en.json';

/** Campaigns Manage, contacts View, shop closed; not mentioned: read only. */
const CUSTOM: MemberAccess = { name: 'Marketing', role: 'viewer', levels: { campaigns: 'admin', contacts: 'viewer', chats: 'agent', shop: null } };

function Probe() {
  const { accountRole, canSendMessages, canManageMembers } = useAuth();
  const can = [useCan('send-messages'), useCan('edit-settings'), useCan('edit-settings', 'campaigns')];
  return <>{[accountRole, canSendMessages, canManageMembers, ...can].join(' ')}<RequireRole min="admin"> admin</RequireRole></>;
}
const render = (accountRole: AccountRole, access: MemberAccess | null, children: ReactNode, profileLoading = false) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en}>
    <AuthContext.Provider value={{ accountRole, access, profileLoading, canSendMessages: accountRole !== 'viewer', canManageMembers: accountRole === 'admin' } as AuthContextValue}>
      {children}
    </AuthContext.Provider>
  </NextIntlClientProvider>,
);

beforeEach(() => h.authFetch.mockReset());

it('answers with the level of the screen around it', () => {
  expect(render('viewer', CUSTOM, <AreaScope area="campaigns"><Probe /></AreaScope>)).toBe('admin true true true true true admin');
  expect(render('viewer', CUSTOM, <AreaScope area="chats"><Probe /></AreaScope>)).toBe('agent true false true false true');
  expect(render('viewer', CUSTOM, <AreaScope area="contacts"><Probe /></AreaScope>)).toBe('viewer false false false false true');
  // Outside every area, and in settings of the member's own: the standing role.
  expect(render('viewer', CUSTOM, <Probe />)).toBe('viewer false false false false true');
  expect(render('viewer', CUSTOM, <AreaScope area="campaigns"><AreaScope area="own"><Probe /></AreaScope></AreaScope>)).toBe('viewer false false false false true');
});

it('shows the message, a link to the profile and not the page in a closed area', () => {
  const html = render('viewer', CUSTOM, <AreaScope area="shop" fallback={<NoAccess />}>the shop</AreaScope>);
  expect(html).toContain('You do not have access to this page. Ask the workspace owner.');
  expect(html).toContain('href="/settings?tab=profile"');
  expect(html).toContain('role="status"');
  expect(html).not.toContain('the shop');
  expect(render('viewer', CUSTOM, <AreaScope area="shop">the shop</AreaScope>)).toBe('');
});

it('changes nothing without a custom role, in any area', () => {
  for (const area of ['own', 'shop', 'campaigns'] as const) {
    expect(render('admin', null, <AreaScope area={area}><Probe /></AreaScope>)).toBe('admin true true true true true admin');
    expect(render('agent', null, <AreaScope area={area}><Probe /></AreaScope>)).toBe('agent true false true false false');
  }
  const Open = () => { const { limited, isOpen } = useAreaAccess(); return <>{`${limited} ${isOpen('/commerce/orders')} ${isOpen('/inbox')}`}</>; };
  expect(render('viewer', null, <Open />)).toBe('false true true');
  expect(render('viewer', CUSTOM, <Open />)).toBe('true false true');
  // The Sales report shows leads too: Reports alone does not open it.
  const Sales = () => <>{String(useAreaAccess().isOpen('/analytics/sales'))}</>;
  const withDeals = (deals: AccountRole | null) => ({ ...CUSTOM, levels: { reports: 'viewer' as const, deals } });
  expect([null, 'viewer' as const].map((deals) => render('viewer', withDeals(deals), <Sales />))).toEqual(['false', 'true']);
  // The Spend report shows money: Reports alone does not open it.
  const Spend = () => <>{String(useAreaAccess().isOpen('/analytics/spend'))}</>;
  const withBilling = (billing: AccountRole | null) => ({ ...CUSTOM, levels: { reports: 'admin' as const, billing } });
  expect([null, 'admin' as const].map((billing) => render('viewer', withBilling(billing), <Spend />))).toEqual(['false', 'true']);
});

it('still answers no while the profile loads', () => {
  expect(render('viewer', CUSTOM, <AreaScope area="campaigns"><RequireRole min="viewer">in</RequireRole></AreaScope>, true)).toBe('');
});

it('reads my-access, tries twice, and gives null when it cannot', async () => {
  const body = { name: 'Marketing', base_role: 'agent', role: 'viewer', levels: { shop: 'none', campaigns: 'agent' }, features: ['campaigns.send', 7], time_zone: 'Asia/Dubai', custom_roles_enabled: true };
  h.authFetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json(body));
  expect(await fetchAccess()).toEqual({ name: 'Marketing', role: 'viewer', levels: { shop: null, campaigns: 'agent' }, features: ['campaigns.send'], timeZone: 'Asia/Dubai' });
  h.authFetch.mockReset().mockImplementation(async () => Response.json({}, { status: 500 }));
  expect(await fetchAccess()).toBeNull();
  expect(h.authFetch).toHaveBeenCalledTimes(2);
  expect(h.authFetch.mock.calls[0][0]).toBe('/api/account/my-access');
});

it('shows the custom role by name, and only the owner may change one based on admin', () => {
  expect(render('viewer', CUSTOM, <RoleChip role="viewer" name="Marketing" />)).toContain('>Marketing<');
  expect(render('viewer', null, <RoleChip role="viewer" />)).toContain('>Viewer<');
  const custom = (base_role: 'admin' | 'agent') => ({ role: 'viewer' as const, custom_role: { id: 'r', name: 'Billing', base_role } });
  expect(memberRole(custom('admin'), 'admin')).toMatchObject({ base: 'admin', ownerOnly: true });
  expect(memberRole(custom('admin'), 'owner').ownerOnly).toBe(false);
  expect(memberRole(custom('agent'), 'admin')).toMatchObject({ base: 'agent', ownerOnly: false });
  expect(memberRole({ role: 'admin', custom_role: null }, 'admin')).toEqual({ custom: null, base: 'admin', ownerOnly: false });
});
