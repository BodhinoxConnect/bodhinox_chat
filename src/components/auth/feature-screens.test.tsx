// v3.2-b: features an owner takes away from a custom role by hand. Their buttons and pages go; a plain role sees what it always saw.
import { globSync, readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/',
}));

import { useAbilities } from '@/components/appointments/shared';
import { availableActions } from '@/components/broadcasts/broadcast-actions';
import { RecordingPlayer } from '@/components/calls/call-history/recording-player';
import { rowOffers } from '@/components/commerce/orders/order-row-offers';
import { usePromos } from '@/components/dashboard/home-promos';
import { NoAccess } from '@/components/auth/no-access';
import { CardPicker } from '@/components/inbox/contact-card-dialog';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { AuthContext, type AuthContextValue } from '@/hooks/use-auth';
import { AreaScope, useAreaAccess } from '@/hooks/use-area';
import type { MemberAccess } from '@/lib/auth/member-access';
import { areaOfPage } from '@/lib/auth/page-areas';
import { PERMISSIONS, type FeaturePermission } from '@/lib/auth/permissions';
import { ACCOUNT_ROLES, type AccountRole } from '@/lib/auth/roles';
import { AREAS } from '@/lib/auth/route-areas';
import { allowedActions } from '@/lib/commerce/order-state';
import en from '../../../messages/en.json';

/** A custom role with Manage everywhere and only these features. */
const role = (...features: FeaturePermission[]): MemberAccess => ({
  name: 'Shop', role: 'viewer', levels: Object.fromEntries(AREAS.map((area) => [area, 'admin'])), features,
});
const render = (access: MemberAccess | null, node: ReactNode, accountRole: AccountRole = access ? 'viewer' : 'admin') => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <AuthContext.Provider value={{ accountId: 'a', accountRole, access, loading: false, profileLoading: false, defaultCurrency: 'INR' } as AuthContextValue}>{node}</AuthContext.Provider>
  </NextIntlClientProvider>,
);

const Page = ({ href }: { href: string }) => <AreaScope area={areaOfPage(href)} href={href} fallback={<NoAccess />}>page {String(useAreaAccess().isOpen(href))}</AreaScope>;
it.each<[string, FeaturePermission[]]>([
  ['/broadcasts/new', ['campaigns.send']],
  ['/broadcasts/new/sms', ['campaigns.send']],
  ['/commerce/orders/counter', ['commerce.checkout', 'commerce.record_payments']],
  ['/inbox/calls/permissions', ['calls.use']],
  ['/settings?tab=ai', ['ai.settings']],
  ['/settings?tab=invoices', ['settings.billing']],
  ['/settings?tab=billing-details', ['settings.billing']],
])('%s is closed without its feature, and open for every plain role', (href, features) => {
  expect(render(role(), <Page href={href} />)).toContain('data-testid="no-access"');
  expect(render(role(...features), <Page href={href} />)).toBe('page true');
  for (const plain of ACCOUNT_ROLES) expect(render(null, <Page href={href} />, plain)).toBe('page true');
});

it('campaigns: without sending only looking, segments and deleting stay', () => {
  const row = { id: 'b', name: 'x', status: 'sent', failed_count: 2, total_recipients: 5, kind: 'broadcast', archived_at: null } as unknown as Parameters<typeof availableActions>[0];
  expect(availableActions(row, { canSend: false, canEdit: true, organise: true })).toEqual(['open', 'delete']);
  expect(availableActions(row, { canSend: false, canEdit: true, inDetail: true, organise: true })).toEqual(['createSegment', 'delete']);
  // Plain roles, as before: an agent and a viewer.
  expect(availableActions(row, { canSend: true, canEdit: true, organise: true })).toEqual(['open', 'retryFailed', 'labels', 'archive', 'duplicate', 'delete']);
  expect(availableActions(row, { canSend: false, canEdit: false, organise: true })).toEqual(['open']);
  const Promos = () => <>{usePromos(null, true).join()}</>;
  expect(render(role(), <Promos />)).not.toContain('campaign');
  expect(render(role('campaigns.send'), <Promos />)).toBe(render(null, <Promos />, 'agent'));
});

it('contact cards: a role without contacts types a card and is not offered the saved ones', () => {
  const picker = <CardPicker onCancel={() => undefined} onSend={() => undefined} />;
  const closed = role();
  closed.levels.contacts = null;
  expect(render(closed, picker)).toContain(en.Inbox.extras.typeCard);
  expect(render(closed, picker)).not.toContain('type="search"');
  for (const access of [role(), null]) expect(render(access, picker)).toContain('type="search"');
});

