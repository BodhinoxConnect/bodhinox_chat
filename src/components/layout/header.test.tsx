import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ pathname: '/commerce/orders/abc' }));
vi.mock('next/navigation', () => ({ usePathname: () => h.pathname, useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ profile: null, signOut: vi.fn() }) }));
vi.mock('@/hooks/use-unread-notifications', () => ({ useUnreadNotifications: () => 0 }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: null }) }));
vi.mock('@/components/layout/page-search', () => ({ PageSearch: () => null }));
vi.mock('@/components/layout/mode-toggle', () => ({ ModeToggle: () => null }));

import { Header } from './header';
import { hasHeaderActions, hasHeaderSlot } from './header-slot';

const render = (pathname: string, showMenuToggle = false) => {
  h.pathname = pathname;
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <Header showMenuToggle={showMenuToggle} onOpenSidebar={() => {}} />
    </NextIntlClientProvider>,
  );
};

describe('Header', () => {
  it('is a breadcrumb, not a second page title', () => {
    const html = render('/commerce/orders/abc');
    expect(html).not.toContain('<h1');
    expect(html).toContain('<nav aria-label="Sidebar.breadcrumb"');
    expect(html).toMatch(/<a[^>]*href="\/commerce\/orders"[^>]*>Sidebar.orders<\/a>/);
    expect(html).toMatch(/<a[^>]*href="\/commerce\/orders"[^>]*>Sidebar.orders<\/a>/);
    // A record page has no current crumb; the only aria-current is the toolbar's active tab.
    expect(html).not.toContain('<span aria-current');
    expect(html).toContain('material-chrome');
    expect(html).not.toContain('studio-header-center');
  });

  it('names only the section when the tabs name the open tab', () => {
    const crumbs = /<ol.*?<\/ol>/.exec(render('/commerce/reviews'))![0];
    expect(crumbs).toContain('>Sidebar.onlineStore<');
    expect(crumbs).not.toContain('Sidebar.reviews');
  });

  it('puts the section tabs in the toolbar, for desktop only', () => {
    const html = render('/commerce/reviews');
    expect(html).toMatch(/<nav aria-label="Sidebar.onlineStore" data-testid="section-tabs" class="[^"]*hidden min-w-0 lg:block">/);
    expect(html).toMatch(/<a aria-current="page"[^>]*href="\/commerce\/reviews">Sidebar.reviews<\/a>/);
    expect(render('/dashboard')).not.toContain('section-tabs');
  });

  it('leaves out a lone crumb that repeats the page title, but keeps Inbox\'s and deeper pages\'', () => {
    for (const path of ['/dashboard', '/agents', '/notifications', '/workspaces']) {
      expect(render(path), path).not.toContain('Sidebar.breadcrumb');
    }
    // Settings has no large title of its own, so the bar names it.
    expect(render('/settings')).toContain('<nav aria-label="Sidebar.breadcrumb"');
    expect(render('/whatsapp/inbox')).toContain('<nav aria-label="Sidebar.breadcrumb"');
    expect(render('/inbox')).toContain('<nav aria-label="Sidebar.breadcrumb"');
    // A page below a single-crumb one keeps the crumb as a link back.
    expect(render('/agents/abc')).toMatch(/<a[^>]*href="\/agents"[^>]*>Sidebar.ai<\/a>/);
  });

  it('takes an AI call back to the call list on a phone', () => {
    expect(render('/inbox/calls/ai/abc')).toMatch(/<a[^>]*href="\/inbox\/calls"/);
  });

  it('gives inbox routes, and only them, the desktop slot for the open-windows strip', () => {
    for (const path of ['/inbox', '/whatsapp/inbox', '/instagram/inbox', '/inbox/abc']) expect(hasHeaderSlot(path)).toBe(true);
    for (const path of ['/contacts', '/whatsapp/flows', '/instagram/automations', '/inboxes', '/settings/inbox', '/inbox/calls']) expect(hasHeaderSlot(path)).toBe(false);
    expect(render('/whatsapp/inbox')).toMatch(/<div data-header-slot="true" class="hidden [^"]*lg:flex"><\/div>/);
    expect(render('/commerce/orders')).not.toContain('data-header-slot');
  });

  it('gives the automation lists and Ads, and only them, the desktop actions slot, with the tabs in the middle as on every page', () => {
    for (const path of ['/automation', '/automation/sequences', '/automation/rules', '/automation/keywords', '/ads']) expect(hasHeaderActions(path)).toBe(true);
    for (const path of ['/automation/basic', '/automation/x/y', '/whatsapp/automations', '/flows/abc', '/inbox']) expect(hasHeaderActions(path)).toBe(false);
    const list = render('/automation/rules');
    expect(list).toMatch(/<div data-header-actions="true" class="hidden items-center gap-2 lg:flex"><\/div>/);
    // Both sides of the bar take the same room, so the tabs sit in its middle whatever is beside them.
    for (const path of ['/automation/rules', '/commerce/orders']) expect(render(path).match(/lg:min-w-max lg:flex-1/g), path).toHaveLength(2);
    expect(list.indexOf('data-testid="section-tabs"')).toBeLessThan(list.indexOf('data-header-actions'));
    const basic = render('/automation/basic');
    expect(basic).not.toContain('data-header-actions');
    expect(basic).toContain('data-testid="section-tabs"');
    expect(render('/commerce/orders')).not.toContain('data-header-actions');
    expect(render('/ads')).toContain('data-header-actions');
  });

  it('gives the full-screen flow editor, and only it, the slot its bar moves into', () => {
    expect(render('/flows/abc', true)).toMatch(/<div data-header-editor="true" class="hidden [^"]*lg:flex"><\/div>/);
    expect(render('/flows/abc')).not.toContain('data-header-editor');
    expect(render('/automation')).not.toContain('data-header-editor');
  });
});
