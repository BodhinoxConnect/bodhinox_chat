import { describe, expect, it } from 'vitest';
import { activeTab, breadcrumbFor, buildSections, featureForPath, MAX_TABS, pageLockForPath, sectionFor, sidebarGroups } from './sections';

const both = buildSections(['whatsapp', 'instagram']);
const section = (path: string) => sectionFor(path, both)?.id ?? null;
const tab = (path: string) => { const s = sectionFor(path, both); return s ? activeTab(path, s)?.href ?? null : null; };
const crumbs = (path: string, sections = both) => breadcrumbFor(path, sections);

describe('sections', () => {
  it('has Home first and Settings last, in sidebar order', () => {
    expect(both.map((s) => s.id)).toEqual(
      ['home', 'inbox', 'contacts', 'automation', 'campaigns', 'ai', 'sales', 'products', 'store', 'analytics', 'settings']);
    expect(both[0]).toMatchObject({ id: 'home', href: '/dashboard', tabs: [] });
  });

  it(`never gives a section more than ${MAX_TABS} tabs, whichever channels are on`, () => {
    for (const enabled of [['whatsapp'], ['instagram'], ['whatsapp', 'instagram']] as const)
      for (const s of buildSections([...enabled])) expect(s.tabs.length, `${enabled}: ${s.id}`).toBeLessThanOrEqual(MAX_TABS);
  });

  it('splits selling into Sales, Products and Store, and gives Analytics its own Overview', () => {
    const tabs = (id: string) => both.find((s) => s.id === id)!.tabs.map((t) => [t.href, t.labelKey]);
    expect(tabs('sales')).toEqual([['/pipelines', 'pipelines'], ['/appointments', 'appointments'], ['/commerce/orders', 'orders'], ['/commerce/payments', 'payments']]);
    expect(tabs('products')).toEqual([['/commerce/catalogue', 'catalogue'], ['/commerce/products', 'whatsappSync']]);
    expect(tabs('store')).toEqual([['/commerce/store', 'onlineStore'], ['/commerce/reviews', 'reviews'], ['/commerce/settings', 'storeSettings'], ['/commerce/insights', 'shopReports']]);
    expect(both.find((s) => s.id === 'analytics')!.href).toBe('/analytics');
    expect(tabs('analytics').map(([, key]) => key)).toEqual(['analyticsOverview', 'analyticsConversations', 'analyticsTeam', 'campaignResults', 'reports']);
  });

  it('leaves Campaigns out without WhatsApp, and gives Automation the same five tabs on any channels', () => {
    expect(buildSections(['instagram']).map((s) => s.id)).not.toContain('campaigns');
    const waOnly = buildSections(['whatsapp']);
    // ManyChat's tabs, both channels in each: My Automations, Basic, Keywords, Sequences, Rules.
    const five = ['myAutomations', 'basic', 'keywords', 'sequences', 'rules'];
    expect(waOnly.find((s) => s.id === 'automation')!.tabs.map((t) => t.labelKey)).toEqual(five);
    expect(both.find((s) => s.id === 'automation')!.tabs.map((t) => t.labelKey)).toEqual(five);
    expect(both.find((s) => s.id === 'automation')!.tabs.map((t) => t.href))
      .toEqual(['/automation', '/automation/basic', '/automation/keywords', '/automation/sequences', '/automation/rules']);
    expect(waOnly.find((s) => s.id === 'inbox')!.href).toBe('/whatsapp/inbox');
  });

  it('groups the sidebar under at most three quiet labels, Settings apart', () => {
    const groups = sidebarGroups(both);
    expect(groups.map((g) => [g.labelKey, g.sections.map((s) => s.id)])).toEqual([
      [null, ['home', 'inbox', 'contacts']],
      ['groupGrow', ['automation', 'campaigns', 'ai']],
      ['groupSell', ['sales', 'products', 'store']],
      ['groupInsights', ['analytics']],
    ]);
    expect(sidebarGroups(buildSections(['instagram']))[1].sections.map((s) => s.id)).toEqual(['automation', 'ai']);
  });

  it('places every existing page in its section', () => {
    expect(section('/dashboard')).toBe('home');
    expect(section('/inbox')).toBe('inbox');
    expect(section('/instagram/inbox')).toBe('inbox');
    expect(section('/contacts/123')).toBe('contacts');
    expect(section('/automation')).toBe('automation');
    expect(section('/whatsapp/flows/abc')).toBe('automation');
    expect(section('/flows/abc')).toBe('automation');
    expect(section('/instagram/comments')).toBe('automation');
    expect(section('/broadcasts/42')).toBe('campaigns');
    expect(section('/ads')).toBe('campaigns');
    expect(section('/commerce/orders')).toBe('sales');
    expect(section('/commerce/orders/counter')).toBe('sales');
    expect(section('/appointments')).toBe('sales');
    expect(section('/commerce/catalogue/9')).toBe('products');
    expect(section('/commerce/products')).toBe('products');
    expect(section('/commerce/store/editor')).toBe('store');
    expect(section('/commerce/settings')).toBe('store');
    expect(section('/agents')).toBe('ai');
    expect(section('/analytics/team')).toBe('analytics');
    expect(section('/reports/shared/x')).toBe('analytics');
    expect(section('/settings')).toBe('settings');
    expect(section('/notifications')).toBeNull();
    expect(section('/support')).toBeNull();
  });

  it('picks the most specific tab', () => {
    // A rule's pages sit under Rules, a sequence's under Sequences, on either channel.
    expect(tab('/whatsapp/automations/new')).toBe('/automation/rules');
    expect(tab('/whatsapp/automations/x')).toBe('/automation/rules');
    expect(tab('/instagram/automations')).toBe('/automation/rules');
    expect(tab('/instagram/sequences/9')).toBe('/automation/sequences');
    expect(tab('/whatsapp/sequences/x')).toBe('/automation/sequences');
    // Instagram's always-on replies are Basic; its other tools and home are My Automations.
    expect(tab('/instagram/basics')).toBe('/automation/basic');
    expect(tab('/instagram/default-reply')).toBe('/automation/basic');
    expect(tab('/instagram/home')).toBe('/automation');
    expect(tab('/instagram/ref-links')).toBe('/automation');
    expect(tab('/instagram/inbox')).not.toBe('/automation');
    expect(tab('/whatsapp/flows/abc')).toBe('/automation');
    expect(tab('/automation/keywords')).toBe('/automation/keywords');
    expect(tab('/commerce/products/9')).toBe('/commerce/products');
    // Contacts: People, Segments, Lists, Tags, Custom fields in the shared tab bar.
    expect(both.find((s) => s.id === 'contacts')!.tabs.map((t) => t.labelKey)).toEqual(['people', 'segments', 'lists', 'tags', 'customFields']);
    expect(tab('/contacts')).toBe('/contacts');
    expect(tab('/contacts/123')).toBe('/contacts');
    expect(tab('/contacts/segments')).toBe('/contacts/segments');
    expect(tab('/contacts/fields')).toBe('/contacts/fields');
    expect(tab('/contacts/lists')).toBe('/contacts/lists');
    expect(tab('/contacts/tags')).toBe('/contacts/tags');
    expect(tab('/analytics')).toBe('/analytics');
    expect(tab('/analytics/campaigns')).toBe('/analytics/campaigns');
    expect(tab('/commerce/orders/counter')).toBe('/commerce/orders');
    expect(tab('/dashboard')).toBeNull();
  });
});