it('a page that needs two features is closed when one is gone', () => {
  expect(render(role('commerce.checkout'), <Page href="/commerce/orders/counter" />)).toContain('data-testid="no-access"');
});

it('shop: recording a payment, refunds and courier shipments are offered one by one', () => {
  const order = { status: 'confirmed', source: 'chat', items: [], priced_at: 'x', conversation_id: 'c', total_minor: 100, amount_paid_minor: 0 } as never;
  const who = { canAct: true, canAdmin: true };
  expect(allowedActions(order, who)).toContain('record_payment');
  expect(allowedActions(order, { ...who, canRecord: false })).not.toContain('record_payment');
  expect(allowedActions(order, { ...who, canRecord: false })).toEqual(allowedActions(order, who).filter((action) => action !== 'record_payment'));
  expect(rowOffers(order, who)).toMatchObject({ selectable: true, menu: expect.arrayContaining(['pay']) });
  expect(rowOffers(order, { ...who, canRecord: false }).menu).not.toContain('pay');
  expect(rowOffers(order, { ...who, canShip: false }).selectable).toBe(false);
  expect(rowOffers(order, { canAct: true, canAdmin: false })).toMatchObject({ selectable: false, menu: expect.not.arrayContaining(['pay', 'refund']) });
});

it('appointments: bookings and settings follow their own feature', () => {
  const Mine = () => <>{JSON.stringify(useAbilities())}</>;
  const mine = (access: MemberAccess | null, plain?: AccountRole) => JSON.parse(render(access, <Mine />, plain).replaceAll('&quot;', '"'));
  expect(mine(role('appointments.manage'))).toEqual({ manage: true, settings: false, resolve: true });
  expect(mine(role('appointments.settings'))).toEqual({ manage: false, settings: true, resolve: false });
  expect(mine(null, 'owner')).toEqual({ manage: true, settings: true, resolve: true });
  expect(mine(null, 'admin')).toEqual({ manage: true, settings: true, resolve: true });
  expect(mine(null, 'agent')).toEqual({ manage: true, settings: false, resolve: false });
  expect(mine(null, 'viewer')).toEqual({ manage: false, settings: false, resolve: false });
});

it('calls: a recording needs calls, deleting it the call settings', () => {
  vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALL_RECORDING_ENABLED', 'true');
  const call = { id: 'c', recording: { status: 'ready', duration_seconds: 5 } } as unknown as Parameters<typeof RecordingPlayer>[0]['call'];
  const player = (access: MemberAccess | null, plain?: AccountRole) => render(access, <AreaScope area="calls"><ConfirmProvider><RecordingPlayer call={call} /></ConfirmProvider></AreaScope>, plain);
  expect(player(role('calls.settings'))).toBe('');
  expect(player(role('calls.use', 'calls.settings'))).toBe(player(null, 'admin'));
  expect(player(role('calls.use'))).toBe(player(null, 'agent'));
  expect(player(null, 'agent')).not.toBe(player(null, 'admin'));
  expect(player(null, 'viewer')).toBe('');
  vi.unstubAllEnvs();
});

/** Features without a check in a screen, and why that is right. */
const SERVER_ANSWERS: Partial<Record<FeaturePermission, string>> = {
  'flows.replay': 'the run page shows Replay only when the server answers that this member may (runs/[runId] can.replay)',
};
it('every feature an owner can switch off is asked for by a screen', () => {
  const screens = globSync('src/{app,components}/**/*.{ts,tsx}').map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !file.includes('.test.') && !file.startsWith('src/app/api/') && !file.startsWith('src/components/settings/roles/'));
  const asked = new Set(screens.flatMap((file) => {
    const code = readFileSync(file, 'utf8');
    return code.includes('Feature(') ? [...code.matchAll(/(?:useFeature\(|hasFeature\([^()'"]*, )['"]([a-z._]+)['"]/g)].map((match) => match[1]) : [];
  }));
  // Whole pages: PAGE_FEATURES and SECTION_FEATURES.
  for (const match of readFileSync('src/lib/auth/page-areas.ts', 'utf8').matchAll(/'([a-z_]+\.[a-z_]+)'/g)) asked.add(match[1]);
  expect(PERMISSIONS.filter((feature) => !asked.has(feature)).sort()).toEqual(Object.keys(SERVER_ANSWERS).sort());
}, 30_000);
