import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MemberAccess } from '@/lib/auth/member-access';
import type { WorkspaceChannel, WorkspaceChannels } from '@/lib/channels/workspace';

const h = vi.hoisted(() => ({
  pathname: '/dashboard',
  isAdmin: false,
  unread: { all: 0, whatsapp: 0, instagram: 0 },
  data: null as WorkspaceChannels | null,
  access: null as MemberAccess | null,
  support: { enabled: true as boolean | null, open: false, unread: 0, drafts: 0, annotating: false },
}));
vi.mock('@/components/support/support-store', () => ({ useSupport: () => h.support, toggleSupport: vi.fn(), setSupport: vi.fn() }));
vi.mock('next/navigation', () => ({ usePathname: () => h.pathname }));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ profile: null, profileLoading: false, account: null, accountRole: 'agent', access: h.access, signOut: vi.fn() }),
}));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.isAdmin }));
vi.mock('@/hooks/use-total-unread', () => ({ useTotalUnread: () => h.unread }));
vi.mock('@/hooks/use-unread-notifications', () => ({ useUnreadNotifications: () => 0, useUnreadBookingNotifications: () => 0 }));
vi.mock('@/hooks/use-workspace-channels', () => ({
  useWorkspaceChannels: () => ({ data: h.data, loading: false, error: false, refresh: vi.fn(), save: vi.fn() }),
}));

import { AppDirection } from '@/components/app-direction';
import { Sidebar } from './sidebar';

const channel = (over: Partial<WorkspaceChannel> & Pick<WorkspaceChannel, 'channel'>): WorkspaceChannel => ({
  available: true, unavailableReason: null, enabled: true, explicit: true, connection: 'live', state: 'live', ...over,
});
const off = { enabled: false, connection: 'none' as const, state: 'off' as const };
function workspace(whatsapp: Partial<WorkspaceChannel>, instagram: Partial<WorkspaceChannel>): WorkspaceChannels {
  const channels = {
    whatsapp: channel({ channel: 'whatsapp', ...whatsapp }),
    instagram: channel({ channel: 'instagram', ...instagram }),
  };
  return { channels, enabled: (['whatsapp', 'instagram'] as const).filter((c) => channels[c].enabled), chosen: true };
}

const render = () =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <Sidebar />
    </NextIntlClientProvider>,
  );
const sectionsIn = (html: string) => [...html.matchAll(/data-nav-section="([a-z]+)"/g)].map((m) => m[1]);
const unreadIn = (html: string) => [...html.matchAll(/data-nav-unread="([a-z]+)"/g)].map((m) => m[1]);

beforeEach(() => {
  h.pathname = '/dashboard';
  h.isAdmin = false;
  h.access = null;
  h.unread = { all: 0, whatsapp: 0, instagram: 0 };
  h.data = null;
  h.support = { enabled: true, open: false, unread: 0, drafts: 0, annotating: false };
});

describe('Sidebar with a custom role (v3.2-a)', () => {
  it('leaves out the closed areas; Home and Settings stay', () => {
    h.access = { name: 'Billing', role: 'viewer', levels: { chats: null, contacts: null, automation: null, campaigns: null, templates: null, ads: null,
      ai: null, deals: null, tasks: null, appointments: null, calls: null, shop: 'agent', reports: null, channels: null } };
    expect(sectionsIn(render())).toEqual(['home', 'orders', 'products', 'store', 'settings']);
    h.access = { name: 'Nothing', role: 'viewer', levels: { ...h.access.levels, shop: null } };
    expect(sectionsIn(render())).toEqual(['home', 'settings']);
  });
});

describe('Sidebar in a right-to-left language', () => {
  it('is anchored to the leading edge and flips its arrow, with the same classes in both directions', () => {
    h.data = workspace({}, {});
    const html = (dir: 'ltr' | 'rtl') => renderToStaticMarkup(
      <NextIntlClientProvider locale={dir === 'rtl' ? 'ar' : 'en'} messages={{}} onError={() => {}} getMessageFallback={({ key }) => key}>
        <AppDirection dir={dir}><Sidebar onToggleCompact={() => {}} /></AppDirection>
      </NextIntlClientProvider>,
    );
    const root = (markup: string) => /<aside class="([^"]*)"/.exec(markup)![1].split(' ');
    expect(root(html('rtl'))).toEqual(root(html('ltr')));
    expect(root(html('rtl'))).toContain('start-0');
    expect(root(html('rtl'))).not.toContain('left-0');
    // Closed on a phone it leaves to the right; from 1024px the sidebar never moves.
    expect(root(html('rtl'))).toEqual(expect.arrayContaining(['-translate-x-full', 'max-lg:rtl:translate-x-full', 'lg:translate-x-0']));
    expect(html('rtl')).toMatch(/lucide-panel-left[^"]*rtl:-scale-x-100/);
  });
});