describe('breadcrumb', () => {
  it('shows Section › Tab, the tab a link when the page is a record under it', () => {
    expect(crumbs('/commerce/orders/abc')).toEqual([
      { labelKey: 'sales', href: '/pipelines' },
      { labelKey: 'orders', href: '/commerce/orders' },
    ]);
    expect(crumbs('/commerce/reviews')).toEqual([{ labelKey: 'store', href: '/commerce/store' }, { labelKey: 'reviews' }]);
    expect(crumbs('/analytics')).toEqual([{ labelKey: 'analytics', href: '/analytics' }, { labelKey: 'analyticsOverview' }]);
    expect(crumbs('/broadcasts')).toEqual([{ labelKey: 'campaigns', href: '/broadcasts' }, { labelKey: 'broadcasts' }]);
  });

  it('shows just the section for a section without tabs; Contacts shows its People tab', () => {
    expect(crumbs('/dashboard')).toEqual([{ labelKey: 'home' }]);
    expect(crumbs('/contacts')).toEqual([{ labelKey: 'contacts', href: '/contacts' }, { labelKey: 'people' }]);
    expect(crumbs('/contacts/7')).toEqual([{ labelKey: 'contacts', href: '/contacts' }, { labelKey: 'people', href: '/contacts' }]);
    expect(crumbs('/inbox')).toEqual([{ labelKey: 'inbox' }]);
  });

  it('names pages outside every section on their own, and nothing for unknown pages', () => {
    expect(crumbs('/notifications')).toEqual([{ labelKey: 'notifications' }]);
    expect(crumbs('/support')).toEqual([{ labelKey: 'support' }]);
    expect(crumbs('/somewhere-else')).toEqual([]);
  });

  it('names the Automation tab in the trail, and keeps Instagram tools under My Automations', () => {
    expect(crumbs('/automation')).toEqual([{ labelKey: 'automation', href: '/automation' }, { labelKey: 'myAutomations' }]);
    expect(crumbs('/automation/basic')).toEqual([{ labelKey: 'automation', href: '/automation' }, { labelKey: 'basic' }]);
    expect(crumbs('/whatsapp/flows/abc')).toEqual([{ labelKey: 'automation', href: '/automation' }, { labelKey: 'myAutomations', href: '/automation' }]);
    expect(crumbs('/instagram/home')).toEqual([{ labelKey: 'automation', href: '/automation' }, { labelKey: 'myAutomations', href: '/automation' }]);
    expect(crumbs('/instagram/comments')).toEqual([
      { labelKey: 'automation', href: '/automation' },
      { labelKey: 'myAutomations', href: '/automation' },
      { labelKey: 'comments' },
    ]);
    expect(crumbs('/instagram/sequences/9')).toEqual([
      { labelKey: 'automation', href: '/automation' },
      { labelKey: 'sequences', href: '/automation/sequences' },
    ]);
  });

  it('never returns a link on the current page', () => {
    for (const path of ['/pipelines', '/commerce/catalogue', '/analytics/team', '/settings', '/instagram/insights'])
      expect(crumbs(path).at(-1)!.href, path).toBeUndefined();
  });
});

