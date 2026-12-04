// Subscribers › By owner: an owner with one workspace shows it inline with its Main badge; an owner
// with several keeps them behind an expandable row. Each workspace line links to its workspace page.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../../../messages/en.json';
import type { PlatformOwnerRow, PlatformOwnerWorkspace } from '@/types/platform';
import { OwnerWorkspaces } from '../../_components/owner-workspaces';
import { OwnerItem } from './owners-view';

const workspace = (over: Partial<PlatformOwnerWorkspace>): PlatformOwnerWorkspace => ({
  accountId: '11111111-1111-4111-8111-111111111111', name: 'Acme', slug: 'acme', createdAt: '2026-01-01T00:00:00Z', isMain: true, isDemo: false,
  planId: 'free', planVersion: 3, subscriptionStatus: 'active', subscriptionState: 'free', lifecycleStatus: 'active',
  whatsappNumbers: 2, instagramAccounts: 1, memberCount: 4, ...over,
});
const owner = (workspaces: PlatformOwnerWorkspace[]): PlatformOwnerRow => ({
  userId: '22222222-2222-4222-8222-222222222222', name: 'Asha Rao', email: 'asha@example.invalid', signedUpAt: '2026-01-01T00:00:00Z',
  lastSignInAt: null, workspaceCount: workspaces.length, workspaces,
});
const render = (row: PlatformOwnerRow) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <ul><OwnerItem owner={row} /></ul>
  </NextIntlClientProvider>,
);

describe('owner row', () => {
  it('shows a single main workspace inline, with its plan, channels and a link', () => {
    const html = render(owner([workspace({})]));
    expect(html).toContain('Asha Rao');
    expect(html).toContain('href="/platform/owners/22222222-2222-4222-8222-222222222222"');
    expect(html).toContain('1 workspace');
    expect(html).not.toContain('aria-expanded');
    expect(html).toContain('data-testid="owner-workspace"');
    expect(html).toContain('>Main<');
    expect(html).toContain('/w/acme');
    expect(html).toContain('href="/platform/tenants/11111111-1111-4111-8111-111111111111"');
    expect(html).toContain('v3');
    expect(html).toContain('Never');
  });

  it('keeps several workspaces behind an expandable row', () => {
    const html = render(owner([workspace({}), workspace({ accountId: '33333333-3333-4333-8333-333333333333', name: 'Acme two', isMain: false, isDemo: true })]));
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('2 workspaces');
    expect(html).not.toContain('data-testid="owner-workspace"');
  });

  it('labels additional and demo workspaces', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <OwnerWorkspaces workspaces={[workspace({ isMain: false, isDemo: true, lifecycleStatus: 'admin_suspended', slug: null })]} />
      </NextIntlClientProvider>,
    );
    expect(html).toContain('>Additional<');
    expect(html).toContain('>Demo<');
    expect(html).toContain('Suspended by support');
    expect(html).toContain('No link name');
  });
});