describe('Sidebar per channel set', () => {
  it('only WhatsApp: every section, the WhatsApp inbox as the one Inbox, Campaigns on, no Instagram', () => {
    h.data = workspace({}, off);
    const html = render();
    expect(sectionsIn(html)).toEqual(['home', 'inbox', 'contacts', 'campaigns', 'ads', 'automation', 'ai', 'sales', 'orders', 'products', 'store', 'analytics', 'settings']);
    for (const href of ['/dashboard', '/whatsapp/inbox', '/contacts', '/automation', '/broadcasts', '/agents', '/pipelines',
      '/commerce/catalogue', '/commerce/store', '/analytics', '/settings'])
      expect(html).toContain(`href="${href}"`);
    expect(html).not.toContain('href="/inbox"');
    expect(html).not.toContain('/instagram/');
  });

  it('only Instagram: no Campaigns (WhatsApp tools), the Instagram inbox', () => {
    h.data = workspace(off, {});
    const html = render();
    expect(sectionsIn(html)).toEqual(['home', 'inbox', 'contacts', 'automation', 'ai', 'sales', 'orders', 'products', 'store', 'analytics', 'settings']);
    expect(html).toContain('href="/instagram/inbox"');
    for (const href of ['/broadcasts', '/whatsapp/inbox', '/inbox']) expect(html).not.toContain(`href="${href}"`);
  });

  it('both: one Inbox for every channel', () => {
    h.data = workspace({}, {});
    const html = render();
    expect(html).toContain('href="/inbox"');
    expect(html).not.toContain('href="/whatsapp/inbox"');
  });

  it('shows the no-row default (WhatsApp) until the channel state loads', () => {
    const html = render();
    expect(sectionsIn(html)).toContain('campaigns');
    expect(html).toContain('href="/whatsapp/inbox"');
  });

  it('puts the unread badge on the Inbox, hidden while any inbox is open', () => {
    h.data = workspace({}, {});
    h.unread = { all: 3, whatsapp: 1, instagram: 2 };
    expect(unreadIn(render())).toEqual(['all']);
    h.pathname = '/instagram/inbox';
    expect(unreadIn(render())).toEqual([]);
    h.data = workspace({}, off);
    h.pathname = '/dashboard';
    expect(unreadIn(render())).toEqual(['whatsapp']);
  });

  it('marks the Inbox active on every channel inbox, nested pages included', () => {
    h.data = workspace({}, {});
    for (const path of ['/inbox', '/instagram/inbox/abc', '/whatsapp/inbox']) {
      h.pathname = path;
      expect(render()).toMatch(/href="\/inbox"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/inbox"/);
    }
  });

  it('shows the collapse toggle only when the shell passes one, saying which way it goes', () => {
    expect(render()).not.toContain('data-testid="sidebar-collapse"');
    const withToggle = (compact: boolean) =>
      renderToStaticMarkup(
        <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
          <Sidebar compact={compact} onToggleCompact={() => {}} />
        </NextIntlClientProvider>,
      );
    expect(withToggle(false)).toMatch(/data-testid="sidebar-collapse" aria-expanded="true"[^>]*title="Sidebar.collapseSidebar"/);
    // Folded, the button shows a hover label instead of the browser's title tip; its name stays in the text.
    const folded = withToggle(true);
    expect(folded).toMatch(/data-testid="sidebar-collapse" aria-expanded="false"/);
    expect(folded).not.toMatch(/data-testid="sidebar-collapse"[^>]*title=/);
    expect(folded).toMatch(/data-testid="sidebar-collapse"[\s\S]*?Sidebar\.expandSidebar<\/span><\/button>/);
  });

  it('marks the right section active for pages that live elsewhere (flows, Instagram tools, commerce, reports)', () => {
    h.data = workspace({}, {});
    const activeSection = () => /data-nav-section="([a-z]+)"[^>]*aria-current="page"/.exec(render())?.[1];
    for (const [path, id] of [['/dashboard', 'home'], ['/commerce/orders/abc', 'orders'], ['/commerce/catalogue/9', 'products'],
      ['/commerce/products', 'products'], ['/commerce/reviews', 'store'], ['/analytics/team', 'analytics'], ['/automation', 'automation'], ['/whatsapp/flows/abc', 'automation'], ['/instagram/flows/abc', 'automation'],
      ['/instagram/comments', 'automation'], ['/commerce/orders', 'orders'], ['/appointments', 'sales'], ['/reports', 'analytics'],
      ['/ads', 'ads'], ['/settings', 'settings']] as const) {
      h.pathname = path;
      expect(activeSection()).toBe(id);
    }
    h.pathname = '/notifications';
    expect(activeSection()).toBeUndefined();
  });

  it('puts an amber dot on Settings when an enabled channel needs attention', () => {
    h.data = workspace({}, { connection: 'attention', state: 'attention' });
    const html = render();
    expect(html.match(/data-nav-attention/g)).toHaveLength(1);
    expect(html).toContain('Sidebar.groups.needsAttention');
    h.data = workspace({}, {});
    expect(render()).not.toContain('data-nav-attention');
  });

  it('offers admins of a WhatsApp-only workspace "Add Instagram", with Upgrade when the plan blocks it', () => {
    h.data = workspace({}, off);
    expect(render()).not.toContain('data-nav-add-channel');
    h.isAdmin = true;
    let html = render();
    expect(html).toContain('data-nav-add-channel="instagram"');
    expect(html).toContain('href="/settings?tab=channels"');
    expect(html).not.toContain('data-nav-upgrade');
    h.data = workspace({}, { ...off, available: false, unavailableReason: 'plan', state: 'unavailable' });
    expect(render()).toContain('data-nav-upgrade');
    h.data = workspace({}, { ...off, available: false, unavailableReason: 'platform_off', state: 'unavailable' });
    html = render();
    expect(html).not.toContain('data-nav-add-channel');
  });

  it('names every section link, so the icon rail still says where it goes', () => {
    h.data = workspace({}, {});
    const html = render();
    expect(html).toMatch(/<a[^>]*href="\/pipelines"[^>]*title="Sidebar.leads"|<a[^>]*title="Sidebar.leads"[^>]*href="\/pipelines"/);
    expect(html).toMatch(/title="Sidebar.analytics"/);
  });

  it('labels the Grow, Sell and Insights groups quietly, as direct children of the nav (the icon rail hides them)', () => {
    h.data = workspace({}, {});
    const html = render();
    expect([...html.matchAll(/data-nav-group="([a-zA-Z]+)"/g)].map((m) => m[1])).toEqual(['groupGrow', 'groupSell', 'groupInsights']);
    expect(html).toMatch(/<nav[^>]*><p[^>]*data-nav-group="groupGrow"|<\/ul><p[^>]*data-nav-group="groupGrow"/);
    expect(html).toContain('Sidebar.groupSell');
  });

  it('is see-through chrome with the solid sidebar colour as the fallback', () => {
    expect(render()).toMatch(/<aside class="[^"]*material-chrome[^"]*bg-sidebar/);
  });

  it('shows Khaga Support as a Support row right after Settings, only while it is on', () => {
    h.data = workspace({}, {});
    let html = render();
    const settings = html.indexOf('href="/settings"');
    const support = html.indexOf('data-testid="khaga-launcher"');
    expect(settings).toBeGreaterThan(0);
    expect(support).toBeGreaterThan(settings);
    expect(html.slice(settings, support)).not.toMatch(/data-nav-section=/);
    expect(html).toContain('KhagaSupport.button');
    h.support = { ...h.support, enabled: false };
    html = render();
    expect(html).not.toContain('khaga-launcher');
  });

  it('never links to ?tab=whatsapp', () => {
    h.data = workspace({}, {});
    expect(render()).not.toContain('tab=whatsapp');
  });
});

describe('Calling agent in the sidebar (ca1-e)', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('needs both the switch of the web build and AI phone calls in this workspace', () => {
    const shown = (flag: string, voice: boolean) => {
      vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', flag);
      h.data = { ...workspace({}, off), ...(voice ? { voice: { available: true } } : {}) };
      return render().includes('href="/calling-agent"');
    };
    expect([shown('false', false), shown('false', true), shown('true', false), shown('true', true)]).toEqual([false, false, false, true]);
  });
});