describe('featureForPath', () => {
  it('names the plan feature a locked page needs', () => {
    expect(featureForPath('/broadcasts')).toBe('broadcasts');
    expect(featureForPath('/broadcasts/new')).toBe('broadcasts');
    expect(featureForPath('/ads?tab=leads')).toBe('meta_ads');
    expect(featureForPath('/agents')).toBe('ai_assistant');
    expect(featureForPath('/analytics/team')).toBe('advanced_reports');
    expect(featureForPath('/analytics/campaigns')).toBe('advanced_reports');
    expect(featureForPath('/reports')).toBe('advanced_reports');
    expect(featureForPath('/commerce/store')).toBe('storefront');
    expect(featureForPath('/commerce/store/editor')).toBe('storefront');
    expect(featureForPath('/appointments?tab=team')).toBe('appointments');
  });

  it('keeps the appointments page under a notice (existing bookings stay) and replaces the others', () => {
    expect(pageLockForPath('/appointments')).toEqual({ feature: 'appointments', mode: 'notice' });
    expect(pageLockForPath('/commerce/store')).toEqual({ feature: 'storefront', mode: 'replace' });
    expect(pageLockForPath('/ads')).toEqual({ feature: 'meta_ads', mode: 'replace' });
    // Store pages the server does not refuse stay open.
    for (const path of ['/commerce/reviews', '/commerce/settings', '/commerce/insights', '/commerce/storefront'])
      expect(pageLockForPath(path), path).toBeNull();
  });

  it('leaves a sent campaign and every unlocked page open', () => {
    // A campaign's own page keeps its results and Cancel reachable after a downgrade.
    expect(featureForPath('/broadcasts/123e4567-e89b-12d3-a456-426614174000')).toBeNull();
    for (const path of ['/analytics', '/analytics/conversations', '/dashboard', '/templates', '/adsx', '/settings'])
      expect(featureForPath(path), path).toBeNull();
  });
});

describe('inbox link with website chat (v1.2-w3)', () => {
  it('points Inbox at the All view when the workspace uses website chat, even with one channel', () => {
    const inbox = (enabled: ('whatsapp' | 'instagram')[], webchat?: boolean) =>
      buildSections(enabled, { webchat }).find((s) => s.id === 'inbox');
    expect(inbox(['whatsapp'])?.href).not.toBe('/inbox');
    expect(inbox(['whatsapp'], false)).toEqual(buildSections(['whatsapp']).find((s) => s.id === 'inbox'));
    expect(inbox(['whatsapp'], true)).toMatchObject({ href: '/inbox', unread: 'all' });
    expect(inbox(['instagram'], true)).toMatchObject({ href: '/inbox', unread: 'all' });
    // Every other section is the same with or without it.
    const strip = (list: ReturnType<typeof buildSections>) => list.filter((s) => s.id !== 'inbox');
    expect(strip(buildSections(['whatsapp'], { webchat: true }))).toEqual(strip(buildSections(['whatsapp'])));
  });
});

describe('Tasks tab (v1.3-h)', () => {
  it('is in Sales only while the switch is on, within the tab limit', () => {
    const sales = (opts?: { tasks?: boolean }) => buildSections(['whatsapp'], opts).find((s) => s.id === 'sales')!.tabs.map((tab) => tab.href);
    expect(sales()).not.toContain('/tasks');
    expect(sales({ tasks: false })).toEqual(sales());
    expect(sales({ tasks: true })).toEqual([...sales(), '/tasks']);
    expect(sales({ tasks: true }).length).toBeLessThanOrEqual(MAX_TABS);
    expect(breadcrumbFor('/tasks', buildSections(['whatsapp'], { tasks: true })).map((c) => c.labelKey)).toEqual(['sales', 'tasks']);
  });
});

describe('Tickets tab (v2.2-e)', () => {
  it('is in Sales after Tasks only while the switch is on, within the tab limit', () => {
    const sales = (opts?: { tasks?: boolean; tickets?: boolean }) => buildSections(['whatsapp'], opts).find((s) => s.id === 'sales')!.tabs.map((tab) => tab.href);
    expect(sales({ tickets: false })).toEqual(sales());
    expect(sales({ tickets: true })).toEqual([...sales(), '/tickets']);
    expect(sales({ tasks: true, tickets: true })).toEqual([...sales(), '/tasks', '/tickets']);
    expect(sales({ tasks: true, tickets: true }).length).toBeLessThanOrEqual(MAX_TABS);
    expect(breadcrumbFor('/tickets', buildSections(['whatsapp'], { tickets: true })).map((c) => c.labelKey)).toEqual(['sales', 'tickets']);
  });
});

describe('Calling agent section (ca1-e)', () => {
  it('follows AI in the Grow group, only in a workspace with AI phone calls', () => {
    const grow = (voice?: boolean) => sidebarGroups(buildSections(['whatsapp'], { voice })).find((g) => g.labelKey === 'groupGrow')!.sections.map((s) => s.id);
    expect(grow()).toEqual(['automation', 'campaigns', 'ai']);
    expect(grow(false)).toEqual(grow());
    expect(grow(true)).toEqual(['automation', 'campaigns', 'ai', 'calling']);
    const sections = buildSections(['whatsapp'], { voice: true });
    expect(breadcrumbFor('/calling-agent', sections).map((c) => c.labelKey)).toEqual(['callingAgent']);
    // The pages it links to stay in their own sections.
    expect([sectionFor('/inbox/calls', sections)?.id, sectionFor('/agents', sections)?.id, sectionFor('/settings', sections)?.id]).toEqual(['inbox', 'ai', 'settings']);
  });
});
